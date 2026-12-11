// The canvas bridge end to end over real loopback HTTP, with an in-process parser instead of the worker. Every log is
// synthetic (tests/helpers.ts); nothing reads the user's real sessions.
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFile, stat } from 'node:fs/promises'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { importText } from '@core/importer'
import { digestSession } from '../src/main/importFile'
import { Coordinator } from '../src/canvas/server/coordinator'
import { EngineError, TraceEngine } from '../src/canvas/server/engine'
import { TraceHub } from '../src/canvas/server/hub'
import { PoolCore } from '../src/canvas/server/pool'
import type { EncodedSession, ParseJsonFn } from '../src/canvas/server/workers'
import type { PanelReport } from '../src/canvas/protocol'
import { LogBuilder } from './helpers'

const SESSION = '0a1b2c3d-1111-4222-8333-444455556666'

interface Reply {
  status: number
  headers: IncomingMessage['headers']
  body: string
}

function send(url: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method: options.method ?? 'GET', headers: options.headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end(options.body)
  })
}

interface Stream {
  events: { event: string; data: unknown }[]
  next: (event: string) => Promise<unknown>
  ended: Promise<void>
  close: () => void
}

function stream(url: string): Promise<Stream> {
  return new Promise((resolve, reject) => {
    const events: Stream['events'] = []
    const wanted: { event: string; resolve: (data: unknown) => void; from: number }[] = []
    let ended!: () => void
    const endedPromise = new Promise<void>((r) => (ended = r))
    const check = (): void => {
      for (const w of [...wanted]) {
        const found = events.slice(w.from).find((e) => e.event === w.event)
        if (found) {
          wanted.splice(wanted.indexOf(w), 1)
          w.resolve(found.data)
        }
      }
    }
    const req = httpRequest(url, (res) => {
      if (res.statusCode !== 200) {
        res.resume()
        reject(Object.assign(new Error(`status ${res.statusCode}`), { status: res.statusCode }))
        return
      }
      let buffer = ''
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => {
        buffer += chunk
        let at: number
        while ((at = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, at)
          buffer = buffer.slice(at + 2)
          const event = /^event: (.*)$/m.exec(block)?.[1]
          const data = /^data: (.*)$/m.exec(block)?.[1]
          if (event && data) events.push({ event, data: JSON.parse(data) })
        }
        check()
      })
      res.on('close', () => ended())
      let consumed = 0
      resolve({
        events,
        next: (event) =>
          new Promise((r) => {
            // Each call waits for an occurrence after the ones already returned.
            const from = consumed
            wanted.push({
              event,
              from,
              resolve: (data) => {
                consumed = events.findIndex((e, i) => i >= from && e.event === event) + 1
                r(data)
              }
            })
            check()
          }),
        ended: endedPromise,
        close: () => req.destroy()
      })
    })
    req.on('error', () => ended())
    req.end()
  })
}

async function until(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const end = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 5))
  }
}

function report(ref: string | null, extra: Partial<PanelReport> = {}): PanelReport {
  return {
    visible: true,
    suspended: false,
    tab: 'process',
    centerView: 'scene',
    webgl: true,
    dialog: null,
    load: { status: 'idle', ref: null, message: null },
    session: ref ? { ref, kind: 'file', label: 'synthetic', steps: 3, visibleSteps: 3, files: 0, records: 4 } : null,
    selected: null,
    playing: false,
    scene: 'allowed',
    changes: { status: 'idle', repo: null, files: null, error: null },
    map: { status: 'idle', repo: null, parts: null, error: null },
    ...extra
  }
}

let dir: string
let root: string
let web: string
let parses: number
let parseGate: Promise<void> | null
let lastParseSignal: AbortSignal | null
let engine: TraceEngine

const parse: ParseJsonFn = async (request, signal) => {
  parses++
  lastParseSignal = signal
  if (parseGate) await Promise.race([parseGate, new Promise((_, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'aborted' }))))])
  const text = await readFile(request.path, 'utf8')
  const session = importText(text, { source: { label: request.label } })
  const info = await stat(request.path)
  const encoded: EncodedSession = { json: new TextEncoder().encode(JSON.stringify(session)), size: info.size, mtimeMs: info.mtimeMs, digest: digestSession(session) }
  return encoded
}

