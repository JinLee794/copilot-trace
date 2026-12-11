// Makes TRACE's canvas limits hold across every Copilot conversation of one OS user on this computer, not per
// conversation. Each conversation runs its own extension process; the first of them that needs the pool coordinates:
// it runs the one PoolCore (one parse at a time, one cache, one analysis, two live 3D scenes) and accepts the others on
// a Unix socket in a private folder. The others are thin clients. There is no separate daemon: the coordinating process
// is an ordinary extension process and ends with its conversation; the others notice, one of them takes over, and each
// tells the new coordinator which scenes its views hold. If the folder or socket cannot be used, a process falls back
// to its own pool, and stats say so. Each build of TRACE has its own socket: a parsed session is only ever handed to
// the build that parsed it, so an installed copy and a newer checkout never exchange payloads they might read
// differently.
//
// Access is scoped: the folder is private to the user (0700) and a client proves it can read the folder's secret. The
// protocol carries only log paths to parse, permits, opaque scene-view names and counts. It never carries another
// panel's handles, evidence, repositories or which logs other conversations have open.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, statSync, unlinkSync } from 'node:fs'
import { chmod, link, lstat, mkdir, open, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { connect, createServer, type Server, type Socket } from 'node:net'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { LoadProgress } from '../../core/api'
import { JobAbortedError } from './jobs'
import { type PoolCore, type PermitKind, type PoolLoaded, type PoolLoadRequest, type PoolStats, type SceneReply } from './pool'
import { encodeFrame, FrameReader } from './wire'

export const PROTOCOL = 1
const SECRET_NAME = 'secret'
const BUILD_ID = /^[0-9a-f]{1,16}$/
const HANDSHAKE_MS = 3_000
const IDLE_MS = 15_000
const CHECK_MS = 2_000
const STALE_LOCK_MS = 10_000
const MAX_SOCKET_PATH = 100
const ELECTION_ATTEMPTS = 60
const MAX_LABEL = 300
const MAX_PATH = 4096
const MAX_VIEW = 300

export type PoolRole = 'idle' | 'leader' | 'client' | 'local'

export interface CoordinationStats extends PoolStats {
  /** leader: this process coordinates; client: another one does; local: limits are this process's own; idle: not in use. */
  role: PoolRole
  /** Conversations whose TRACE panels use this pool right now, when known. */
  providers: number
  /** Why limits are local, when they are. */
  note?: string
}

export interface Permit {
  release(): void
  /** Aborted when the pool that granted the permit is gone; the work should stop and ask again. */
  readonly lost: AbortSignal
}

/** The pool's coordinator went away while a request was in flight. Asking again reaches the new one. */
export class PoolLostError extends Error {
  readonly code = 'coordination-lost'
  constructor() {
    super('The TRACE process coordinating this computer stopped. Try again.')
  }
}

export class PoolRemoteError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
  }
}

export type SceneEvent = 'granted' | 'queued'

/** `$COPILOT_HOME/extensions/copilot-trace/artifacts/coordination`, or null when turned off. */
export function defaultCoordinationDir(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.TRACE_COORDINATION === 'off') return null
  if (env.TRACE_COORDINATION_DIR && env.TRACE_COORDINATION_DIR.trim() !== '') return env.TRACE_COORDINATION_DIR
  const home = env.COPILOT_HOME && env.COPILOT_HOME.trim() !== '' ? env.COPILOT_HOME : join(homedir(), '.copilot')
  return join(home, 'extensions', 'copilot-trace', 'artifacts', 'coordination')
}

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms).unref())
const jitter = (min: number, max: number): number => min + Math.floor(Math.random() * (max - min))
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** The folder must be a real directory of this user that nobody else can enter. */
async function prepareDir(dir: string): Promise<void> {
  if (!isAbsolute(dir)) throw new Error('The coordination folder must be an absolute path.')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const info = await lstat(dir)
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('The coordination path is not a plain folder.')
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) throw new Error('The coordination folder belongs to another user.')
  if ((info.mode & 0o077) !== 0) await chmod(dir, 0o700)
}

