import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { techForHost, techForImage, techForPackage } from '../src/core/arch/catalog'
import { detectEntries } from '../src/core/arch/entries'
import { langOf } from '../src/core/arch/inventory'
import { collectConstants, detectSignals, maskTemplates, matchHttp, normalizePath } from '../src/core/arch/signals'
import type { ConstTable, FileSignals } from '../src/core/arch/signals'
import type { InputFile } from '../src/core/arch/types'

const lines = (...l: string[]): string => l.join('\n')
const file = (path: string, text: string): InputFile => ({ path, size: text.length, text })
const none: ConstTable = new Map()
const sig = (path: string, text: string, consts: ConstTable = none): FileSignals => detectSignals(path, langOf(path), text, consts)
const routes = (path: string, text: string): string[] => sig(path, text).routes.map((r) => `${r.method} ${r.path}`)
const calls = (path: string, text: string): string[] =>
  sig(path, text).httpCalls.map((c) => `${c.method ?? '?'} ${c.url}${c.absolute ? ` @${c.host}` : ''}`)
const entryKeys = (files: InputFile[]): string[] => detectEntries(files).map((e) => `${e.kind}:${e.label}:${e.path}`)

describe('HTTP routes', () => {
  it('reads Express-style routers and chained route()', () => {
    const text = lines(
      "const app = express()",
      "app.get('/health', (req, res) => res.send('ok'))",
      "router.post('/users/:id', handler)",
      "router.route('/items').get(list).post(create)",
      "api.delete('/items/:id', (req, res) => res.end())",
      "const v = map.get('/not-a-route')"
    )
    expect(routes('src/server.ts', text)).toEqual(
      expect.arrayContaining(['GET /health', 'POST /users/:id', 'GET /items', 'POST /items', 'DELETE /items/:id'])
    )
    expect(routes('src/server.ts', text)).not.toContain('GET /not-a-route')
  })

  it('combines a NestJS controller prefix with its method decorators', () => {
    const text = lines("@Controller('cats')", 'export class CatsController {', "  @Get(':id')", '  one() {}', '  @Post()', '  add() {}', '}')
    expect(routes('src/cats.controller.ts', text)).toEqual(expect.arrayContaining(['GET /cats/:id', 'POST /cats']))
  })

  it('derives Next.js and Nuxt file routes from the path', () => {
    expect(routes('pages/api/users/[id].ts', 'export default function handler() {}')).toEqual(['ANY /api/users/:id'])
    const app = routes('app/api/posts/[...slug]/route.ts', lines('export async function GET() {}', 'export const POST = async () => {}'))
    expect(app).toEqual(expect.arrayContaining(['GET /api/posts/:slug*', 'POST /api/posts/:slug*']))
    expect(routes('server/api/hello.ts', 'export default defineEventHandler(() => 1)')).toEqual(['ANY /api/hello'])
  })

  it('reads Flask, FastAPI and Django', () => {
    const flask = lines("@app.route('/login', methods=['GET', 'POST'])", 'def login(): ...', "@bp.route('/ping')", 'def ping(): ...')
    expect(routes('app.py', flask)).toEqual(expect.arrayContaining(['GET /login', 'POST /login', 'GET /ping']))
    const fast = lines('router = APIRouter(prefix="/v1")', '@router.get("/items/{item_id}")', 'async def one(): ...', '@app.post("/items")', 'def add(): ...')
    expect(routes('api.py', fast)).toEqual(expect.arrayContaining(['GET /v1/items/{item_id}', 'POST /items']))
    const django = lines('urlpatterns = [', "    path('accounts/', views.accounts),", "    path('api/', include('a.urls')),", "    re_path(r'^docs/$', docs),", ']')
    expect(routes('proj/urls.py', django)).toEqual(expect.arrayContaining(['ANY /accounts/', 'ANY /docs/']))
  })

  it('applies Spring and ASP.NET class-level prefixes', () => {
    const spring = lines('@RestController', '@RequestMapping("/api/orders")', 'public class OrderController {', '  @GetMapping("/{id}")', '  Order one() {}', '  @PostMapping', '  void add() {}', '}')
    expect(routes('src/OrderController.java', spring)).toEqual(expect.arrayContaining(['GET /api/orders/{id}']))
    const cs = lines('[ApiController]', '[Route("api/[controller]")]', 'public class WeatherController : ControllerBase', '{', '  [HttpGet("{city}")]', '  public Task<X> Get(string city) => null;', '  [HttpPost]', '  public void Add() {}', '}')
    expect(routes('Controllers/WeatherController.cs', cs)).toEqual(expect.arrayContaining(['GET /api/weather/{city}', 'POST /api/weather']))
    expect(routes('Program.cs', 'app.MapGet("/ping", () => "pong");\napp.MapPost("/jobs", Run);')).toEqual(['GET /ping', 'POST /jobs'])
  })

  it('reads Go servers, including Go 1.22 method patterns', () => {
    const text = lines('http.HandleFunc("/healthz", health)', 'mux.Handle("/static/", fs)', 'mux.HandleFunc("GET /users/{id}", user)', 'r.POST("/login", login)')
    expect(routes('main.go', text)).toEqual(expect.arrayContaining(['ANY /healthz', 'ANY /static/', 'GET /users/{id}', 'POST /login']))
  })

  it('reads Rails and Laravel route files', () => {
    expect(routes('config/routes.rb', lines('Rails.application.routes.draw do', "  get 'status', to: 'x#y'", '  resources :things', 'end'))).toEqual(
      expect.arrayContaining(['GET /status', 'ANY /things'])
    )
    expect(routes('routes/web.php', "Route::get('/welcome', fn () => 1);")).toEqual(['GET /welcome'])
  })

  it('does not report routes from prose, comments or lookalikes', () => {
    expect(routes('src/a.ts', lines("// app.get('/commented', h)", "const x = cache.get('/not/a/route')"))).toEqual([])
  })
})

