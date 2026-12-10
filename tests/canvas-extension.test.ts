// The Copilot extension around the canvas server: its activation manifest, the SDK-free provider, and that a process
// serving a panel ends with its connection to Copilot even while a view is still connected.
import { spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'vite'
import { afterAll, describe, expect, it } from 'vitest'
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
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('parses in the real worker and exits with its connection, even with a view still connected', async () => {
    await build({ configFile: resolve('vite.canvas.config.ts'), mode: 'server', logLevel: 'silent', build: { outDir: join(dir, 'server'), emptyOutDir: true } })
    mkdirSync(join(dir, 'web'))
    writeFileSync(join(dir, 'web', 'index.html'), '<!doctype html><title>TRACE</title>')
    const session = '7e57e57e-0000-4000-8000-000000000001'
    mkdirSync(join(dir, 'root', session), { recursive: true })
    writeFileSync(join(dir, 'root', session, 'events.jsonl'), new LogBuilder().start().user('Rename the button').assistant('Renamed.').toString())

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
      env: { ...process.env, TRACE_SESSION_ROOT: join(dir, 'root') },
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
})