/** The folder's shared secret, created once, atomically, readable by this user only. */
async function ensureSecret(dir: string): Promise<Buffer> {
  const path = join(dir, SECRET_NAME)
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const info = await lstat(path)
      if (!info.isFile() || (typeof process.getuid === 'function' && info.uid !== process.getuid()) || (info.mode & 0o077) !== 0) {
        throw new Error('The coordination secret is not private to this user.')
      }
      const text = (await readFile(path, 'utf8')).trim()
      if (/^[0-9a-f]{64}$/.test(text)) return Buffer.from(text, 'hex')
      throw new Error('The coordination secret is damaged.')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const temp = join(dir, `${SECRET_NAME}.${process.pid}.${randomBytes(4).toString('hex')}`)
    await writeFile(temp, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' })
    try {
      await link(temp, path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    } finally {
      await unlink(temp).catch(() => {})
    }
  }
  throw new Error('The coordination secret could not be created.')
}

/** `pool.sock`, or `p-<build>.sock` for a build. Kept short: socket paths are limited to about 100 bytes. */
function socketPath(dir: string, build: string | undefined): string | null {
  if (process.platform === 'win32') return `\\\\.\\pipe\\copilot-trace-${Buffer.from(dir).toString('hex').slice(-48)}${build ? `-${build}` : ''}`
  const path = join(dir, build ? `p-${build}.sock` : 'pool.sock')
  return Buffer.byteLength(path) <= MAX_SOCKET_PATH ? path : null
}

function tryConnect(path: string): Promise<{ socket: Socket } | { code: string }> {
  return new Promise((done) => {
    const socket = connect(path)
    const fail = (error: NodeJS.ErrnoException): void => {
      socket.destroy()
      done({ code: error.code ?? 'EUNKNOWN' })
    }
    socket.once('error', fail)
    socket.once('connect', () => {
      socket.off('error', fail)
      socket.unref()
      done({ socket })
    })
  })
}

/** Runs `task` while holding a lock file; a lock left by a process that died is taken over. */
async function withLock<T>(path: string, task: () => Promise<T>): Promise<T> {
  for (let attempt = 0; attempt < 250; attempt++) {
    let handle: Awaited<ReturnType<typeof open>> | null = null
    try {
      handle = await open(path, 'wx', 0o600)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    if (handle) {
      try {
        try {
          await handle.writeFile(String(process.pid))
        } finally {
          await handle.close()
        }
        return await task()
      } finally {
        await unlink(path).catch(() => {})
      }
    }
    try {
      const [text, info] = await Promise.all([readFile(path, 'utf8'), stat(path)])
      const pid = Number(text)
      if ((Number.isSafeInteger(pid) && pid > 0 && !alive(pid)) || Date.now() - info.mtimeMs > STALE_LOCK_MS) await unlink(path).catch(() => {})
    } catch {
      // Gone already, or being written: try again.
    }
    await sleep(jitter(10, 30))
  }
  throw new Error('The coordination lock stayed busy.')
}

function send(socket: Socket, header: Record<string, unknown>, body?: Uint8Array): void {
  if (socket.destroyed) return
  for (const part of encodeFrame(header, body)) socket.write(part)
}

interface Backend {
  readonly kind: 'leader' | 'client' | 'local'
  load(request: PoolLoadRequest, options: { signal?: AbortSignal; onProgress?: (progress: LoadProgress) => void }): Promise<PoolLoaded>
  acquire(kind: PermitKind, signal?: AbortSignal): Promise<Permit>
  scene(view: string, want: boolean): Promise<SceneReply>
  stats(): Promise<PoolStats & { providers: number }>
  setActive(active: boolean): void
  close(): void
}

/** This process's own pool, used when this process coordinates (`leader`) or cannot (`local`). */
class SelfBackend implements Backend {
  readonly lost = new AbortController()
  active = true

  constructor(
    readonly kind: 'leader' | 'local',
    readonly core: PoolCore,
    private readonly others: () => number
  ) {}

  load(request: PoolLoadRequest, options: { signal?: AbortSignal; onProgress?: (progress: LoadProgress) => void }): Promise<PoolLoaded> {
    return this.core.load(request, options)
  }

  async acquire(kind: PermitKind, signal?: AbortSignal): Promise<Permit> {
    const release = await this.core.acquire('self', kind, signal)
    return { release, lost: this.lost.signal }
  }

  async scene(view: string, want: boolean): Promise<SceneReply> {
    return this.core.scene('self', view, want)
  }

  async stats(): Promise<PoolStats & { providers: number }> {
    return { ...this.core.stats(), providers: this.others() + (this.active ? 1 : 0) }
  }

  setActive(active: boolean): void {
    this.active = active
    if (!active) this.core.dropOwner('self')
  }

  close(): void {
    this.lost.abort()
    this.core.reset()
  }
}

/** The coordinating process's view of its own pool; it also decides when the process stops serving the others. */
class LeaderBackend implements Backend {
  readonly kind = 'leader'
  leader!: Leader

  load(request: PoolLoadRequest, options: { signal?: AbortSignal; onProgress?: (progress: LoadProgress) => void }): Promise<PoolLoaded> {
    return this.leader.self.load(request, options)
  }

  acquire(kind: PermitKind, signal?: AbortSignal): Promise<Permit> {
    return this.leader.self.acquire(kind, signal)
  }

  scene(view: string, want: boolean): Promise<SceneReply> {
    return this.leader.self.scene(view, want)
  }

  stats(): Promise<PoolStats & { providers: number }> {
    return this.leader.self.stats()
  }

  setActive(active: boolean): void {
    this.leader.setActive(active)
  }

  close(): void {
    this.leader.stop()
  }
}

interface Conn {
  owner: string
  socket: Socket
  authed: boolean
  aborts: Map<number, AbortController>
  permits: Map<number, () => void>
}

/** The coordinating process: its own pool, served to other providers over the socket. */
class Leader {
  readonly self: SelfBackend
  private readonly conns = new Map<string, Conn>()
  private nextOwner = 1
  private idleTimer: NodeJS.Timeout | null = null
  private readonly checkTimer: NodeJS.Timeout
  private stopped = false
  private readonly onExit = (): void => this.unlinkIfOurs()

  constructor(
    core: PoolCore,
    private readonly server: Server,
    private readonly path: string,
    private readonly ino: number,
    private readonly secret: Buffer,
    private readonly idleMs: number,
    private readonly hooks: { granted: (view: string) => void; stopped: (stoodDown: boolean) => void }
  ) {
    this.self = new SelfBackend('leader', core, () => this.conns.size)
    core.onSceneGranted = (owner, view) => {
      if (owner === 'self') hooks.granted(view)
      else {
        const conn = this.conns.get(owner)
        if (conn) send(conn.socket, { t: 'scene', view, state: 'granted' })
        else core.scene(owner, view, false)
      }
    }
    server.on('connection', (socket) => this.accept(socket))
    // Someone removed or replaced the socket (a takeover after a crash raced with this one): stand down so that only
    // one pool remains.
    this.checkTimer = setInterval(() => {
      if (process.platform === 'win32') return
      stat(this.path).then(
        (info) => {
          if (info.ino !== this.ino) this.stop(true)
        },
        () => this.stop(true)
      )
    }, CHECK_MS)
    this.checkTimer.unref()
    process.once('exit', this.onExit)
  }

  get providers(): number {
    return this.conns.size
  }

  setActive(active: boolean): void {
    this.self.setActive(active)
    this.considerIdle()
  }

  /** Stops serving. `stoodDown`: another process coordinates now, so this one must not remove its socket. */
  stop(stoodDown = false): void {
    if (this.stopped) return
    this.stopped = true
    if (this.idleTimer) clearTimeout(this.idleTimer)
    clearInterval(this.checkTimer)
    process.off('exit', this.onExit)
    this.server.close()
    if (!stoodDown) this.unlinkIfOurs()
    for (const conn of [...this.conns.values()]) conn.socket.destroy()
    this.self.close()
    this.hooks.stopped(stoodDown)
  }

  private unlinkIfOurs(): void {
    if (process.platform === 'win32') return
    try {
      if (statSync(this.path).ino === this.ino) unlinkSync(this.path)
    } catch {
      // Already gone.
    }
  }

  private considerIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = null
    if (this.stopped || this.self.active || this.conns.size > 0) return
    this.idleTimer = setTimeout(() => this.stop(), this.idleMs)
    this.idleTimer.unref()
  }

  private accept(socket: Socket): void {
    socket.unref()
    if (this.stopped) {
      socket.destroy()
      return
    }
    const conn: Conn = { owner: `p${this.nextOwner++}`, socket, authed: false, aborts: new Map(), permits: new Map() }
    const reader = new FrameReader()
    const handshake = setTimeout(() => socket.destroy(), HANDSHAKE_MS)
    handshake.unref()
    socket.on('data', (chunk: Buffer) => {
      try {
        for (const frame of reader.push(chunk)) this.handle(conn, frame.header, handshake)
      } catch {
        socket.destroy()
      }
    })
    socket.on('error', () => socket.destroy())
    socket.on('close', () => {
      clearTimeout(handshake)
      for (const controller of conn.aborts.values()) controller.abort()
      for (const release of conn.permits.values()) release()
      conn.aborts.clear()
      conn.permits.clear()
      if (this.conns.get(conn.owner) === conn) {
        this.conns.delete(conn.owner)
        this.self.core.dropOwner(conn.owner)
      }
      this.considerIdle()
    })
  }

  private handle(conn: Conn, h: Record<string, unknown>, handshake: NodeJS.Timeout): void {
    const { socket } = conn
    if (!conn.authed) {
      const token = typeof h.token === 'string' && /^[0-9a-f]{64}$/.test(h.token) ? Buffer.from(h.token, 'hex') : null
      if (h.t !== 'hello' || !token || !timingSafeEqual(token, this.secret)) {
        socket.destroy()
        return
      }
      clearTimeout(handshake)
      if (h.v !== PROTOCOL) {
        send(socket, { t: 'refused', reason: `protocol ${String(h.v)} is not ${PROTOCOL}` })
        socket.end()
        return
      }
      conn.authed = true
      this.conns.set(conn.owner, conn)
      this.considerIdle()
      send(socket, { t: 'welcome', v: PROTOCOL })
      return
    }
    const id = typeof h.id === 'number' && Number.isSafeInteger(h.id) ? h.id : -1
    const core = this.self.core
    const fail = (error: unknown): void => {
      const code = typeof (error as { code?: unknown })?.code === 'string' ? (error as { code: string }).code : 'failed'
      send(socket, { t: 'error', id, code, message: message(error).slice(0, 300) })
    }
    switch (h.t) {
      case 'load': {
        if (id < 0 || typeof h.path !== 'string' || !isAbsolute(h.path) || h.path.length > MAX_PATH || h.path.includes('\0')) return fail(new PoolRemoteError('bad-request', 'Bad load request.'))
        const label = typeof h.label === 'string' ? h.label.slice(0, MAX_LABEL) : 'events.jsonl'
        const cwd = typeof h.cwd === 'string' && h.cwd.length <= MAX_PATH ? h.cwd : undefined
        const controller = new AbortController()
        conn.aborts.set(id, controller)
        core
          .load({ path: h.path, label, cwd }, { signal: controller.signal, onProgress: (progress) => send(socket, { t: 'progress', id, progress }) })
          .then(
            (loaded) => send(socket, { t: 'loaded', id, digest: loaded.digest, size: loaded.size, mtimeMs: loaded.mtimeMs, cached: loaded.cached }, loaded.json),
            fail
          )
          .finally(() => conn.aborts.delete(id))
        return
      }
      case 'cancel':
        conn.aborts.get(id)?.abort()
        return
      case 'acquire': {
        if (id < 0) return
        const controller = new AbortController()
        conn.aborts.set(id, controller)
        core.acquire(conn.owner, 'analysis', controller.signal).then(
          (release) => {
            conn.aborts.delete(id)
            if (socket.destroyed) return release()
            conn.permits.set(id, release)
            send(socket, { t: 'granted', id })
          },
          (error) => {
            conn.aborts.delete(id)
            fail(error)
          }
        )
        return
      }
      case 'release':
        conn.aborts.get(id)?.abort()
        conn.permits.get(id)?.()
        conn.permits.delete(id)
        return
      case 'scene': {
        if (typeof h.view !== 'string' || h.view.length === 0 || h.view.length > MAX_VIEW) return fail(new PoolRemoteError('bad-request', 'Bad scene request.'))
        send(socket, { t: 'scene', id, view: h.view, state: core.scene(conn.owner, h.view, h.want === true) })
        return
      }
      case 'stats':
        send(socket, { t: 'stats', id, stats: { ...core.stats(), providers: this.conns.size + (this.self.active ? 1 : 0) } })
        return
      default:
        fail(new PoolRemoteError('bad-request', 'Unknown request.'))
    }
  }
}

interface Pending {
  resolve: (value: { header: Record<string, unknown>; body: Buffer | null }) => void
  reject: (error: unknown) => void
  onProgress?: (progress: LoadProgress) => void
}

/** A process whose pool is another process's. */
class Client implements Backend {
  readonly kind = 'client'
  private readonly pending = new Map<number, Pending>()
  private readonly lost = new AbortController()
  private nextId = 1

  constructor(
    private readonly socket: Socket,
    reader: FrameReader,
    private readonly hooks: { granted: (view: string) => void; lost: (client: Client) => void }
  ) {
    socket.on('data', (chunk: Buffer) => {
      try {
        for (const frame of reader.push(chunk)) this.handle(frame.header, frame.body)
      } catch {
        socket.destroy()
      }
    })
    socket.on('error', () => socket.destroy())
    socket.on('close', () => {
      this.lost.abort()
      for (const pending of this.pending.values()) pending.reject(new PoolLostError())
      this.pending.clear()
      hooks.lost(this)
    })
  }

  async load(request: PoolLoadRequest, options: { signal?: AbortSignal; onProgress?: (progress: LoadProgress) => void }): Promise<PoolLoaded> {
    const { signal } = options
    if (signal?.aborted) throw new JobAbortedError()
    const id = this.nextId++
    const reply = this.request(id, { t: 'load', id, path: request.path, label: request.label, cwd: request.cwd }, options.onProgress)
    const onAbort = (): void => {
      send(this.socket, { t: 'cancel', id })
      this.pending.get(id)?.reject(new JobAbortedError())
      this.pending.delete(id)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const { header, body } = await reply
      const digest = header.digest as PoolLoaded['digest']
      if (!body || typeof header.size !== 'number' || typeof header.mtimeMs !== 'number' || typeof digest !== 'object') throw new PoolRemoteError('failed', 'The coordinating process answered in an unexpected form.')
      return { json: body, digest, size: header.size, mtimeMs: header.mtimeMs, cached: header.cached === true }
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }

  async acquire(_kind: PermitKind, signal?: AbortSignal): Promise<Permit> {
    if (signal?.aborted) throw new JobAbortedError()
    const id = this.nextId++
    const reply = this.request(id, { t: 'acquire', id, kind: 'analysis' })
    const onAbort = (): void => {
      send(this.socket, { t: 'release', id })
      this.pending.get(id)?.reject(new JobAbortedError())
      this.pending.delete(id)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      await reply
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
    let released = false
    return {
      release: () => {
        if (released) return
        released = true
        send(this.socket, { t: 'release', id })
      },
      lost: this.lost.signal
    }
  }

  async scene(view: string, want: boolean): Promise<SceneReply> {
    const id = this.nextId++
    const { header } = await this.request(id, { t: 'scene', id, view, want })
    return header.state === 'granted' || header.state === 'queued' ? header.state : 'released'
  }

  async stats(): Promise<PoolStats & { providers: number }> {
    const id = this.nextId++
    const { header } = await this.request(id, { t: 'stats', id })
    return header.stats as PoolStats & { providers: number }
  }

  setActive(): void {}

  close(): void {
    this.socket.destroy()
  }

  private request(id: number, header: Record<string, unknown>, onProgress?: (progress: LoadProgress) => void): Promise<{ header: Record<string, unknown>; body: Buffer | null }> {
    if (this.socket.destroyed) return Promise.reject(new PoolLostError())
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, onProgress })
      send(this.socket, header)
    })
  }

  private handle(header: Record<string, unknown>, body: Buffer | null): void {
    if (header.t === 'scene' && header.id === undefined) {
      if (typeof header.view === 'string' && header.state === 'granted') this.hooks.granted(header.view)
      return
    }
    const id = typeof header.id === 'number' ? header.id : -1
    const pending = this.pending.get(id)
    if (!pending) {
      // An answer nobody waits for any more: hand back what it granted.
      if (header.t === 'granted') send(this.socket, { t: 'release', id })
      return
    }
    if (header.t === 'progress') {
      pending.onProgress?.(header.progress as LoadProgress)
      return
    }
    this.pending.delete(id)
    if (header.t === 'error') pending.reject(new PoolRemoteError(typeof header.code === 'string' ? header.code : 'failed', typeof header.message === 'string' ? header.message : 'Failed.'))
    else pending.resolve({ header, body })
  }
}