describe('HTTP calls', () => {
  it('reads fetch, axios and friends, resolving literal and template URLs', () => {
    const text = lines(
      "fetch('/api/users')",
      'fetch(`${API_BASE}/users/${id}`, { method: "POST" })',
      "axios.get('/api/items')",
      "axios.post(`/api/items/${item.id}/tags`, body)",
      "fetch(someVariable)",
      "fetch('data:text/plain;base64,AAA')",
      "fetch('./local.json')"
    )
    const got = calls('src/api.ts', text)
    expect(got).toEqual(expect.arrayContaining(['GET /api/users', 'POST /users/{}', 'GET /api/items', 'POST /api/items/{}/tags']))
    expect(got).toHaveLength(4)
  })

  it('keeps absolute URLs whole minus query and hash, and records the host', () => {
    const got = sig('src/a.ts', "fetch('https://api.github.com/repos/x/y?per_page=5#top')").httpCalls
    expect(got).toHaveLength(1)
    expect(got[0]).toMatchObject({ absolute: true, host: 'api.github.com', url: 'https://api.github.com/repos/x/y', method: 'GET' })
  })

  it('reads Python, C# and Go clients', () => {
    expect(calls('c.py', "requests.post('https://api.stripe.com/v1/charges', data=d)\nr = httpx.get(f'/internal/{x}')")).toEqual(
      expect.arrayContaining(['POST https://api.stripe.com/v1/charges @api.stripe.com', 'GET /internal/{}'])
    )
    expect(calls('C.cs', 'var r = await client.GetAsync("/api/weather");\nawait http.PostAsync("/api/jobs", body);')).toEqual(
      expect.arrayContaining(['GET /api/weather', 'POST /api/jobs'])
    )
    expect(calls('c.go', 'resp, err := http.Get("https://example.com/feed")')).toEqual(['GET https://example.com/feed @example.com'])
  })
})

