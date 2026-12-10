// The Copilot extension around the canvas server: its activation manifest, the SDK-free provider, that a process
// serving a panel ends with its connection to Copilot even while a view is still connected, and that the extension
// processes of two conversations share one set of limits, also when the one coordinating them crashes.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { request as httpRequest, type ClientRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'vite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { LogBuilder } from './helpers'

const EXTENSION = resolve('.github/extensions/copilot-trace')
const manifest = JSON.parse(readFileSync(join(EXTENSION, 'extension.json'), 'utf8'))

interface ProviderModule {
  createTraceProvider: (options: Record<string, unknown>) => {
    actions: Record<string, (ctx: unknown) => Promise<unknown>>
    open: (ctx: unknown) => Promise<{ url?: string; title?: string; status?: string }>
    onClose: (ctx: unknown) => void
    shutdown: () => Promise<void>
    readonly loaded: boolean
  }
}

const loadProvider = (): Promise<ProviderModule> => import(pathToFileURL(join(EXTENSION, 'provider.mjs')).href)
const toError = (code: string, message: string): Error => Object.assign(new Error(message), { code, name: 'CanvasError' })

function hasNull(value: unknown): boolean {
  if (value === null) return true
  if (Array.isArray(value)) return value.some(hasNull)
  if (typeof value === 'object') return Object.values(value as object).some(hasNull)
  return false
}

describe('activation manifest', () => {
  it('uses only the fields that keep the extension dormant until a canvas opens', () => {
    expect(Object.keys(manifest).sort()).toEqual(['canvases', 'initialization', 'version'])
    expect(manifest).toMatchObject({ version: 1, initialization: 'module' })
    expect(hasNull(manifest)).toBe(false)
    for (const canvas of manifest.canvases) {
      for (const key of Object.keys(canvas)) expect(['id', 'displayName', 'description', 'icon', 'inputSchema', 'actions']).toContain(key)
      for (const action of canvas.actions ?? []) {
        for (const key of Object.keys(action)) expect(['name', 'description', 'inputSchema']).toContain(key)
        expect(action.name.startsWith('canvas.')).toBe(false)
      }
    }
  })

  it('declares exactly the actions the provider handles', async () => {
    const { createTraceProvider } = await loadProvider()
    const provider = createTraceProvider({ toError })
    const declared = manifest.canvases[0].actions.map((a: { name: string }) => a.name).sort()
    expect(Object.keys(provider.actions).sort()).toEqual(declared)
  })
})