async function handshake(socket: Socket, secret: Buffer): Promise<{ ok: true; reader: FrameReader } | { ok: false; refused?: string }> {
  return new Promise((done) => {
    const reader = new FrameReader()
    const finish = (result: { ok: true; reader: FrameReader } | { ok: false; refused?: string }): void => {
      clearTimeout(timer)
      socket.off('data', onData)
      socket.off('close', onClose)
      if (!result.ok) socket.destroy()
      done(result)
    }
    const timer = setTimeout(() => finish({ ok: false }), HANDSHAKE_MS)
    timer.unref()
    const onClose = (): void => finish({ ok: false })
    const onData = (chunk: Buffer): void => {
      try {
        const [frame] = reader.push(chunk)
        if (!frame) return
        if (frame.header.t === 'welcome') finish({ ok: true, reader })
        else finish({ ok: false, refused: typeof frame.header.reason === 'string' ? frame.header.reason : 'refused' })
      } catch {
        finish({ ok: false })
      }
    }
    socket.on('data', onData)
    socket.on('close', onClose)
    send(socket, { t: 'hello', v: PROTOCOL, token: secret.toString('hex') })
  })
}

export interface CoordinatorOptions {
  /** The private coordination folder, or null to keep limits local to this process. */
  dir: string | null
  /** Builds a pool when this process coordinates or falls back. */
  core: () => PoolCore
  /** How long a coordinating process with no panels and no clients keeps serving. */
  idleMs?: number
  /** Identifies this build of TRACE (a short hex hash); only processes of the same build share a pool. */
  build?: string
  log?: (message: string) => void
}