function makeEngine(options: { maxPanels?: number; graceMs?: number } = {}): TraceEngine {
  const pool = new Coordinator({ dir: null, core: () => new PoolCore({ parse }) })
  const hub = new TraceHub({ pool, analyze: () => Promise.reject(new Error('not used')), root: () => root })
  return new TraceEngine({ hub, webRoot: web, graceMs: options.graceMs ?? 0, maxPanels: options.maxPanels })
}

function api(url: string, method: string, args: unknown[], headers: Record<string, string> = {}): Promise<Reply> {
  const origin = new URL(url).origin
  return send(`${url}api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin, 'x-trace-client': 'client-aaaa', ...headers },
    body: JSON.stringify({ args })
  })
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'trace-canvas-'))
  root = join(dir, 'session-state')
  web = join(dir, 'web')
  mkdirSync(join(root, SESSION), { recursive: true })
  mkdirSync(join(web, 'assets'), { recursive: true })
  const log = new LogBuilder().start('/workspace/acme-portal').user('Fix the login form').assistant('Done.')
  writeFileSync(join(root, SESSION, 'events.jsonl'), log.toString())
  writeFileSync(join(web, 'index.html'), '<!doctype html><title>TRACE</title>')
  writeFileSync(join(web, 'assets', 'app.js'), 'export {}')
  writeFileSync(join(dir, 'secret.txt'), 'not for the page')
  parses = 0
  parseGate = null
  lastParseSignal = null
  engine = makeEngine()
})

afterEach(async () => {
  await engine.shutdown()
  rmSync(dir, { recursive: true, force: true })
})

describe('canvas engine: panels', () => {
  it('serves one loopback server, gives each panel its own unguessable URL and reopens idempotently', async () => {
    const a = await engine.open('panel-a')
    const again = await engine.open('panel-a')
    const b = await engine.open('panel-b')
    expect(a.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/p\/[A-Za-z0-9_-]{32}\/$/)
    expect(again.url).toBe(a.url)
    expect(new URL(b.url).port).toBe(new URL(a.url).port)
    expect(b.url).not.toBe(a.url)
    expect((await engine.stats())).toMatchObject({ panels: 2, serving: true })
  })

  it('refuses more panels than the limit', async () => {
    const small = makeEngine({ maxPanels: 1 })
    try {
      await small.open('one')
      await expect(small.open('two')).rejects.toMatchObject({ code: 'too_many_panels' })
      await expect(small.open('one')).resolves.toBeDefined()
    } finally {
      await small.shutdown()
    }
  })

  it('stops the server once the last panel closes', async () => {
    const { url } = await engine.open('panel-a')
    engine.close('panel-a')
    await new Promise((r) => setTimeout(r, 20))
    expect((await engine.stats())).toMatchObject({ panels: 0, serving: false })
    await expect(send(url)).rejects.toThrow()
  })
})

describe('canvas engine: HTTP boundary', () => {
  it('serves the page with a CSP and refuses unknown tokens, other hosts and asset traversal', async () => {
    const { url } = await engine.open('panel-a')
    const page = await send(url)
    expect(page.status).toBe(200)
    expect(page.headers['content-security-policy']).toContain("connect-src 'self'")
    expect((await send(`${url}assets/app.js`)).status).toBe(200)
    expect((await send(`${url}assets/..%2F..%2Fsecret.txt`)).status).toBe(404)
    const port = new URL(url).port
    expect((await send(`http://127.0.0.1:${port}/p/${'x'.repeat(32)}/`)).status).toBe(404)
    expect((await send(url, { headers: { host: `attacker.example:${port}` } })).status).toBe(421)
  })

  it('accepts API calls only as same-origin JSON', async () => {
    const { url } = await engine.open('panel-a')
    expect((await api(url, 'listSessions', [], { origin: 'http://attacker.example' })).status).toBe(403)
    const plain = await send(`${url}api/listSessions`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' })
    expect(plain.status).toBe(415)
    expect((await api(url, 'readFile', [])).status).toBe(404)
    const listed = JSON.parse((await api(url, 'listSessions', [])).body)
    expect(listed).toMatchObject({ ok: true, value: { total: 1, sessions: [{ id: SESSION }] } })
  })

  it('never takes a file path from the page', async () => {
    const { url } = await engine.open('panel-a')
    const byPath = JSON.parse((await api(url, 'loadSession', [join(root, SESSION, 'events.jsonl')])).body)
    expect(byPath).toMatchObject({ ok: false, error: { code: 'bad-id' } })
    const unknownRef = JSON.parse((await api(url, 'loadSession', ['@not-a-ref'])).body)
    expect(unknownRef).toMatchObject({ ok: false, error: { code: 'unknown-source' } })
    expect(parses).toBe(0)
  })
})