describe('code inside strings', () => {
  it('ignores signals that sit inside a quoted string on their own line', () => {
    const text = lines(
      `  "  const res = await fetch('https://api.sendgrid.com/v3/mail/send', {",`,
      `const sample = 'app.get("/users", handler)'`,
      "const t = `axios.post('/x')`",
      `const chan = "ipcRenderer.invoke('a:b')"`,
      `const env = 'process.env.SECRET_KEY'`,
      `const src = "import React from 'react'"`,
      "const ok = fetch('/api/real')"
    )
    const got = sig('src/a.ts', text)
    expect(got.httpCalls.map((c) => `${c.url}@${c.line}`)).toEqual(['/api/real@7'])
    expect(got.routes).toEqual([])
    expect(got.ipcCalls).toEqual([])
    expect(got.env).toEqual([])
    expect(got.runtime.browser).toBe(0)
  })

  it('applies the same guard to Python, Go, C# and Java, and treats # as a comment in Python', () => {
    expect(calls('a.py', lines('doc = """requests.get(\'/in-doc\')"""', "x = \"@app.route('/in-str')\"", "# requests.get('/commented')", "requests.get('/real')"))).toEqual(['GET /real'])
    expect(routes('a.py', lines("x = \"@app.route('/in-str')\"", "@app.route('/real')"))).toEqual(['GET /real'])
    expect(calls('a.go', lines('s := "http.Get(\\"https://example.com/x\\")"', 'http.Get("https://example.com/real")'))).toEqual(['GET https://example.com/real @example.com'])
    expect(calls('A.cs', lines('var s = "client.GetAsync(\\"/in-str\\")";', 'await client.GetAsync("/real");'))).toEqual(['GET /real'])
    expect(routes('A.java', lines('String s = "@GetMapping(\\"/in-str\\")";', '@GetMapping("/real")'))).toEqual(['GET /real'])
  })

  it('does not mistake Rust lifetimes for quotes', () => {
    const text = lines("fn f<'a>(x: &'a str) {}", '#[tauri::command]', 'fn greet() {}')
    expect(sig('src/lib.rs', text).ipcHandlers.map((h) => h.channel)).toEqual(['tauri:greet'])
  })

  it('blanks multi-line template literals and keeps the line numbers of what follows', () => {
    const text = lines(
      'export const demo = {',
      '  before: `',
      "    const res = await fetch('/session')",
      "    routes.post('/login', login)",
      "    ipcMain.handle('x:y', h)",
      '  `,',
      '}',
      "fetch('/api/real')"
    )
    const got = sig('src/demo.ts', text)
    expect(got.httpCalls.map((c) => `${c.url}@${c.line}`)).toEqual(['/api/real@8'])
    expect(got.routes).toEqual([])
    expect(got.ipcHandlers).toEqual([])
  })

  it('keeps templates that are call arguments, single-line templates and the code inside ${ }', () => {
    const text = lines(
      'const fixture = {',
      '  after: `',
      "    fetch('/in-fixture')",
      '  `',
      '}',
      'await fetch(`/api/${id}/items`)',
      'await axios.get(`/api/plain`)',
      'ipcRenderer.invoke(`trace:one`)',
      'const body = `<p>${await fetch("/api/inside-hole")}</p>',
      '  more text`'
    )
    const got = sig('src/a.ts', text)
    expect(got.httpCalls.map((c) => c.url)).toEqual(['/api/{}/items', '/api/plain', '/api/inside-hole'])
    expect(got.ipcCalls.map((c) => c.channel)).toEqual(['trace:one'])
  })

  it('maskTemplates keeps length and line breaks, blanks only qualifying templates and leaves unterminated ones alone', () => {
    const masked = (s: string): string => {
      const out = maskTemplates(s)
      expect(out).toHaveLength(s.length)
      expect(out.split('\n')).toHaveLength(s.split('\n').length)
      return out
    }
    expect(masked('a = `x\ny`;')).toBe('a =   ' + '\n' + '  ;')
    expect(masked('f(`x\ny`)')).toBe('f(`x\ny`)')
    expect(masked('f(a, `x\ny`)')).toBe('f(a, `x\ny`)')
    expect(masked('[a, `x\ny`]')).toBe('[a,   \n  ]')
    expect(masked('a = `x ${ f(`q`) } y\nz`')).toBe('a =       f(`q`)    \n  ')
    expect(masked("a = `x\ny\nfetch('/z')")).toBe("a = `x\ny\nfetch('/z')")
    expect(masked("a = /`/.test(s)\nb = `x\ny`")).toBe('a = /`/.test(s)\nb =   \n  ')
    expect(masked('plain code')).toBe('plain code')
  })
})

describe('normalizePath and matchHttp', () => {
  it('turns every parameter style into {} and catch-alls into {*}', () => {
    for (const p of ['/users/:id', '/users/{id}', '/users/<id>', '/users/<int:id>', '/users/[id]', '/users/${id}', '/users/{}']) {
      expect(normalizePath(p)).toBe('/users/{}')
    }
    expect(normalizePath('/users/*/orders')).toBe('/users/{}/orders')
    expect(normalizePath('/docs/[...slug]')).toBe('/docs/{*}')
    expect(normalizePath('/files/:path*')).toBe('/files/{*}')
    expect(normalizePath('https://Host.com//API/Users/?q=1#x')).toBe('/api/users')
    expect(normalizePath('')).toBe('/')
  })

  it('matches exactly across styles, honouring methods', () => {
    const routes = [
      { id: 'r1', method: 'GET', path: '/api/users/:id' },
      { id: 'r2', method: 'POST', path: '/api/users' },
      { id: 'r3', method: 'ANY', path: '/api/health' }
    ]
    const got = matchHttp(routes, [
      { id: 'c1', method: 'GET', path: '/api/users/{}' },
      { id: 'c2', method: 'GET', path: '/api/users' },
      { id: 'c3', method: null, path: '/api/health' },
      { id: 'c4', method: 'DELETE', path: '/api/users/{}' }
    ])
    expect(got).toEqual(expect.arrayContaining([{ route: 'r1', call: 'c1', exact: true }, { route: 'r3', call: 'c3', exact: true }]))
    expect(got.find((m) => m.call === 'c2')).toBeUndefined() // GET against a POST-only route
    expect(got.find((m) => m.call === 'c4')).toBeUndefined()
  })

  it('falls back to a base-path suffix match, but never for bare or parameter-only routes', () => {
    const got = matchHttp(
      [
        { id: 'users', method: 'GET', path: '/users' },
        { id: 'root', method: 'GET', path: '/' },
        { id: 'any', method: 'GET', path: '/:id' }
      ],
      [{ id: 'call', method: 'GET', path: '/api/users' }]
    )
    expect(got).toEqual([{ route: 'users', call: 'call', exact: false }])
  })

  it('prefers exact matches over suffix matches', () => {
    const got = matchHttp(
      [
        { id: 'exact', method: 'GET', path: '/api/users' },
        { id: 'suffix', method: 'GET', path: '/users' }
      ],
      [{ id: 'call', method: 'GET', path: '/api/users' }]
    )
    expect(got).toEqual([{ route: 'exact', call: 'call', exact: true }])
  })
})

