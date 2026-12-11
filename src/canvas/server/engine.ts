// The canvas server. One loopback HTTP server per extension process serves every TRACE panel: the page, its JSON API and
// a Server-Sent Events stream. A panel is keyed by the canvas instance id, so opening the same instance again returns
// the same URL. Panels share the hub (discovery, Git) and, through it, the pool that every TRACE canvas process of the
// OS user shares (parsing, the parsed-session cache, analyses and the two live 3D scenes); closing the last panel stops
// the server after a short grace period and frees everything this process holds. Nothing here keeps the process alive on its own: the server, its sockets,
// timers and workers are unref'd, so the extension process ends with its connection to Copilot.
import { randomBytes, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import { basename, extname, isAbsolute, join, normalize, resolve, sep } from 'node:path'
import type { WorkspaceInfo } from '../../main/discovery'
import { apiError } from '../../main/apiErrors'
import { readEvidence, type EvidenceSource } from '../../main/evidenceReader'
import { GitError } from '../../main/git'
import { ServiceError } from '../../main/sessions'
import { redactHome } from '../../core/paths'
import { PrError } from '../../core/pr'
import { API_METHODS, CLIENT_HEADER, type ApiMethod, type CanvasCommand, type CanvasHello, type CanvasRenderer, type CanvasTab, type PanelReport, type RepoChoice } from '../protocol'
import { isDirectory, type SourceSpec, type TraceHub, type HubStats } from './hub'
import { sanitizeReport } from './report'

export class EngineError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
  }
}

export interface PanelInput {
  /** A Copilot session id under the session root, or "current" for the session that opened the canvas. */
  sessionId?: string
  /** An absolute path to an events.jsonl file. */
  eventsPath?: string
  /** An absolute path to a local Git repository. */
  repositoryPath?: string
  view?: CanvasTab
  renderer?: CanvasRenderer
}

export interface PanelContext {
  /** The Copilot session the canvas belongs to. */
  sessionId?: string
  /** That session's working directory, offered as a repository. */
  workingDirectory?: string
}

export interface EngineOptions {
  hub: TraceHub
  /** Folder with the built canvas page: index.html and assets/. */
  webRoot: string
  maxPanels?: number
  /** How long the server stays up after the last panel closes, so a quick reopen does not start over. */
  graceMs?: number
  policy?: CanvasHello['policy']
  log?: (message: string) => void
}

interface HandleEntry {
  source: EvidenceSource
  info: WorkspaceInfo
  ref: string
}

interface ReportWaiter {
  test: (report: PanelReport) => boolean
  resolve: (report: PanelReport | null) => void
  timer: NodeJS.Timeout
}

export interface PanelSummary {
  instanceId: string
  connected: boolean
  report: PanelReport | null
  reportAgeMs: number | null
}

export interface EngineStats extends HubStats {
  /** Panels, servers and views of this conversation's process. */
  panels: number
  serving: boolean
  connectedViews: number
}

const MAX_PANELS = 4
const GRACE_MS = 15_000
const MAX_HANDLES_PER_PANEL = 4
const MAX_SOURCES_PER_PANEL = 16
const MAX_CHOICES_PER_PANEL = 128
const MAX_OFFERED_REPOS = 8
const MAX_PENDING_COMMANDS = 8
const MAX_BODY_BYTES = 128 * 1024
const KEEPALIVE_MS = 25_000
const MAX_PATH_CHARS = 4096
const TOKEN = /^[A-Za-z0-9_-]{24,64}$/
const CLIENT_ID = /^[A-Za-z0-9_-]{8,64}$/
export const DEFAULT_POLICY: CanvasHello['policy'] = { maxDpr: 1.5, maxFps: 30 }

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2'
}

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'"
].join('; ')

const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin'
}

/** An absolute path from Copilot (never from the page): a string, absolute, without NUL, of sane length. */
function checkedPath(value: unknown, what: string): string {
  if (typeof value !== 'string' || value === '' || value.length > MAX_PATH_CHARS || value.includes('\0') || !isAbsolute(value)) {
    throw new EngineError('invalid_path', `${what} must be an absolute path.`)
  }
  return normalize(value)
}