/** The pool as one process sees it, whichever process actually holds it. */
export class Coordinator {
  private backend: Backend | null = null
  private electing: Promise<Backend> | null = null
  private retained = 0
  private closed = false
  private note: string | undefined
  /** This process's scene views and what the pool answered, so a new coordinator can be told after a takeover. */
  private readonly views = new Map<string, SceneEvent>()
  /** Views whose request has not been answered yet; their own request reaches whichever coordinator is chosen. */
  private readonly asking = new Set<string>()
  private readonly listeners = new Set<(view: string, state: SceneEvent) => void>()

  constructor(private readonly options: CoordinatorOptions) {}

  /** A panel server of this process is running. */
  retain(): void {
    this.retained++
    this.backend?.setActive(true)
  }

  /** A panel server of this process stopped. With none left, a client leaves; a coordinator stays while others use it. */
  release(): void {
    this.retained = Math.max(0, this.retained - 1)
    if (this.retained > 0) return
    this.views.clear()
    this.asking.clear()
    const backend = this.backend
    if (!backend) return
    if (backend.kind === 'leader') backend.setActive(false)
    else {
      this.backend = null
      backend.close()
    }
  }

  /** Leaves the pool at once: a coordinating process stops serving and the others take over. */
  close(): void {
    this.closed = true
    this.retained = 0
    this.views.clear()
    this.asking.clear()
    const backend = this.backend
    this.backend = null
    backend?.close()
  }