// The shapes below mirror src/core/api.ts, src/preload/index.ts and src/main/ipc.ts.
const API_TS = lines(
  'export const CHANNELS = {',
  "  listSessions: 'trace:sessions:list',",
  "  loadSession: 'trace:sessions:load',",
  "  loadProgress: 'trace:sessions:progress'",
  '} as const',
  'declare global {',
  '  interface Window {',
  '    trace?: TraceApi',
  '  }',
  '}'
)
const PRELOAD_TS = lines(
  "import { contextBridge, ipcRenderer } from 'electron'",
  "import { CHANNELS } from '../core/api'",
  'const call = <T>(channel: string, ...args: unknown[]): Promise<T> => ipcRenderer.invoke(channel, ...args)',
  'const api = {',
  '  listSessions: () => call(CHANNELS.listSessions),',
  '  onProgress: (cb) => ipcRenderer.on(CHANNELS.loadProgress, (_e, p) => cb(p))',
  '}',
  "contextBridge.exposeInMainWorld('trace', api)"
)
const IPC_TS = lines(
  "import { ipcMain } from 'electron'",
  "import { CHANNELS } from '../core/api'",
  'const handle = (channel: string, run: Function) => {',
  '  ipcMain.handle(channel, (_e, ...a) => run(...a))',
  '}',
  'handle(CHANNELS.listSessions, () => [])',
  'ipcMain.handle(CHANNELS.loadSession, async (event, id) => {',
  '  event.sender.send(CHANNELS.loadProgress, 1)',
  '})'
)

describe('constants and IPC', () => {
  const consts = collectConstants([
    file('src/core/api.ts', API_TS),
    file('src/other.ts', "export const BASE = 'a:b'\nenum Channel { Ping = 'app:ping' }\nconst notAChannel = 'hello world'\n"),
    file('README.md', "const CHANNELS = { x: 'nope:nope' }")
  ])

  it('collects dotted object members, enum members and bare channel-like constants', () => {
    expect(consts.get('CHANNELS.listSessions')).toBe('trace:sessions:list')
    expect(consts.get('Channel.Ping')).toBe('app:ping')
    expect(consts.get('BASE')).toBe('a:b')
    expect(consts.has('notAChannel')).toBe(false)
    expect(consts.get('CHANNELS.x')).toBeUndefined()
  })

  it('resolves wrapper-form senders in the preload file', () => {
    const s = sig('src/preload/index.ts', PRELOAD_TS, consts)
    expect(s.ipcCalls.map((c) => c.channel)).toEqual(['trace:sessions:list'])
    expect(s.ipcHandlers.map((c) => c.channel)).toEqual(['trace:sessions:progress'])
    expect(s.exposes.map((e) => e.name)).toEqual(['trace'])
  })

  it('resolves wrapper and direct handlers in the main process without double counting', () => {
    const s = sig('src/main/ipc.ts', IPC_TS, consts)
    expect(s.ipcHandlers.map((h) => h.channel).sort()).toEqual(['trace:sessions:list', 'trace:sessions:load'])
    expect(s.ipcCalls.map((h) => h.channel)).toEqual(['trace:sessions:progress'])
  })

  it('reads literal channels and keeps unresolved dotted expressions with a $ prefix', () => {
    const s = sig('src/x.ts', lines("ipcRenderer.invoke('app:quit')", 'ipcRenderer.send(Missing.thing, 1)', "ipcMain.on('app:log', () => {})"))
    expect(s.ipcCalls.map((c) => c.channel)).toEqual(['app:quit', '$Missing.thing'])
    expect(s.ipcHandlers.map((c) => c.channel)).toEqual(['app:log'])
  })

  it('reads Tauri commands on both sides', () => {
    expect(sig('src/ui.ts', "import { invoke } from '@tauri-apps/api/core'\ninvoke('greet', { name })").ipcCalls.map((c) => c.channel)).toEqual(['tauri:greet'])
    expect(sig('src-tauri/src/main.rs', '#[tauri::command]\nfn greet(name: &str) -> String {').ipcHandlers.map((c) => c.channel)).toEqual(['tauri:greet'])
  })
})