class Panel {
  readonly token = randomBytes(24).toString('base64url')
  readonly handles = new Map<string, HandleEntry>()
  /** `@`-references to logs Copilot named, so the page can ask for them without seeing their paths. */
  readonly sources = new Map<string, SourceSpec>()
  readonly choices = new Map<string, string>()
  readonly offered: string[] = []
  pending: CanvasCommand[] = []
  client: { id: string; res: ServerResponse; keepalive: NodeJS.Timeout } | null = null
  readonly superseded = new Set<string>()
  report: PanelReport | null = null
  reportedAt = 0
  /** What a reloaded page should show again: the last real session this panel showed, and its tab. */
  restore: { ref: string; label: string; tab: CanvasTab } | null = null
  loadAbort: AbortController | null = null
  readonly inflight = new Set<AbortController>()
  /** The pull-request snapshots this panel opened. It may use and close only those, and they close with it. */
  readonly pullRequests = new Set<string>()
  readonly waiters = new Set<ReportWaiter>()
  lastInput = ''
  /** The view key this panel's page holds or waits for a live 3D scene under, if any. */
  sceneView: string | null = null
  constructor(
    readonly instanceId: string,
    public context: PanelContext
  ) {}

  send(event: string, data: unknown): boolean {
    if (!this.client) return false
    this.client.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    return true
  }

  command(command: CanvasCommand): void {
    // A newer request of the same kind replaces an undelivered older one, and a session to open makes asking for one moot.
    if (command.kind !== 'repo') this.pending = this.pending.filter((c) => c.kind !== command.kind && !(command.kind === 'open' && c.kind === 'pick-session'))
    this.pending.push(command)
    if (this.pending.length > MAX_PENDING_COMMANDS) this.pending.splice(0, this.pending.length - MAX_PENDING_COMMANDS)
    this.flush()
  }

  flush(): void {
    if (!this.client) return
    for (const command of this.pending) this.send('command', command)
    this.pending = []
  }

  choiceFor(dir: string): string {
    for (const [id, existing] of this.choices) if (existing === dir) return id
    const id = randomUUID()
    this.choices.set(id, dir)
    for (const old of this.choices.keys()) {
      if (this.choices.size <= MAX_CHOICES_PER_PANEL) break
      this.choices.delete(old)
    }
    return id
  }

  sourceRef(spec: SourceSpec): string {
    if (spec.kind === 'id') return spec.id
    for (const [ref, existing] of this.sources) if (existing.kind === 'path' && existing.path === spec.path) return ref
    const ref = `@${randomUUID()}`
    this.sources.set(ref, spec)
    for (const old of this.sources.keys()) {
      if (this.sources.size <= MAX_SOURCES_PER_PANEL) break
      this.sources.delete(old)
    }
    return ref
  }

  waitFor(test: (report: PanelReport) => boolean, timeoutMs: number): Promise<PanelReport | null> {
    return new Promise((resolve) => {
      const waiter: ReportWaiter = {
        test,
        resolve,
        timer: setTimeout(() => {
          this.waiters.delete(waiter)
          resolve(null)
        }, timeoutMs)
      }
      waiter.timer.unref()
      this.waiters.add(waiter)
    })
  }

  accept(report: PanelReport): void {
    this.report = report
    this.reportedAt = Date.now()
    const { session } = report
    const tab: CanvasTab = report.tab === 'changes' || report.tab === 'map' ? report.tab : 'process'
    this.restore = session && session.ref && session.kind !== 'demo' ? { ref: session.ref, label: session.label, tab } : null
    for (const waiter of [...this.waiters]) {
      if (!waiter.test(report)) continue
      clearTimeout(waiter.timer)
      this.waiters.delete(waiter)
      waiter.resolve(report)
    }
  }

  viewKey(clientId: string): string {
    return `${this.instanceId}\u0000${clientId}`
  }

  dropClient(): void {
    const client = this.client
    if (!client) return
    this.client = null
    clearInterval(client.keepalive)
    client.res.end()
  }

  dispose(): void {
    this.loadAbort?.abort()
    for (const controller of this.inflight) controller.abort()
    this.inflight.clear()
    this.send('closed', {})
    this.dropClient()
    for (const waiter of this.waiters) {
      clearTimeout(waiter.timer)
      waiter.resolve(null)
    }
    this.waiters.clear()
    this.handles.clear()
    this.sources.clear()
    this.choices.clear()
    this.pending = []
  }
}