describe('provider', () => {
  it('loads nothing until a canvas opens, and explains a missing build', async () => {
    const { createTraceProvider } = await loadProvider()
    const missing = new URL(pathToFileURL(join(tmpdir(), 'trace-canvas-missing', 'server', 'index.mjs')).href)
    let imported = 0
    const provider = createTraceProvider({ toError, serverUrl: missing, importServer: async () => (imported++, {}) })
    expect(provider.loaded).toBe(false)
    await expect(provider.open({ instanceId: 'a', input: {} })).rejects.toMatchObject({ code: 'not_built' })
    expect(imported).toBe(0)
  })

  it('creates one engine for all panels and hands it the Copilot session context', async () => {
    const { createTraceProvider } = await loadProvider()
    const dir = mkdtempSync(join(tmpdir(), 'trace-provider-'))
    mkdirSync(join(dir, 'server'))
    mkdirSync(join(dir, 'web'))
    writeFileSync(join(dir, 'server', 'index.mjs'), '')
    writeFileSync(join(dir, 'web', 'index.html'), '')
    const calls: unknown[][] = []
    let engines = 0
    const fakeEngine = {
      open: async (...args: unknown[]) => (calls.push(args), { url: 'http://127.0.0.1:1/p/t/', title: 'TRACE', status: undefined }),
      close: (id: string) => calls.push(['close', id]),
      shutdown: async () => calls.push(['shutdown']),
      summary: () => {
        throw Object.assign(new Error('That TRACE panel is not open.'), { code: 'unknown_panel' })
      },
      stats: () => ({})
    }
    const provider = createTraceProvider({
      toError,
      serverUrl: pathToFileURL(join(dir, 'server', 'index.mjs')),
      importServer: async () => ({ createEngine: () => (engines++, fakeEngine) })
    })
    try {
      const opened = await provider.open({ instanceId: 'a', sessionId: 'copilot-1', workingDirectory: '/work', input: { sessionId: 'current' } })
      expect(opened).toEqual({ url: 'http://127.0.0.1:1/p/t/', title: 'TRACE' })
      await provider.open({ instanceId: 'b', sessionId: 'copilot-1' })
      expect(engines).toBe(1)
      expect(calls[0]).toEqual(['a', { sessionId: 'current' }, { sessionId: 'copilot-1', workingDirectory: '/work' }])
      await expect(provider.actions.get_state({ instanceId: 'zzz' })).rejects.toMatchObject({ code: 'unknown_panel', name: 'CanvasError' })
      provider.onClose({ instanceId: 'a' })
      await provider.shutdown()
      expect(calls.slice(-2)).toEqual([['close', 'a'], ['shutdown']])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('extension process', () => {
  const dir = mkdtempSync(join(tmpdir(), 'trace-process-'))
  const children: ChildProcessWithoutNullStreams[] = []
  const requests: ClientRequest[] = []
  afterAll(() => {
    for (const r of requests) r.destroy()
    for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL')
    rmSync(dir, { recursive: true, force: true })
  })
  const session = '7e57e57e-0000-4000-8000-000000000001'

  beforeAll(async () => {
    await build({ configFile: resolve('vite.canvas.config.ts'), mode: 'server', logLevel: 'silent', build: { outDir: join(dir, 'server'), emptyOutDir: true } })
    mkdirSync(join(dir, 'web'))
    writeFileSync(join(dir, 'web', 'index.html'), '<!doctype html><title>TRACE</title>')
    mkdirSync(join(dir, 'root', session), { recursive: true })
    writeFileSync(join(dir, 'root', session, 'events.jsonl'), new LogBuilder().start().user('Rename the button').assistant('Renamed.').toString())
  }, 60_000)

  it('parses in the real worker and exits with its connection, even with a view still connected', async () => {
    // Stands in for extension.mjs: stdin is the connection to Copilot, and nothing stops the engine explicitly.
    const script = `
      const { createTraceProvider } = await import(${JSON.stringify(pathToFileURL(join(EXTENSION, 'provider.mjs')).href)})
      const provider = createTraceProvider({
        toError: (code, message) => Object.assign(new Error(message), { code }),
        serverUrl: new URL(${JSON.stringify(pathToFileURL(join(dir, 'server', 'index.mjs')).href)}),
      })
      const opened = await provider.open({ instanceId: 'child', sessionId: 'copilot', input: {} })
      process.stdout.write(JSON.stringify(opened) + '\\n')
      process.stdin.resume()
    `
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, TRACE_SESSION_ROOT: join(dir, 'root'), TRACE_COORDINATION_DIR: join(dir, 'solo') },
      stdio: ['pipe', 'pipe', 'pipe']
    })
    const exited = new Promise<number | null>((done) => child.on('exit', (code) => done(code)))
    let stderr = ''
    child.stderr.on('data', (c: Buffer) => (stderr += c.toString()))
    const url = await new Promise<string>((done, fail) => {
      let out = ''
      child.stdout.on('data', (c: Buffer) => {
        out += c.toString()
        if (out.includes('\n')) done(JSON.parse(out).url)
      })
      child.on('exit', () => fail(new Error(`child exited early: ${stderr}`)))
    })

    const origin = new URL(url).origin
    const loaded = await new Promise<string>((done, fail) => {
      const req = httpRequest(`${url}api/loadSession`, { method: 'POST', headers: { 'content-type': 'application/json', origin } }, (res) => {
        let body = ''
        res.on('data', (c: Buffer) => (body += c.toString()))
        res.on('end', () => done(body))
      })
      req.on('error', fail)
      req.end(JSON.stringify({ args: [session] }))
    })
    const value = JSON.parse(loaded)
    expect(value, loaded.slice(0, 300)).toMatchObject({ ok: true })
    expect(value.value.session.steps.length).toBeGreaterThan(0)

    const view = httpRequest(`${url}events?client=child-view-1`)
    const viewClosed = new Promise<void>((done) => {
      view.on('response', (res) => {
        res.resume()
        res.on('close', () => done())
      })
      view.on('error', () => done())
    })
    view.end()
    await new Promise((r) => setTimeout(r, 100))

    child.stdin.end()
    const timeout = setTimeout(() => child.kill('SIGKILL'), 10_000)
    const code = await exited
    clearTimeout(timeout)
    expect(code).toBe(0)
    await viewClosed
  }, 60_000)

  // Two independent extension processes, as two Copilot conversations of one user would run them. The test plays
  // their pages over HTTP and SSE.
  it('shares one set of limits between two conversations, and recovers when the coordinating one crashes', async () => {
    const coordination = join(dir, 'coord')
    const env = { TRACE_SESSION_ROOT: join(dir, 'root'), TRACE_COORDINATION_DIR: coordination, TRACE_CANVAS_CACHE_MB: '1' }
    const logs = ['1', '2', '3'].map((n) => {
      const id = `7e57e57e-0000-4000-8000-00000000010${n}`
      mkdirSync(join(dir, 'root', id), { recursive: true })
      writeFileSync(join(dir, 'root', id, 'events.jsonl'), bigLog(Number(n)))
      return id
    })

    const a = startProvider(env)
    const b = startProvider(env)
    // Startup race: both conversations open a panel and load the same log at the same moment.
    const [urlA, urlB] = (await Promise.all([a.call({ op: 'open', instanceId: 'a1' }), b.call({ op: 'open', instanceId: 'b1' })])).map((o) => (o as { url: string }).url)
    const both = await Promise.all([loadIn(urlA, logs[0]), loadIn(urlB, logs[0])])
    expect(both.every((r) => r.ok)).toBe(true)
    let [stateA, stateB] = await Promise.all([a.pool('a1'), b.pool('b1')])
    expect([stateA.role, stateB.role].sort(), `${stateA.note} / ${stateB.note}`).toEqual(['client', 'leader'])
    expect(stateA).toMatchObject({ providers: 2, parses: { started: 1 }, scenes: { max: 2 } })
    const [leader, follower, leaderUrl, followerUrl, leaderPanel, followerPanel] =
      stateA.role === 'leader' ? [a, b, urlA, urlB, 'a1', 'b1'] : [b, a, urlB, urlA, 'b1', 'a1']
    // The socket is named for this build: other builds of TRACE keep their own pools.
    const sockets = readdirSync(coordination).filter((name) => name.endsWith('.sock'))
    expect(sockets).toHaveLength(1)
    expect(sockets[0]).toMatch(/^p-[0-9a-f]{8}\.sock$/)
    const socket = join(coordination, sockets[0])

    // Different logs from each: one parse at a time for both, and the payloads stay within the 1 MiB budget.
    let most = 0
    const sampling = setInterval(() => void follower.pool(followerPanel).then((s) => (most = Math.max(most, s.parses.running)), () => {}), 5)
    const different = await Promise.all([loadIn(urlA, logs[1]), loadIn(urlB, logs[2])])
    clearInterval(sampling)
    expect(different.every((r) => r.ok)).toBe(true)
    expect(Math.min(...different.map((r) => r.bytes), both[0].bytes)).toBeGreaterThan(1024 * 1024 / 3)
    stateB = await leader.pool(leaderPanel)
    expect(most).toBeLessThanOrEqual(1)
    expect(stateB.parses.started).toBe(3)
    expect(stateB.cache.maxBytes).toBe(1024 * 1024)
    expect(stateB.cache.bytes).toBeLessThanOrEqual(stateB.cache.maxBytes)
    expect(stateB.cache.evictions).toBeGreaterThan(0)

    // Live scenes: two for everyone. A third view waits, and is seated when one of the two leaves.
    const leaderUrl2 = (await leader.call({ op: 'open', instanceId: `${leaderPanel}-2` }) as { url: string }).url
    const viewL = watch(leaderUrl, 'view-leader-1')
    const viewF = watch(followerUrl, 'view-follower-1')
    const viewL2 = watch(leaderUrl2, 'view-leader-2')
    await Promise.all([viewL.ready, viewF.ready, viewL2.ready])
    await askScene(leaderUrl, 'view-leader-1')
    expect(await viewL.scene()).toBe('granted')
    await askScene(followerUrl, 'view-follower-1')
    expect(await viewF.scene()).toBe('granted')
    await askScene(leaderUrl2, 'view-leader-2')
    expect(await viewL2.scene()).toBe('queued')
    expect((await follower.pool(followerPanel)).scenes).toEqual({ live: 2, waiting: 1, max: 2 })
    viewF.close()
    expect(await viewL2.scene()).toBe('granted')
    const viewF2 = watch(followerUrl, 'view-follower-2')
    await viewF2.ready
    await askScene(followerUrl, 'view-follower-2')
    expect(await viewF2.scene()).toBe('queued')

    // The coordinating conversation crashes. Its socket stays behind; the survivor takes over, and its waiting view
    // gets one of the two scenes the crashed process held.
    const crashedSocket = statSync(socket).ino
    leader.child.kill('SIGKILL')
    expect(await leader.exited).toBe('SIGKILL')
    expect(await viewF2.scene()).toBe('granted')
    const survivor = await follower.pool(followerPanel)
    expect(survivor).toMatchObject({ role: 'leader', providers: 1, scenes: { live: 1, waiting: 0, max: 2 } })
    expect(await loadIn(followerUrl, logs[0])).toMatchObject({ ok: true })
    expect(statSync(socket).ino).not.toBe(crashedSocket)

    // A conversation started after the crash joins the survivor and gets the log it just parsed from its cache.
    const c = startProvider(env)
    const urlC = (await c.call({ op: 'open', instanceId: 'c1' }) as { url: string }).url
    expect(await loadIn(urlC, logs[0])).toMatchObject({ ok: true })
    expect(await c.pool('c1')).toMatchObject({ role: 'client', providers: 2, parses: { started: 1 }, cache: { hits: 1 } })

    // Both end with their connections: no process stays behind, and the coordinating one removes its socket.
    viewF2.close()
    c.child.stdin.end()
    follower.child.stdin.end()
    expect(await c.exited).toBe(0)
    expect(await follower.exited).toBe(0)
    expect(existsSync(socket)).toBe(false)
  }, 120_000)

  it('installs a self-contained copy that serves panels on its own, keeping its artifacts', async () => {
    const { installCanvas } = (await import(pathToFileURL(resolve('scripts/install-canvas.mjs')).href)) as {
      installCanvas: (options: { built: string; target: string }) => Promise<string>
    }
    const target = join(dir, 'home', 'extensions', 'copilot-trace')
    mkdirSync(join(target, 'artifacts'), { recursive: true })
    writeFileSync(join(target, 'artifacts', 'keep'), 'coordination state')
    mkdirSync(join(target, 'canvas', 'server'), { recursive: true })
    writeFileSync(join(target, 'canvas', 'server', 'stale.mjs'), '')
    await installCanvas({ built: dir, target })
    expect(readdirSync(target).sort()).toEqual(['artifacts', 'canvas', 'extension.json', 'extension.mjs', 'provider.mjs'])
    expect(readFileSync(join(target, 'artifacts', 'keep'), 'utf8')).toBe('coordination state')
    expect(existsSync(join(target, 'canvas', 'server', 'stale.mjs'))).toBe(false)
    expect(readFileSync(join(target, 'extension.json'), 'utf8')).toBe(readFileSync(join(EXTENSION, 'extension.json'), 'utf8'))

    // The installed provider finds the server it carries, without the repository.
    const installed = startProvider({ TRACE_SESSION_ROOT: join(dir, 'root'), TRACE_COORDINATION_DIR: join(dir, 'coord-installed') }, join(target, 'provider.mjs'), null)
    const { url } = (await installed.call({ op: 'open', instanceId: 'installed' })) as { url: string }
    expect(await loadIn(url, session)).toMatchObject({ ok: true })
    installed.child.stdin.end()
    expect(await installed.exited).toBe(0)
  }, 60_000)

  function startProvider(
    env: Record<string, string>,
    providerFile = join(EXTENSION, 'provider.mjs'),
    serverFile: string | null = join(dir, 'server', 'index.mjs')
  ): {
    child: ChildProcessWithoutNullStreams
    exited: Promise<number | string | null>
    call: (command: Record<string, unknown>) => Promise<unknown>
    pool: (instanceId: string) => Promise<PoolState>
  } {
    // Stands in for extension.mjs: stdin is the connection to Copilot; each line asks the provider to do something.
    const script = `
      const { createInterface } = await import('node:readline')
      const { createTraceProvider } = await import(${JSON.stringify(pathToFileURL(providerFile).href)})
      const provider = createTraceProvider({
        toError: (code, message) => Object.assign(new Error(message), { code }),
        serverUrl: ${serverFile ? `new URL(${JSON.stringify(pathToFileURL(serverFile).href)})` : 'undefined'},
      })
      createInterface({ input: process.stdin }).on('line', async (line) => {
        const { id, op, instanceId, name, input } = JSON.parse(line)
        try {
          const ctx = { instanceId, sessionId: 'copilot', input: input ?? {} }
          const value = op === 'open' ? await provider.open(ctx) : op === 'close' ? provider.onClose(ctx) : await provider.actions[name](ctx)
          process.stdout.write(JSON.stringify({ id, ok: true, value: value ?? null }) + '\\n')
        } catch (error) {
          process.stdout.write(JSON.stringify({ id, ok: false, error: { code: error.code, message: error.message } }) + '\\n')
        }
      })
    `
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
    children.push(child)
    const exited = new Promise<number | string | null>((done) => child.on('exit', (code, signal) => done(signal ?? code)))
    const waiting = new Map<number, (reply: { ok: boolean; value?: unknown; error?: unknown }) => void>()
    let out = ''
    let stderr = ''
    child.stderr.on('data', (c: Buffer) => (stderr += c.toString()))
    child.stdout.on('data', (c: Buffer) => {
      out += c.toString()
      for (let at = out.indexOf('\n'); at >= 0; at = out.indexOf('\n')) {
        const reply = JSON.parse(out.slice(0, at))
        out = out.slice(at + 1)
        waiting.get(reply.id)?.(reply)
        waiting.delete(reply.id)
      }
    })
    let next = 1
    const call = (command: Record<string, unknown>): Promise<unknown> =>
      new Promise((done, fail) => {
        const id = next++
        waiting.set(id, (reply) => (reply.ok ? done(reply.value) : fail(new Error(`${JSON.stringify(reply.error)} ${stderr}`))))
        child.stdin.write(JSON.stringify({ id, ...command }) + '\n')
      })
    const pool = async (instanceId: string): Promise<PoolState> => ((await call({ op: 'action', name: 'get_state', instanceId })) as { engine: { pool: PoolState } }).engine.pool
    return { child, exited, call, pool }
  }

  function post(url: string, method: string, args: unknown[], client?: string): Promise<{ status: number; body: string }> {
    const origin = new URL(url).origin
    return new Promise((done, fail) => {
      const headers: Record<string, string> = { 'content-type': 'application/json', origin }
      if (client) headers['x-trace-client'] = client
      const req = httpRequest(`${url}api/${method}`, { method: 'POST', headers }, (res) => {
        let body = ''
        res.on('data', (c: Buffer) => (body += c.toString()))
        res.on('end', () => done({ status: res.statusCode ?? 0, body }))
      })
      req.on('error', fail)
      req.end(JSON.stringify({ args }))
    })
  }

  async function loadIn(url: string, id: string): Promise<{ ok: boolean; bytes: number }> {
    const { body } = await post(url, 'loadSession', [id])
    return { ok: (JSON.parse(body) as { ok: boolean }).ok, bytes: body.length }
  }

  async function askScene(url: string, client: string): Promise<void> {
    const { body } = await post(url, 'sceneSlot', [true], client)
    expect(JSON.parse(body)).toMatchObject({ ok: true })
  }

  /** A page's event stream: resolves `ready` on hello, and hands out its scene answers in order. */
  function watch(url: string, client: string): { ready: Promise<void>; scene: () => Promise<string>; close: () => void } {
    const states: string[] = []
    const wakers: (() => void)[] = []
    let ready!: () => void
    const readyPromise = new Promise<void>((done) => (ready = done))
    const req = httpRequest(`${url}events?client=${client}`)
    requests.push(req)
    req.on('response', (res) => {
      let buffer = ''
      res.on('data', (chunk: Buffer) => {
        buffer += chunk.toString()
        for (let at = buffer.indexOf('\n\n'); at >= 0; at = buffer.indexOf('\n\n')) {
          const block = buffer.slice(0, at)
          buffer = buffer.slice(at + 2)
          const event = /^event: (.*)$/m.exec(block)?.[1]
          const data = /^data: (.*)$/m.exec(block)?.[1]
          if (event === 'hello') ready()
          if (event === 'scene' && data) {
            states.push((JSON.parse(data) as { state: string }).state)
            wakers.splice(0).forEach((wake) => wake())
          }
        }
      })
      res.on('error', () => {})
    })
    req.on('error', () => {})
    req.end()
    let read = 0
    return {
      ready: readyPromise,
      async scene() {
        while (read >= states.length) await new Promise<void>((wake) => wakers.push(wake))
        return states[read++]
      },
      close: () => req.destroy()
    }
  }
})

interface PoolState {
  role: string
  note?: string
  providers: number
  cache: { entries: number; bytes: number; maxBytes: number; hits: number; evictions: number }
  parses: { running: number; queued: number; started: number }
  scenes: { live: number; waiting: number; max: number }
}

/** A log whose parsed payload is a few hundred kilobytes: more than a third of a 1 MiB cache, less than half. */
function bigLog(seed: number): string {
  const log = new LogBuilder().start(`/workspace/project-${seed}`).user(`Task ${seed}`)
  for (let i = 0; i < STEPS_FOR_BIG_LOG; i++) log.tool(`t${seed}-${i}`, 'bash', { command: `echo ${'x'.repeat(40)} ${i}` }, { text: 'y'.repeat(120) })
  return log.assistant('Done.').toString()
}
const STEPS_FOR_BIG_LOG = 600