describe('exposes, globals, sockets, env, runtime, ui', () => {
  it('connects contextBridge.exposeInMainWorld to window.<name> uses, skipping DOM globals and type declarations', () => {
    expect(sig('src/preload.ts', "contextBridge.exposeInMainWorld('trace', api)").exposes.map((e) => e.name)).toEqual(['trace'])
    const uses = sig(
      'src/bridge.ts',
      lines('const t = window.trace ?? null', 'window.addEventListener("x", f)', 'const h = (window as any).hostApi', 'const loc = window.location', 'const k = `window.${name}`', 'declare global { interface Window { trace?: T } }')
    ).globalUses.map((u) => u.name)
    expect(uses).toEqual(['trace', 'hostApi'])
  })

  it('finds socket servers and clients', () => {
    expect(sig('s.ts', "const wss = new WebSocketServer({ port: 8080 })\nio.on('connection', (s) => {})").socketServers.length).toBeGreaterThanOrEqual(1)
    expect(sig('c.ts', "const ws = new WebSocket('wss://example.com/live')").socketClients).toHaveLength(1)
    expect(sig('H.cs', 'app.MapHub<ChatHub>("/chat");').socketServers).toHaveLength(1)
  })

  it('collects distinct env variable names across languages', () => {
    const js = sig('a.ts', lines('const a = process.env.API_URL', "const b = process.env['DB_HOST']", 'const c = import.meta.env.VITE_KEY', 'x(process.env.API_URL)'))
    expect(js.env).toEqual(['API_URL', 'DB_HOST', 'VITE_KEY'])
    expect(sig('a.py', "os.environ['SECRET_KEY']\nos.getenv('REGION')\nos.environ.get('MODE')").env.sort()).toEqual(['MODE', 'REGION', 'SECRET_KEY'])
    expect(sig('a.go', 'os.Getenv("PORT")').env).toEqual(['PORT'])
    expect(sig('A.cs', 'Environment.GetEnvironmentVariable("CONN")').env).toEqual(['CONN'])
    expect(sig('a.rs', 'std::env::var("HOME_DIR")').env).toEqual(['HOME_DIR'])
  })

  it('counts browser evidence for a React file and node evidence for a server file', () => {
    const react = sig('src/App.tsx', lines("import React from 'react'", 'export function App() {', '  return <div className="a">{localStorage.getItem("x")}</div>', '}'))
    expect(react.runtime.browser).toBeGreaterThan(0)
    expect(react.runtime.node).toBe(0)
    expect(react.ui).toBe(true)
    const server = sig('src/server.ts', lines("import fs from 'node:fs'", "import { join } from 'path'", 'const root = process.cwd()', 'console.log(__dirname)'))
    expect(server.runtime.node).toBeGreaterThan(0)
    expect(server.runtime.browser).toBe(0)
    expect(server.ui).toBe(false)
  })

  it('ignores type-only imports when counting runtime evidence', () => {
    const s = sig('src/types.ts', "import type { Stats } from 'node:fs'\nexport type X = Stats")
    expect(s.runtime).toEqual({ browser: 0, node: 0 })
  })
})