  onScene(listener: (view: string, state: SceneEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  async load(request: PoolLoadRequest, options: { signal?: AbortSignal; onProgress?: (progress: LoadProgress) => void } = {}): Promise<PoolLoaded> {
    for (let attempt = 0; ; attempt++) {
      const backend = await this.ensure()
      try {
        return await backend.load(request, options)
      } catch (error) {
        if (!(error instanceof PoolLostError) || attempt >= 2 || options.signal?.aborted) throw error
      }
    }
  }

  async acquire(kind: PermitKind, signal?: AbortSignal): Promise<Permit> {
    for (let attempt = 0; ; attempt++) {
      const backend = await this.ensure()
      try {
        return await backend.acquire(kind, signal)
      } catch (error) {
        if (!(error instanceof PoolLostError) || attempt >= 2 || signal?.aborted) throw error
      }
    }
  }

  /** Asks for (or gives up) a live 3D scene for `view`. A queued view is told through onScene when it is granted. */
  async scene(view: string, want: boolean): Promise<SceneReply> {
    if (!want) {
      this.views.delete(view)
      this.asking.delete(view)
      const backend = this.backend
      if (!backend) return 'released'
      return backend.scene(view, false).catch(() => 'released' as const)
    }
    if (this.views.has(view)) {
      // Already answered: ask again (idempotent) without counting it as a new request.
      const backend = await this.ensure()
      let state = await backend.scene(view, true)
      if (!this.views.has(view)) return 'released'
      if (state === 'queued' && this.views.get(view) === 'granted') state = 'granted'
      if (state !== 'released') this.views.set(view, state)
      return state
    }
    this.asking.add(view)
    try {
      for (let attempt = 0; ; attempt++) {
        const backend = await this.ensure()
        let state: SceneReply
        try {
          state = await backend.scene(view, true)
        } catch (error) {
          if (error instanceof PoolLostError && attempt < 2 && this.asking.has(view)) continue
          throw error
        }
        if (!this.asking.has(view)) {
          if (!this.views.has(view)) void backend.scene(view, false).catch(() => {})
          return 'released'
        }
        // A grant can arrive in the same read as an earlier "queued" answer and be handled first: the grant is newer.
        if (state === 'queued' && this.views.get(view) === 'granted') state = 'granted'
        if (state === 'released') this.views.delete(view)
        else this.views.set(view, state)
        return state
      }
    } finally {
      this.asking.delete(view)
    }
  }

  async stats(): Promise<CoordinationStats> {
    const backend = this.backend
    const role: PoolRole = backend?.kind ?? 'idle'
    if (backend) {
      try {
        return { ...(await backend.stats()), role, note: this.note }
      } catch {
        // Lost while asking: report as idle.
      }
    }
    return {
      cache: { entries: 0, bytes: 0, maxBytes: 0, hits: 0, misses: 0, evictions: 0 },
      parses: { running: 0, queued: 0, started: 0 },
      analyses: { running: 0, queued: 0 },
      scenes: { live: 0, waiting: 0, max: 0 },
      role: 'idle',
      providers: 0,
      note: this.note
    }
  }

  private ensure(): Promise<Backend> {
    if (this.backend) return Promise.resolve(this.backend)
    if (!this.electing) {
      this.electing = this.elect().then(
        (backend) => {
          this.electing = null
          if (this.closed) {
            backend.close()
            throw new JobAbortedError('TRACE is shutting down.')
          }
          this.backend = backend
          backend.setActive(this.retained > 0)
          if (this.views.size > 0) void this.reannounce(backend)
          return backend
        },
        (error: unknown) => {
          this.electing = null
          throw error
        }
      )
    }
    return this.electing
  }

  /** After a takeover: holders first, then waiters. A view the new coordinator cannot seat gives its scene up. */
  private async reannounce(backend: Backend): Promise<void> {
    const order = [...this.views].sort((a, b) => (a[1] === b[1] ? 0 : a[1] === 'granted' ? -1 : 1))
    for (const [view, before] of order) {
      if (this.backend !== backend || !this.views.has(view)) return
      let state: SceneReply
      try {
        state = await backend.scene(view, true)
      } catch {
        return
      }
      if (!this.views.has(view)) continue
      const now: SceneEvent = state === 'granted' ? 'granted' : 'queued'
      this.views.set(view, now)
      if (now !== before) this.emit(view, now)
    }
  }

  private granted(view: string): void {
    if (!this.views.has(view) && !this.asking.has(view)) {
      void this.backend?.scene(view, false).catch(() => {})
      return
    }
    this.views.set(view, 'granted')
    this.emit(view, 'granted')
  }

  private emit(view: string, state: SceneEvent): void {
    for (const listener of this.listeners) listener(view, state)
  }

  /** The coordinator this process used is gone. Views still open need a new one, so take part in choosing it. */
  private lostBackend(backend: Backend): void {
    if (this.backend !== backend) return
    this.backend = null
    if (this.closed || (this.retained === 0 && this.views.size === 0)) return
    setTimeout(() => {
      if (!this.backend && !this.closed && (this.retained > 0 || this.views.size > 0)) void this.ensure().catch((error: unknown) => this.options.log?.(`TRACE could not rejoin the shared canvas limits: ${message(error)}`))
    }, jitter(10, 60)).unref()
  }

  private local(note: string): Backend {
    this.note = note
    this.options.log?.(`TRACE canvas limits apply to this conversation only: ${note}`)
    return new SelfBackend('local', this.options.core(), () => 0)
  }

  private async elect(): Promise<Backend> {
    const dir = this.options.dir
    if (!dir) return this.local('coordination is turned off.')
    let secret: Buffer
    try {
      await prepareDir(dir)
      secret = await ensureSecret(dir)
    } catch (error) {
      return this.local(`the coordination folder cannot be used (${message(error)}).`)
    }
    const build = this.options.build && BUILD_ID.test(this.options.build) ? this.options.build : undefined
    const path = socketPath(dir, build)
    if (!path) return this.local('the coordination folder path is too long for a socket.')
    this.note = undefined
    let unanswered = 0
    for (let attempt = 0; attempt < ELECTION_ATTEMPTS; attempt++) {
      const reached = await tryConnect(path)
      if ('socket' in reached) {
        const shake = await handshake(reached.socket, secret)
        if (shake.ok) return new Client(reached.socket, shake.reader, { granted: (view) => this.granted(view), lost: (client) => this.lostBackend(client) })
        if (shake.refused) return this.local(`another TRACE build coordinates on this computer (${shake.refused}).`)
        if (++unanswered >= 3) return this.local('the coordinating TRACE process does not answer.')
      } else if (reached.code === 'ENOENT') {
        const leader = await this.lead(path, secret).catch((error: unknown) => error as Error)
        if (leader instanceof Error) return this.local(`the coordination socket cannot be opened (${leader.message}).`)
        if (leader) return leader
      } else if (reached.code === 'ECONNREFUSED') {
        // A socket left by a process that ended without removing it. Take it over, one process at a time.
        const leader = await withLock(join(dir, build ? `takeover-${build}.lock` : 'takeover.lock'), async () => {
          const again = await tryConnect(path)
          if ('socket' in again) {
            again.socket.destroy()
            return null
          }
          if (again.code === 'ECONNREFUSED') await unlink(path).catch(() => {})
          return this.lead(path, secret)
        }).catch((error: unknown) => error as Error)
        if (leader instanceof Error) return this.local(`the coordination socket cannot be recovered (${leader.message}).`)
        if (leader) return leader
      } else {
        return this.local(`the coordination socket cannot be reached (${reached.code}).`)
      }
      await sleep(jitter(10, 50))
    }
    return this.local('no TRACE process could coordinate in time.')
  }

  /** Becomes the coordinator, unless another process already listens on the socket. */
  private async lead(path: string, secret: Buffer): Promise<Backend | null> {
    const server = createServer()
    const listening = await new Promise<boolean>((done, fail) => {
      // Another process bound the path first (macOS reports EEXIST rather than EADDRINUSE when it races with us).
      server.once('error', (error: NodeJS.ErrnoException) => (error.code === 'EADDRINUSE' || error.code === 'EEXIST' ? done(false) : fail(error)))
      server.listen(path, () => done(true))
    })
    if (!listening) return null
    server.unref()
    // Synchronous from here until the Leader handles connections, so that none arrives unhandled. The folder already
    // keeps others out; the socket itself is owner-only too.
    let ino = 0
    if (process.platform !== 'win32') {
      try {
        chmodSync(path, 0o600)
      } catch {
        // Best effort: the folder is what keeps others out.
      }
      ino = statSync(path).ino
    }
    const backend = new LeaderBackend()
    backend.leader = new Leader(this.options.core(), server, path, ino, secret, this.options.idleMs ?? IDLE_MS, {
      granted: (view) => this.granted(view),
      stopped: (stoodDown) => {
        if (this.backend !== backend) return
        if (stoodDown) this.lostBackend(backend)
        else this.backend = null
      }
    })
    return backend
  }
}