describe('canvas engine: sessions', () => {
  it('returns the parsed session in the API envelope and serves other panels from the shared cache', async () => {
    const a = await engine.open('panel-a')
    const b = await engine.open('panel-b')
    const first = JSON.parse((await api(a.url, 'loadSession', [SESSION])).body)
    expect(first.ok).toBe(true)
    expect(typeof first.value.handle).toBe('string')
    expect(first.value.repoHint).toBe(false)
    expect(first.value.session.steps.length).toBeGreaterThan(0)
    const second = JSON.parse((await api(b.url, 'loadSession', [SESSION])).body)
    expect(second.value.session).toEqual(first.value.session)
    expect(parses).toBe(1)
    expect((await engine.stats()).pool.cache).toMatchObject({ entries: 1, hits: 1 })
    // A handle belongs to the panel that loaded it.
    const foreign = JSON.parse((await api(b.url, 'repoForSession', [first.value.handle])).body)
    expect(foreign).toMatchObject({ ok: false, error: { code: 'unknown-handle' } })
  })

  it('parses a log once when two panels ask at the same time', async () => {
    let release!: () => void
    parseGate = new Promise((r) => (release = r))
    const a = await engine.open('panel-a')
    const b = await engine.open('panel-b')
    const first = api(a.url, 'loadSession', [SESSION])
    await until(() => parses === 1)
    const both = Promise.all([first, api(b.url, 'loadSession', [SESSION])])
    // The second request joins the running parse instead of queueing another.
    await new Promise((r) => setTimeout(r, 50))
    expect((await engine.stats()).pool.parses).toMatchObject({ running: 1, queued: 0 })
    release()
    const replies = await both
    expect(replies.map((r) => JSON.parse(r.body).ok)).toEqual([true, true])
    expect(parses).toBe(1)
  })

  it('cancels a parse when its only panel closes', async () => {
    parseGate = new Promise(() => {})
    const a = await engine.open('panel-a')
    const pending = api(a.url, 'loadSession', [SESSION]).catch(() => null)
    await until(() => lastParseSignal !== null)
    expect(lastParseSignal?.aborted).toBe(false)
    engine.close('panel-a')
    await pending
    expect(lastParseSignal?.aborted).toBe(true)
  })

  it('opens a log Copilot named by path through a panel-scoped reference', async () => {
    const path = join(root, SESSION, 'events.jsonl')
    const { url } = await engine.open('panel-a', { eventsPath: path })
    const events = await stream(`${url}events?client=client-aaaa`)
    const command = (await events.next('command')) as { kind: string; ref: string }
    expect(command).toMatchObject({ kind: 'open' })
    expect(command.ref).toMatch(/^@/)
    expect(JSON.stringify(events.events)).not.toContain(root)
    const loaded = JSON.parse((await api(url, 'loadSession', [command.ref])).body)
    expect(loaded.ok).toBe(true)
    // The reference means nothing to another panel.
    const other = await engine.open('panel-b')
    expect(JSON.parse((await api(other.url, 'loadSession', [command.ref])).body)).toMatchObject({ ok: false, error: { code: 'unknown-source' } })
    events.close()
  })

  it('asks the page to pick a session when Copilot named none, unless it names one before the page connects', async () => {
    const { url } = await engine.open('panel-a')
    const view = await stream(`${url}events?client=client-aaaa`)
    expect(await view.next('command')).toEqual({ kind: 'pick-session' })
    view.close()
    await engine.open('panel-b')
    const late = engine.openSession('panel-b', { sessionId: SESSION }, 50)
    await expect(late).resolves.toMatchObject({ status: 'pending' })
    const b = await engine.open('panel-b')
    const reloaded = await stream(`${b.url}events?client=client-bbbb`)
    expect(await reloaded.next('command')).toMatchObject({ kind: 'open', ref: SESSION })
    expect(reloaded.events.filter((e) => e.event === 'command')).toHaveLength(1)
    reloaded.close()
  })

  it('waits for the page to show a session Copilot asked for', async () => {
    const { url } = await engine.open('panel-a', { view: 'changes' })
    const events = await stream(`${url}events?client=client-aaaa`)
    expect(await events.next('command')).toMatchObject({ kind: 'view', tab: 'changes' })
    const shown = engine.openSession('panel-a', { sessionId: SESSION }, 5_000)
    const command = (await events.next('command')) as { kind: string; ref: string }
    expect(command).toMatchObject({ kind: 'open', ref: SESSION })
    await api(url, 'reportState', [report(SESSION, { load: { status: 'idle', ref: SESSION, message: null } })])
    await expect(shown).resolves.toMatchObject({ status: 'shown' })
    expect(engine.summary('panel-a').report?.session?.ref).toBe(SESSION)
    events.close()
  })

  it('rejects unknown sessions and relative paths from Copilot', async () => {
    await engine.open('panel-a')
    await expect(engine.openSession('panel-a', { sessionId: 'no-such-session' })).rejects.toMatchObject({ code: 'not-found' })
    await expect(engine.openSession('panel-a', { eventsPath: 'relative/events.jsonl' })).rejects.toBeInstanceOf(EngineError)
    await expect(engine.open('panel-b', { repositoryPath: 'relative' })).rejects.toMatchObject({ code: 'invalid_path' })
  })
})