export class TraceEngine {
  private readonly panels = new Map<string, Panel>()
  private readonly byToken = new Map<string, Panel>()
  private server: Server | null = null
  private starting: Promise<number> | null = null
  private port = 0
  private readonly sockets = new Set<Socket>()
  private shutdownTimer: NodeJS.Timeout | null = null
  private readonly maxPanels: number
  private readonly graceMs: number
  private readonly policy: CanvasHello['policy']

  private retained = false

  constructor(private readonly options: EngineOptions) {
    this.maxPanels = options.maxPanels ?? MAX_PANELS
    this.graceMs = options.graceMs ?? GRACE_MS
    this.policy = options.policy ?? DEFAULT_POLICY
    options.hub.pool.onScene((view, state) => this.sceneChanged(view, state))
  }

  get hub(): TraceHub {
    return this.options.hub
  }

  /** Opens a panel, or returns the existing one for the same instance id. Starts the server on first use. */
  async open(instanceId: string, input: PanelInput = {}, context: PanelContext = {}): Promise<{ url: string; title: string; status?: string }> {
    let panel = this.panels.get(instanceId)
    if (!panel) {
      if (this.panels.size >= this.maxPanels) {
        throw new EngineError('too_many_panels', `TRACE already has ${this.panels.size} panels open, the most it keeps at once. Close one, or reopen an existing panel by its instance id.`)
      }
      panel = new Panel(instanceId, context)
      this.panels.set(instanceId, panel)
      this.byToken.set(panel.token, panel)
    } else {
      panel.context = { ...panel.context, ...context }
    }
    this.cancelShutdown()
    let port: number
    try {
      port = await this.listen()
    } catch (error) {
      this.forget(panel)
      throw error
    }
    const key = JSON.stringify(input ?? {})
    let status: string | undefined
    if (key !== panel.lastInput) {
      panel.lastInput = key
      status = await this.applyInput(panel, input ?? {})
    }
    return { url: `http://127.0.0.1:${port}/p/${panel.token}/`, title: 'TRACE', status }
  }

  /** Releases everything a panel holds. The server stops once no panel is left. */
  close(instanceId: string): void {
    const panel = this.panels.get(instanceId)
    if (!panel) return
    this.forget(panel)
    if (this.panels.size === 0) this.scheduleShutdown()
  }

  has(instanceId: string): boolean {
    return this.panels.has(instanceId)
  }

  async stats(): Promise<EngineStats> {
    let connectedViews = 0
    for (const panel of this.panels.values()) if (panel.client) connectedViews++
    return { ...(await this.hub.stats()), panels: this.panels.size, serving: this.server !== null, connectedViews }
  }

  summary(instanceId: string): PanelSummary {
    const panel = this.require(instanceId)
    return { instanceId, connected: panel.client !== null, report: panel.report, reportAgeMs: panel.report ? Date.now() - panel.reportedAt : null }
  }

  /** Asks the panel to show a session, and waits for the page to say whether it did. */
  async openSession(instanceId: string, input: { sessionId?: string; eventsPath?: string }, timeoutMs = 60_000): Promise<{ status: 'shown' | 'failed' | 'pending'; report: PanelReport | null; message: string }> {
    const panel = this.require(instanceId)
    const spec = this.specFor(panel, input)
    if (!spec) throw new EngineError('invalid_input', 'Give a sessionId or an eventsPath.')
    await this.hub.locate(spec).catch((error: unknown) => {
      const e = apiError(error)
      if (spec.kind === 'id' && e.code === 'not-found') throw new EngineError(e.code, 'There is no session log with that id in the Copilot session folder. list_sessions shows the ones there are.')
      throw new EngineError(e.code, e.message)
    })
    const ref = panel.sourceRef(spec)
    const label = spec.kind === 'id' ? `session ${spec.id.slice(0, 8)}` : basename(spec.path)
    const settled = panel.waitFor((r) => (r.session?.ref === ref && r.load.status !== 'loading') || (r.load.ref === ref && r.load.status === 'error'), timeoutMs)
    panel.command({ kind: 'open', ref, label })
    const report = await settled
    if (!report) {
      return {
        status: 'pending',
        report: panel.report,
        message: panel.client ? 'The panel is still reading the log.' : 'The panel is not showing yet; it will open the session when it is displayed.'
      }
    }
    if (report.load.status === 'error' && report.load.ref === ref) return { status: 'failed', report, message: report.load.message ?? 'The log could not be opened.' }
    return { status: 'shown', report, message: `Showing ${report.session?.label ?? label}.` }
  }