describe('detectEntries', () => {
  const pkg = JSON.stringify(
    { name: 'x', main: './src/main.js', bin: { tool: './bin/tool.js' }, scripts: { dev: 'tsx src/cli.ts', start: 'node server.js', postinstall: 'echo hi' } },
    null,
    2
  )
  const base = [
    file('package.json', pkg),
    file('src/main.js', 'console.log(1)'),
    file('bin/tool.js', '#!/usr/bin/env node'),
    file('src/cli.ts', 'process.argv'),
    file('server.js', "require('http').createServer().listen(3000)")
  ]

  it('reads package.json main, bin and scripts, and follows scripts to the files they run', () => {
    const got = entryKeys(base)
    expect(got).toEqual(
      expect.arrayContaining(['app:main:src/main.js', 'cli:tool:bin/tool.js', 'script:npm run dev:package.json', 'script:npm run start:package.json'])
    )
    expect(got.some((e) => e.endsWith(':src/cli.ts'))).toBe(true)
    expect(got.some((e) => e.startsWith('server:') && e.endsWith(':server.js'))).toBe(true)
    expect(got.some((e) => e.includes('postinstall'))).toBe(false)
    const dev = detectEntries(base).find((e) => e.label === 'npm run dev')
    expect(dev?.line).toBeGreaterThan(1)
    expect(dev?.provenance).toBe('derived')
  })

  it('upgrades the package main file when a script shows it is a server', () => {
    const got = detectEntries([
      file('package.json', '{"main":"server.js","scripts":{"start":"node server.js"}}'),
      file('server.js', "require('http').createServer().listen(3000)")
    ])
    expect(got.filter((e) => e.path === 'server.js')).toMatchObject([{ kind: 'server', label: 'main' }])
  })

  it('emits nothing for a main that points at build output that is not in the source tree', () => {
    const got = detectEntries([file('package.json', '{"main":"./out/main/index.js"}')])
    expect(got).toEqual([])
  })

  it('reads electron-vite config inputs and the renderer index.html', () => {
    const config = lines(
      "import { resolve } from 'node:path'",
      'export default defineConfig({',
      '  main: { build: { rollupOptions: { input: { index: resolve(\'src/main/index.ts\') } } } },',
      '  preload: { build: { rollupOptions: { input: { index: resolve(\'src/preload/index.ts\') } } } },',
      "  renderer: { root: 'src/renderer', build: { rollupOptions: { input: resolve('src/renderer/index.html') } } }",
      '})'
    )
    const got = detectEntries([
      file('electron.vite.config.ts', config),
      file('src/main/index.ts', "import { app, BrowserWindow } from 'electron'"),
      file('src/preload/index.ts', ''),
      file('src/renderer/index.html', '<html><body><script type="module" src="/src/main.tsx"></script></body></html>'),
      file('src/renderer/src/main.tsx', 'import React from "react"')
    ])
    const by = (path: string) => got.find((e) => e.path === path)
    expect(by('src/main/index.ts')?.kind).toBe('app')
    expect(by('src/preload/index.ts')).toMatchObject({ kind: 'app', label: 'preload' })
    expect(by('src/renderer/index.html')?.kind).toBe('html')
    expect(by('src/renderer/src/main.tsx')).toMatchObject({ kind: 'app', label: 'renderer entry' })
  })

  it('finds Python, Go and C# entry points, and tells servers from CLIs', () => {
    const got = entryKeys([
      file('tool/cli.py', 'def main(): ...\nif __name__ == "__main__":\n    main()'),
      file('web/run.py', 'import uvicorn\nif __name__ == "__main__":\n    uvicorn.run(app)'),
      file('manage.py', 'import django'),
      file('cmd/tool/main.go', 'package main\nfunc main() {}'),
      file('cmd/api/main.go', 'package main\nfunc main() { http.ListenAndServe(":8080", nil) }'),
      file('Api/Program.cs', 'var builder = WebApplication.CreateBuilder(args);'),
      file('Cli/Program.cs', 'static void Main(string[] args) {}'),
      file('Func/Hello.cs', '[Function("Hello")]\npublic void Run() {}'),
      file('Procfile', 'web: gunicorn app:app\nworker: python worker.py'),
      file('app.py', 'x = 1'),
      file('worker.py', 'x = 1')
    ])
    expect(got).toEqual(
      expect.arrayContaining([
        'cli:cli.py:tool/cli.py',
        'server:run.py:web/run.py',
        'cli:manage.py:manage.py',
        'cli:tool:cmd/tool/main.go',
        'server:api:cmd/api/main.go',
        'server:Program.cs:Api/Program.cs',
        'cli:Program.cs:Cli/Program.cs'
      ])
    )
    expect(got.some((e) => e.startsWith('function:') && e.endsWith(':Func/Hello.cs'))).toBe(true)
    expect(got.some((e) => e.startsWith('server:') && e.endsWith(':Procfile'))).toBe(true)
  })

  it('marks name-only matches as heuristic and ignores tests', () => {
    const got = detectEntries([file('service/package.json', '{}'), file('service/server.js', 'x'), file('tests/main.go', 'package main\nfunc main() {}')])
    expect(got).toHaveLength(1)
    expect(got[0]).toMatchObject({ path: 'service/server.js', kind: 'app', provenance: 'heuristic' })
  })

  it('finds the Electron main process and preload, but not string or comment mentions', () => {
    const got = detectEntries([
      file(
        'src/main/index.ts',
        lines(
          "import { app, BrowserWindow } from 'electron'",
          'function open() {',
          "  const win = new BrowserWindow({ webPreferences: { preload: join(__dirname, '../preload/index.cjs') } })",
          '}',
          'app.whenReady().then(open)'
        )
      ),
      file('src/preload/index.ts', "contextBridge.exposeInMainWorld('trace', api)"),
      file('src/other/preload.ts', "contextBridge.exposeInMainWorld('x', api)"),
      file('src/docs/notes.ts', lines("// app.whenReady()", "const s = 'new BrowserWindow({})'", 'const t = "contextBridge.exposeInMainWorld(1)"')),
      file('src/demo/sample.ts', ['const sample = `', '  app.whenReady().then(go)', '  const w = new BrowserWindow({})', '`'].join('\n'))
    ])
    const key = (path: string) => got.filter((e) => e.path === path).map((e) => `${e.kind}:${e.label}`)
    expect(key('src/main/index.ts')).toEqual(['app:Electron main'])
    expect(key('src/preload/index.ts')).toEqual(['app:Electron preload'])
    expect(key('src/other/preload.ts')).toEqual(['app:Electron preload'])
    expect(key('src/docs/notes.ts')).toEqual([])
    expect(key('src/demo/sample.ts')).toEqual([])
    const main = got.find((e) => e.path === 'src/main/index.ts')
    expect(main).toMatchObject({ provenance: 'derived', line: 3 })
    expect(main?.why).toMatch(/BrowserWindow|whenReady/)
  })

  it('relabels config-derived main and preload entries', () => {
    const config = lines(
      'export default defineConfig({',
      "  main: { build: { rollupOptions: { input: { index: resolve('src/main/index.ts') } } } },",
      "  preload: { build: { rollupOptions: { input: { index: resolve('src/preload/index.ts') } } } }",
      '})'
    )
    const got = detectEntries([
      file('electron.vite.config.ts', config),
      file('src/main/index.ts', 'app.whenReady().then(() => {})'),
      file('src/preload/index.ts', "contextBridge.exposeInMainWorld('trace', {})")
    ])
    expect(got.filter((e) => e.path.startsWith('src/')).map((e) => `${e.label}:${e.path}`).sort()).toEqual([
      'Electron main:src/main/index.ts',
      'Electron preload:src/preload/index.ts'
    ])
  })

  it('caps the result', () => {
    const many = Array.from({ length: 400 }, (_, i) => file(`cmd/c${i}/main.go`, 'package main\nfunc main() {}'))
    expect(detectEntries(many).length).toBeLessThanOrEqual(200)
  })
})