describe('canvas engine: views', () => {
  it('lets one view per panel stream and shuts out the one it replaced', async () => {
    const { url } = await engine.open('panel-a')
    const first = await stream(`${url}events?client=client-aaaa`)
    await first.next('hello')
    const second = await stream(`${url}events?client=client-bbbb`)
    await second.next('hello')
    await first.next('superseded')
    await first.ended
    expect((await api(url, 'listSessions', [], { 'x-trace-client': 'client-aaaa' })).status).toBe(409)
    await expect(stream(`${url}events?client=client-aaaa`)).rejects.toMatchObject({ status: 409 })
    expect((await engine.stats()).connectedViews).toBe(1)
    second.close()
  })

  it('asks a reloaded page to show the session and tab it showed before', async () => {
    const { url } = await engine.open('panel-a', { view: 'process' })
    const first = await stream(`${url}events?client=client-aaaa`)
    await first.next('hello')
    await api(url, 'reportState', [report(SESSION, { tab: 'changes' })])
    first.close()
    await first.ended
    const reloaded = await stream(`${url}events?client=client-cccc`)
    expect(await reloaded.next('command')).toMatchObject({ kind: 'open', ref: SESSION })
    expect(await reloaded.next('command')).toMatchObject({ kind: 'view', tab: 'changes' })
    reloaded.close()
  })

  it('keeps only well-typed, shortened fields of what the page reports', async () => {
    const { url } = await engine.open('panel-a')
    await api(url, 'reportState', [['not', 'a', 'report']])
    expect(engine.summary('panel-a').report).toBeNull()
    await api(url, 'reportState', [{ tab: 'x'.repeat(5000), session: 'everything', load: { status: 7 }, selected: -1, extra: 'dropped' }])
    const kept = engine.summary('panel-a').report
    expect(kept?.tab).toHaveLength(200)
    expect(kept).toMatchObject({ session: null, load: { status: 'idle' }, selected: null })
    expect(kept).not.toHaveProperty('extra')
  })

  it('tells the view when its panel closes', async () => {
    const { url } = await engine.open('panel-a')
    const view = await stream(`${url}events?client=client-aaaa`)
    await view.next('hello')
    engine.close('panel-a')
    await view.next('closed')
    await view.ended
  })
})