  async showView(instanceId: string, view: { tab?: CanvasTab; renderer?: CanvasRenderer }, timeoutMs = 10_000): Promise<PanelSummary> {
    const panel = this.require(instanceId)
    const settled = panel.waitFor((r) => (!view.tab || r.tab === view.tab) && (!view.renderer || r.centerView === view.renderer), timeoutMs)
    panel.command({ kind: 'view', tab: view.tab, renderer: view.renderer })
    await settled
    return this.summary(instanceId)
  }

  /** Opens a repository Copilot named and hands it to the panel for "Final changes" and Architecture. */
  async offerRepository(instanceId: string, path: unknown): Promise<{ name: string; headRef: string; dirty: boolean; refs: number }> {
    const panel = this.require(instanceId)
    const dir = checkedPath(path, 'The repository path')
    if (!(await isDirectory(dir))) throw new EngineError('not_found', 'That folder does not exist.')
    let repo
    try {
      repo = await this.hub.git.openRepo(dir, this.currentCwd(panel))
    } catch (error) {
      const e = apiError(error)
      throw new EngineError(e.code, e.message)
    }
    if (!panel.offered.includes(dir)) panel.offered.unshift(dir)
    panel.offered.splice(MAX_OFFERED_REPOS)
    panel.command({ kind: 'repo', choice: panel.choiceFor(dir), name: repo.name })
    return { name: repo.name, headRef: repo.headRef, dirty: repo.dirty, refs: repo.refs.length }
  }

  /** Stops the server and all work immediately, forgets every panel and leaves the shared pool (the process is ending). */
  async shutdown(): Promise<void> {
    await this.stopServing()
    this.hub.pool.close()
  }

  /** Stops the server and this process's work. A pool this process coordinates keeps serving other conversations. */
  private async stopServing(): Promise<void> {
    this.cancelShutdown()
    for (const panel of [...this.panels.values()]) this.forget(panel)
    this.hub.reset()
    if (this.retained) {
      this.retained = false
      this.hub.pool.release()
    }
    const server = this.server
    this.server = null
    this.starting = null
    this.port = 0
    if (!server) return
    for (const socket of this.sockets) socket.destroy()
    this.sockets.clear()
    await new Promise<void>((done) => server.close(() => done()))
  }

  // --- panel input and commands ------------------------------------------------------------------------------------

  private specFor(panel: Panel, input: { sessionId?: unknown; eventsPath?: unknown }): SourceSpec | null {
    if (input.eventsPath !== undefined) return { kind: 'path', path: checkedPath(input.eventsPath, 'The events path') }
    if (input.sessionId === undefined) return null
    const id = input.sessionId === 'current' ? panel.context.sessionId : input.sessionId
    if (typeof id !== 'string' || id === '') throw new EngineError('invalid_input', 'The current Copilot session id is not known here; give a sessionId.')
    return { kind: 'id', id }
  }

  private async applyInput(panel: Panel, input: PanelInput): Promise<string | undefined> {
    const notes: string[] = []
    const spec = this.specFor(panel, input)
    if (spec) {
      const ref = panel.sourceRef(spec)
      panel.command({ kind: 'open', ref, label: spec.kind === 'id' ? `session ${spec.id.slice(0, 8)}` : basename(spec.path) })
    } else if (input.repositoryPath === undefined && input.view === undefined && input.renderer === undefined) {
      panel.command({ kind: 'pick-session' })
    }
    if (input.repositoryPath !== undefined) {
      const dir = checkedPath(input.repositoryPath, 'The repository path')
      if (!panel.offered.includes(dir)) panel.offered.unshift(dir)
      panel.offered.splice(MAX_OFFERED_REPOS)
      panel.command({ kind: 'repo', choice: panel.choiceFor(dir), name: basename(dir) })
    }
    if (input.view || input.renderer) panel.command({ kind: 'view', tab: input.view, renderer: input.renderer })
    for (const other of this.panels.values()) {
      if (other !== panel && spec && other.report?.session?.ref === panel.sourceRef(spec)) notes.push(`Also open in ${other.instanceId}; the parsed log is shared.`)
    }
    return notes.length > 0 ? notes.join(' ') : undefined
  }

  private currentCwd(panel: Panel): string | null {
    let cwd: string | null = null
    for (const entry of panel.handles.values()) cwd = entry.info.cwd ?? cwd
    return cwd
  }