describe('technology catalog', () => {
  it('merges packages, images and hosts of one technology under one key', () => {
    const pg = techForPackage('pg')
    expect(pg).toMatchObject({ key: 'postgres', category: 'database' })
    for (const other of [techForPackage('psycopg2'), techForPackage('Npgsql'), techForPackage('github.com/jackc/pgx/v5'), techForImage('postgres:16')]) {
      expect(other?.key).toBe('postgres')
    }
    expect(techForImage('timescale/timescaledb:latest-pg16')?.key).toBe('postgres')
    expect(techForImage('bitnami/redis')?.key).toBe('redis')
    expect(techForPackage('StackExchange.Redis')?.key).toBe('redis')
    expect(techForImage('mcr.microsoft.com/mssql/server:2022')?.key).toBe('sqlserver')
    expect(techForPackage('Microsoft.Data.SqlClient')?.key).toBe('sqlserver')
    expect(techForImage('ghcr.io/acme/unknown-thing:1')).toBeNull()
  })

  it('keeps scoped names intact and prefix-matches namespaces', () => {
    expect(techForPackage('@azure/cosmos')?.key).toBe('cosmosdb')
    expect(techForPackage('Microsoft.Azure.Cosmos.Table')?.key).toBe('cosmosdb')
    expect(techForPackage('@aws-sdk/client-s3')?.key).toBe('s3')
    expect(techForPackage('boto3')).toMatchObject({ key: 'aws', category: 'api' })
    expect(techForPackage('@azure/ai-text-analytics')?.key).toBe('azure-ai')
    expect(techForPackage('@octokit/rest')?.key).toBe('github-api')
    expect(techForPackage('left-pad')).toBeNull()
    expect(techForPackage('')).toBeNull()
  })

  it('maps ORMs to a generic SQL tech unless the database is unambiguous', () => {
    expect(techForPackage('typeorm')).toMatchObject({ key: 'sql', category: 'database' })
    expect(techForPackage('Microsoft.EntityFrameworkCore.SqlServer')?.key).toBe('sqlserver')
  })

  it('classifies well-known API hosts and skips local ones', () => {
    expect(techForHost('api.openai.com')?.category).toBe('ai')
    expect(techForHost('my-res.openai.azure.com')?.key).toBe('openai')
    expect(techForHost('api.github.com')?.key).toBe('github-api')
    expect(techForHost('graph.microsoft.com')?.key).toBe('microsoft-graph')
    expect(techForHost('acct.blob.core.windows.net')?.key).toBe('azure-blob')
    for (const h of ['localhost', '127.0.0.1', '10.1.2.3', '192.168.0.4', 'example.com']) expect(techForHost(h)).toBeNull()
  })
})

describe('robustness', () => {
  const fragments = [
    'fetch(',
    'app.get(',
    "router.post('/${",
    '@Get(',
    '[HttpGet(',
    '@app.route(',
    'ipcMain.handle(',
    'window.',
    "import { a } from '",
    "Route::get('",
    'http.HandleFunc("',
    'resources :'
  ]
  const repeated = (unit: string, size: number): string => unit.repeat(Math.ceil(size / unit.length)).slice(0, size)
  const inputs: Array<[string, string]> = [
    ...fragments.map((f): [string, string] => [`400 KB of ${f}`, repeated(f + '\n', 400_000)]),
    ...fragments.map((f): [string, string] => [`one 100k line of ${f}`, repeated(f, 100_000)]),
    ['100k opening parens', '('.repeat(100_000)],
    ['100k quotes', "fetch('" + "'".repeat(100_000)],
    ['100k template holes', 'fetch(`' + '${'.repeat(50_000) + '`'],
    ['dotted chains', repeated('a.', 100_000) + "get('/x', h)"],
    ['long whitespace runs', 'fetch(' + ' '.repeat(100_000) + "'/x'"],
    ['long identifiers', 'x'.repeat(100_000) + ".get('/x', (a) => a)"],
    ['decorator padding', '@RequestMapping(' + ' '.repeat(50_000) + '"/x") @GetMapping(' + '"'.repeat(50_000)],
    ['50k unterminated backticks', repeated('`\n', 100_000)],
    ['nested template holes', repeated('`${`${', 100_000)],
    ['template with a newline then 50k holes', '`\n' + '${'.repeat(50_000) + '`'],
    ['100k backticks on one line', '`'.repeat(100_000)],
    ['repeated regex starts', repeated('(/', 100_000)],
    ['repeated regex starts after =', repeated('a = /', 100_000)],
    ['400 KB of empty block comments', repeated('/**/', 400_000)],
    ['unterminated block comments', repeated('/*\n', 200_000)],
    ['alternating quote kinds', repeated('\'"`', 100_000)],
    ['lines of long quote runs', repeated(repeated("'", 2_000) + 'fetch(\'/x\')\n', 400_000)]
  ]

  it.each(inputs)('stays fast on %s', (_name, text) => {
    for (const path of ['a.ts', 'a.py', 'a.go', 'A.cs', 'A.java', 'a.rb', 'a.php', 'a.rs']) {
      const started = performance.now()
      sig(path, text, new Map([['CHANNELS.x', 'a:b']]))
      expect(performance.now() - started, path).toBeLessThan(500)
    }
    const started = performance.now()
    detectEntries([file('package.json', text), file('vite.config.ts', text), file('a.py', text), file('Program.cs', text), file('index.html', text)])
    expect(performance.now() - started).toBeLessThan(500)
  })
})

// The repository itself is the primary integration case; skipped when the files are not on disk.
describe('this repository', () => {
  const read = (rel: string): string => readFileSync(join(process.cwd(), rel), 'utf8')
  const present = ['src/core/api.ts', 'src/preload/index.ts', 'src/main/ipc.ts', 'src/renderer/src/bridge.ts', 'electron.vite.config.ts', 'package.json'].every((p) =>
    existsSync(join(process.cwd(), p))
  )

  it.skipIf(!present)('links the preload bridge to the main-process handlers', () => {
    const consts = collectConstants([file('src/core/api.ts', read('src/core/api.ts'))])
    const preload = detectSignals('src/preload/index.ts', 'ts', read('src/preload/index.ts'), consts)
    const main = detectSignals('src/main/ipc.ts', 'ts', read('src/main/ipc.ts'), consts)
    const bridge = detectSignals('src/renderer/src/bridge.ts', 'ts', read('src/renderer/src/bridge.ts'), consts)
    expect(preload.ipcCalls.map((c) => c.channel)).toContain('trace:sessions:list')
    expect(main.ipcHandlers.map((c) => c.channel)).toContain('trace:sessions:list')
    expect(preload.exposes.map((e) => e.name)).toContain('trace')
    expect(bridge.globalUses.map((u) => u.name)).toContain('trace')

    const files = ['package.json', 'electron.vite.config.ts', 'src/main/index.ts', 'src/preload/index.ts', 'src/renderer/index.html', 'src/renderer/src/main.tsx']
      .filter((p) => existsSync(join(process.cwd(), p)))
      .map((p) => file(p, read(p)))
    const paths = detectEntries(files).map((e) => e.path)
    expect(paths).toEqual(expect.arrayContaining(['src/main/index.ts', 'src/preload/index.ts']))
    const labels = new Map(detectEntries(files).map((e) => [e.path, e.label]))
    expect(labels.get('src/main/index.ts')).toBe('Electron main')
    expect(labels.get('src/preload/index.ts')).toBe('Electron preload')
  })

  // Source files whose text contains code-like samples inside strings and template literals.
  it.skipIf(!['src/demo/demoCodebase.ts', 'src/demo/buildDemo.ts'].every((p) => existsSync(join(process.cwd(), p))))(
    'reports no routes or HTTP calls for the demo sample sources',
    () => {
      for (const rel of ['src/demo/demoCodebase.ts', 'src/demo/buildDemo.ts']) {
        const got = detectSignals(rel, 'ts', read(rel), none)
        expect(got.routes, rel).toEqual([])
        expect(got.httpCalls, rel).toEqual([])
      }
    }
  )
})