  private require(instanceId: string): Panel {
    const panel = this.panels.get(instanceId)
    if (!panel) throw new EngineError('unknown_panel', 'That TRACE panel is not open.')
    return panel
  }

  private forget(panel: Panel): void {
    this.releaseScene(panel)
    for (const id of panel.pullRequests) this.hub.pr.close(id)
    panel.pullRequests.clear()
    panel.dispose()
    this.panels.delete(panel.instanceId)
    this.byToken.delete(panel.token)
  }

  // --- live 3D scenes ------------------------------------------------------------------------------------------------

  /**
   * The page asks for (or gives up) one of the few live 3D scenes shared by every TRACE panel of this user. The answer
   * also goes out as a `scene` event, so that the page learns every change through one ordered stream.
   */
  private async sceneSlot(panel: Panel, clientId: string, want: boolean): Promise<'granted' | 'queued' | 'released'> {
    if (!want) {
      if (panel.sceneView === panel.viewKey(clientId)) this.releaseScene(panel)
      return 'released'
    }
    if (!panel.client || panel.client.id !== clientId) throw new ServiceError('not-connected', 'This view is not connected to its panel.')
    const view = panel.viewKey(clientId)
    if (panel.sceneView && panel.sceneView !== view) this.releaseScene(panel)
    panel.sceneView = view
    const state = await this.hub.pool.scene(view, true)
    // The page may have gone while the pool answered.
    if (panel.sceneView !== view || this.panels.get(panel.instanceId) !== panel || state === 'released') {
      if (panel.sceneView === view) panel.sceneView = null
      void this.hub.pool.scene(view, false).catch(() => {})
      return 'released'
    }
    if (panel.client?.id === clientId) panel.send('scene', { state })
    return state
  }

  private releaseScene(panel: Panel): void {
    const view = panel.sceneView
    if (!view) return
    panel.sceneView = null
    void this.hub.pool.scene(view, false).catch(() => {})
  }

  /** The pool seated a waiting view, or took a seat back after a takeover. Tell that page, if it is still there. */
  private sceneChanged(view: string, state: 'granted' | 'queued'): void {
    for (const panel of this.panels.values()) {
      if (panel.sceneView !== view) continue
      if (panel.client && panel.viewKey(panel.client.id) === view) {
        panel.send('scene', { state })
        return
      }
    }
    if (state === 'granted') void this.hub.pool.scene(view, false).catch(() => {})
  }

  // --- server lifecycle --------------------------------------------------------------------------------------------

  private listen(): Promise<number> {
    if (!this.retained) {
      this.retained = true
      this.hub.pool.retain()
    }
    if (this.server && this.port) return Promise.resolve(this.port)
    if (this.starting) return this.starting
    const server = createServer((req, res) => {
      this.route(req, res).catch((error: unknown) => {
        this.options.log?.(`TRACE canvas request failed: ${redactHome(error instanceof Error ? error.message : String(error))}`)
        if (!res.headersSent) this.text(res, 500, 'Internal error')
        else res.end()
      })
    })
    server.on('connection', (socket) => {
      socket.unref()
      this.sockets.add(socket)
      socket.on('close', () => this.sockets.delete(socket))
    })
    this.starting = new Promise<number>((done, fail) => {
      server.once('error', fail)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', fail)
        server.unref()
        const address = server.address()
        this.server = server
        this.port = typeof address === 'object' && address ? address.port : 0
        done(this.port)
      })
    }).finally(() => {
      this.starting = null
    })
    return this.starting
  }

  private scheduleShutdown(): void {
    this.cancelShutdown()
    this.shutdownTimer = setTimeout(() => {
      this.shutdownTimer = null
      if (this.panels.size === 0) void this.stopServing()
    }, this.graceMs)
    this.shutdownTimer.unref()
  }

  private cancelShutdown(): void {
    if (this.shutdownTimer) clearTimeout(this.shutdownTimer)
    this.shutdownTimer = null
  }

  // --- HTTP --------------------------------------------------------------------------------------------------------

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Only requests addressed to this loopback origin are served: a page on another site that resolves its own name to
    // 127.0.0.1 (DNS rebinding) carries its own Host and is refused.
    const host = req.headers.host
    if (host !== `127.0.0.1:${this.port}` && host !== `localhost:${this.port}`) return this.text(res, 421, 'Misdirected request')
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${this.port}`)
    const match = /^\/p\/([^/]+)(\/.*)$/.exec(url.pathname)
    const panel = match && TOKEN.test(match[1]) ? this.byToken.get(match[1]) : undefined
    if (!match || !panel) return this.text(res, 404, 'Not found')
    const rest = match[2]

    if (req.method === 'GET' || req.method === 'HEAD') {
      if (rest === '/' || rest === '/index.html') return this.serveFile(res, join(this.options.webRoot, 'index.html'), true)
      if (rest === '/events') return this.stream(panel, url, req, res)
      if (rest.startsWith('/assets/')) return this.serveAsset(res, rest.slice('/assets/'.length))
      return this.text(res, 404, 'Not found')
    }
    if (req.method !== 'POST' || !rest.startsWith('/api/')) return this.text(res, 405, 'Method not allowed')

    // Browsers send Origin on POST; a cross-site page cannot forge ours, and without CORS headers it cannot read answers.
    const origin = req.headers.origin
    if (origin !== undefined && origin !== `http://127.0.0.1:${this.port}` && origin !== `http://localhost:${this.port}`) return this.text(res, 403, 'Forbidden')
    if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) return this.text(res, 415, 'Unsupported media type')
    const client = req.headers[CLIENT_HEADER]
    if (typeof client === 'string' && panel.superseded.has(client)) return this.json(res, 409, { ok: false, error: { code: 'superseded', message: 'This view was replaced by a newer one.' } })
    const method = rest.slice('/api/'.length) as ApiMethod
    if (!(API_METHODS as readonly string[]).includes(method)) return this.text(res, 404, 'Not found')

    let args: unknown[]
    try {
      const body = await readBody(req, MAX_BODY_BYTES)
      const parsed = body.length === 0 ? {} : (JSON.parse(body.toString('utf8')) as { args?: unknown })
      args = Array.isArray(parsed.args) ? parsed.args : []
    } catch {
      return this.json(res, 400, { ok: false, error: { code: 'bad-request', message: 'The request could not be read.' } })
    }
    const controller = new AbortController()
    panel.inflight.add(controller)
    res.on('close', () => {
      panel.inflight.delete(controller)
      if (!res.writableFinished) controller.abort()
    })
    try {
      if (method === 'loadSession') return await this.loadSession(panel, args[0], controller, res)
      const value = await this.call(panel, method, args, controller.signal, typeof client === 'string' ? client : '')
      this.json(res, 200, { ok: true, value: value ?? null })
    } catch (error) {
      this.json(res, 200, { ok: false, error: apiError(error) })
    } finally {
      panel.inflight.delete(controller)
    }
  }

  private async loadSession(panel: Panel, id: unknown, controller: AbortController, res: ServerResponse): Promise<void> {
    if (typeof id !== 'string') throw new ServiceError('bad-id', 'That is not a valid session id.')
    const spec = id.startsWith('@') ? panel.sources.get(id) : ({ kind: 'id', id } as const)
    if (!spec) throw new ServiceError('unknown-source', 'That log is no longer available to this panel. Ask Copilot to open it again.')
    // One load at a time per panel: a newer request replaces an older one still being read.
    panel.loadAbort?.abort()
    panel.loadAbort = controller
    try {
      const loaded = await this.hub.load(spec, { signal: controller.signal, onProgress: (p) => panel.send('progress', p) })
      if (controller.signal.aborted) return
      const handle = randomUUID()
      panel.handles.set(handle, { source: loaded.source, info: loaded.info, ref: id })
      for (const old of panel.handles.keys()) {
        if (panel.handles.size <= MAX_HANDLES_PER_PANEL) break
        panel.handles.delete(old)
      }
      const repoHint = Boolean(loaded.info.gitRoot ?? loaded.info.cwd)
      // The cached bytes are sent as they are, wrapped in the ApiResult envelope, without parsing or copying them.
      const head = Buffer.from(`{"ok":true,"value":{"handle":${JSON.stringify(handle)},"repoHint":${repoHint},"session":`)
      const tail = Buffer.from('}}')
      res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(head.length + loaded.json.byteLength + tail.length) })
      res.write(head)
      res.write(loaded.json)
      res.end(tail)
    } finally {
      if (panel.loadAbort === controller) panel.loadAbort = null
    }
  }

  private async call(panel: Panel, method: Exclude<ApiMethod, 'loadSession'>, args: unknown[], signal: AbortSignal, clientId: string): Promise<unknown> {
    const git = this.hub.git
    const pr = this.hub.pr
    const entry = (handle: unknown): HandleEntry => {
      const found = typeof handle === 'string' ? panel.handles.get(handle) : undefined
      if (!found) throw new ServiceError('unknown-handle', 'That session is no longer open.')
      return found
    }
    const str = (value: unknown): string => (typeof value === 'string' ? value : '')
    switch (method) {
      case 'listSessions':
        return this.hub.list()
      case 'cancelLoad':
        panel.loadAbort?.abort()
        return null
      case 'releaseSession':
        if (typeof args[0] === 'string') panel.handles.delete(args[0])
        return null
      case 'getEvidence':
        return readEvidence(entry(args[0]).source, args[1])
      case 'repoForSession': {
        const { info } = entry(args[0])
        const dir = info.gitRoot ?? info.cwd
        if (!dir) return null
        try {
          return await git.openRepo(dir, info.cwd ?? null)
        } catch (error) {
          if (error instanceof GitError && error.code === 'not-a-repo') return null
          throw error
        }
      }
      case 'listRepositories':
        return this.repositoryChoices(panel, args[0])
      case 'openRepository': {
        const dir = typeof args[0] === 'string' ? panel.choices.get(args[0]) : undefined
        if (!dir) throw new ServiceError('unknown-choice', 'That repository is no longer offered. Choose again.')
        const cwd = typeof args[1] === 'string' ? (panel.handles.get(args[1])?.info.cwd ?? null) : this.currentCwd(panel)
        return git.openRepo(dir, cwd)
      }
      case 'compare':
        return git.compare(str(args[0]), str(args[1]), str(args[2]))
      case 'fileDiff':
        return pr.ownsCompare(args[0]) ? pr.diff(args[0], args[1], signal) : git.diff(str(args[0]), str(args[1]))
      case 'fileContent':
        return pr.ownsCompare(args[0]) ? pr.content(args[0], args[1], args[2], signal) : git.content(str(args[0]), str(args[1]), args[2] === 'base' ? 'base' : 'head')
      case 'analyzeCodebase':
        return this.hub.analyze(str(args[0]), str(args[1]), signal)
      case 'openPullRequest': {
        const opened = await this.hub.openPullRequest(panel.instanceId, str(args[0]), typeof args[1] === 'string' ? args[1] : null, signal)
        panel.pullRequests.add(opened.snapshot.id)
        // A panel keeps a few snapshots at most, the service's own limit; one it no longer holds is already released.
        for (const id of panel.pullRequests) if (id !== opened.snapshot.id && !this.hub.pr.has(id)) panel.pullRequests.delete(id)
        return opened
      }
      case 'repinPullRequest': {
        const id = this.ownedPullRequest(panel, args[0])
        const opened = await this.hub.repinPullRequest(id, signal)
        panel.pullRequests.delete(id)
        panel.pullRequests.add(opened.snapshot.id)
        return opened
      }
      case 'checkPullRequest':
        return pr.check(this.ownedPullRequest(panel, args[0]), signal)
      case 'loadPrFeedback':
        return pr.feedback(this.ownedPullRequest(panel, args[0]), args[1], args[2], signal)
      case 'getPrDetail':
        return pr.detail(this.ownedPullRequest(panel, args[0]), args[1], args[2], signal)
      case 'closePullRequest': {
        const id = str(args[0])
        if (panel.pullRequests.delete(id)) pr.close(id)
        return null
      }
      case 'sceneSlot':
        return this.sceneSlot(panel, clientId, args[0] === true)
      case 'reportState': {
        const report = sanitizeReport(args[0])
        if (report) panel.accept(report)
        return null
      }
    }
  }

  /** A snapshot id this panel opened, so one panel cannot read or close another panel's pull request by guessing. */
  private ownedPullRequest(panel: Panel, value: unknown): string {
    if (typeof value !== 'string' || !panel.pullRequests.has(value)) {
      throw new PrError('unknown-snapshot', 'This pull request revision is no longer open. Open the pull request again.')
    }
    return value
  }

  private async repositoryChoices(panel: Panel, handle: unknown): Promise<RepoChoice[]> {
    const seen = new Set<string>()
    const out: RepoChoice[] = []
    const add = (dir: string | undefined, origin: RepoChoice['origin']): void => {
      if (!dir || seen.has(dir)) return
      seen.add(dir)
      out.push({ id: panel.choiceFor(dir), name: basename(dir) || dir, label: redactHome(dir), origin })
    }
    const info = typeof handle === 'string' ? panel.handles.get(handle)?.info : undefined
    add(info?.gitRoot ?? info?.cwd, 'session')
    for (const dir of panel.offered) add(dir, 'copilot')
    if (panel.context.workingDirectory && (await isDirectory(panel.context.workingDirectory))) add(panel.context.workingDirectory, 'workspace')
    for (const dir of await this.hub.knownRepositories().catch(() => [])) add(dir, 'recent')
    return out
  }

  private stream(panel: Panel, url: URL, req: IncomingMessage, res: ServerResponse): void {
    const id = url.searchParams.get('client') ?? ''
    // A replaced view must not come back and replace its replacement: refusing it ends the browser's reconnecting.
    if (!CLIENT_ID.test(id) || panel.superseded.has(id)) return this.text(res, 409, 'This view was replaced by a newer one.')
    if (panel.client && panel.client.id !== id) {
      this.releaseScene(panel)
      panel.superseded.add(panel.client.id)
      if (panel.superseded.size > 16) panel.superseded.delete(panel.superseded.values().next().value as string)
      panel.send('superseded', {})
      panel.dropClient()
    } else if (panel.client) {
      clearInterval(panel.client.keepalive)
      panel.client = null
    }
    res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive' })
    res.write('retry: 3000\n\n')
    const keepalive = setInterval(() => res.write(': keepalive\n\n'), KEEPALIVE_MS)
    keepalive.unref()
    panel.client = { id, res, keepalive }
    // A reloaded page starts from scratch (the host reloads the frame when a panel is focused again): ask it to show
    // what it showed before. The page reports only once its commands are done, so this is the previous page's state.
    if (panel.pending.length === 0 && panel.restore) {
      panel.pending.push({ kind: 'open', ref: panel.restore.ref, label: panel.restore.label })
      if (panel.restore.tab !== 'process') panel.pending.push({ kind: 'view', tab: panel.restore.tab })
    }
    const hello: CanvasHello = { instanceId: panel.instanceId, policy: this.policy }
    panel.send('hello', hello)
    panel.flush()
    req.on('close', () => {
      clearInterval(keepalive)
      if (panel.client?.res === res) {
        panel.client = null
        // A page whose stream dropped asks again when it reconnects; until then its scene is not counted.
        this.releaseScene(panel)
      }
    })
  }

  private async serveAsset(res: ServerResponse, name: string): Promise<void> {
    let decoded: string
    try {
      decoded = decodeURIComponent(name)
    } catch {
      return this.text(res, 400, 'Bad request')
    }
    const dir = resolve(this.options.webRoot, 'assets')
    const file = resolve(dir, decoded)
    if (decoded.includes('\0') || !file.startsWith(dir + sep)) return this.text(res, 404, 'Not found')
    return this.serveFile(res, file, false)
  }

  private async serveFile(res: ServerResponse, file: string, html: boolean): Promise<void> {
    let size: number
    try {
      const info = await stat(file)
      if (!info.isFile()) return this.text(res, 404, 'Not found')
      size = info.size
    } catch {
      return this.text(res, html ? 503 : 404, html ? 'The TRACE canvas page is not built. Run `npm run build:canvas`.' : 'Not found')
    }
    const headers: Record<string, string> = { ...SECURITY_HEADERS, 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream', 'Content-Length': String(size) }
    if (html) {
      headers['Content-Security-Policy'] = CSP
      const body = await readFile(file)
      res.writeHead(200, { ...headers, 'Content-Length': String(body.length) })
      res.end(body)
      return
    }
    res.writeHead(200, headers)
    createReadStream(file).on('error', () => res.destroy()).pipe(res)
  }

  private json(res: ServerResponse, status: number, body: unknown): void {
    const text = JSON.stringify(body)
    res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(Buffer.byteLength(text)) })
    res.end(text)
  }

  private text(res: ServerResponse, status: number, body: string): void {
    res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': String(Buffer.byteLength(body)) })
    res.end(body)
  }
}

function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((done, fail) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > limit) {
        fail(new Error('too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => done(Buffer.concat(chunks)))
    req.on('error', fail)
  })
}
