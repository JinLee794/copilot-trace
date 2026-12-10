import { describe, expect, it } from 'vitest'
import { analyzeCodebase } from '../src/core/arch/analyze'
import type { CodebaseMap, Finding, FindingKind } from '../src/core/arch/types'
import { fake } from './helpers'

function analyze(files: Record<string, string>): CodebaseMap {
  return analyzeCodebase({
    repoName: 'sample',
    ref: 'WORKTREE',
    files: Object.entries(files).map(([path, text]) => ({ path, size: text.length, text }))
  })
}

const kinds = (map: CodebaseMap, kind: FindingKind): Finding[] => map.findings.filter((f) => f.kind === kind)
const node = (map: CodebaseMap, name: string) => map.nodes.findIndex((n) => n.name === name)
const names = (map: CodebaseMap, indices: number[]): string[] => indices.map((i) => map.nodes[i]?.name ?? '?')
const body = (lines: number, prefix = 'export const v'): string => Array.from({ length: lines }, (_, i) => `${prefix}${i} = ${i}`).join('\n') + '\n'

/** A small web shop: a page, a client, an API, a database and the container around it. */
const SHOP: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'shop', scripts: { start: 'node dist/server.js', build: 'tsc' }, dependencies: { pg: '^8.0.0', react: '^18.0.0' } }),
  'src/ui/App.tsx': "import { listItems } from './client'\nexport const App = () => listItems()\n",
  'src/ui/client.ts': "export const listItems = () => fetch('/api/items')\n",
  'src/api/server.ts':
    "import { allItems } from '../db/items'\nconst app = { get: (_p: string, _h: unknown) => 0, listen: (_n: number) => 0 }\napp.get('/api/items', () => allItems())\napp.listen(3000)\n",
  'src/db/items.ts': "import { Pool } from 'pg'\nconst pool = new Pool()\nexport const allItems = () => pool.query('select 1')\n",
  Dockerfile: 'FROM node:20\nWORKDIR /app\nCOPY src ./src\nCMD ["node", "dist/server.js"]\n'
}

describe('analyzeCodebase on a small web shop', () => {
  const map = analyze(SHOP)

  it('puts the page in front, the API behind it and the data store at the back', () => {
    const tier = (name: string) => map.nodes[node(map, name)]?.tier
    expect(tier('ui')).toBe('interface')
    expect(tier('api')).toBe('bridge')
    expect(map.tiers.indexOf('interface')).toBeLessThan(map.tiers.indexOf('bridge'))
    expect(map.tiers.indexOf('bridge')).toBeLessThan(map.tiers.indexOf('data'))
  })

  it('matches the page request to the route that serves it and draws it as an http edge from ui to api', () => {
    const seam = map.interfaces.find((i) => i.kind === 'http' && i.name.includes('/api/items'))
    expect(seam?.status).toBe('matched')
    const edge = map.edges.find((e) => e.kind === 'http')
    expect(edge && names(map, [edge.from, edge.to])).toEqual(['ui', 'api'])
  })

  it('names the database the code reaches and the packages it uses', () => {
    const external = map.nodes.find((n) => n.kind === 'external')
    expect(external?.tier).toBe('data')
    expect(map.nodes[node(map, 'db')]?.packages.map((p) => p.name)).toContain('pg')
  })

  it('folds the Dockerfile in as infrastructure that builds the code it copies', () => {
    const docker = map.nodes.findIndex((n) => n.kind === 'infra' && n.name === 'Dockerfile')
    expect(docker).toBeGreaterThanOrEqual(0)
    expect(map.nodes[docker]?.tier).toBe('infra')
    const built = map.edges.filter((e) => e.kind === 'builds' && e.from === docker).map((e) => map.nodes[e.to]?.name)
    expect(built.length).toBeGreaterThan(0)
  })

  it('lists the entry points with where they were read', () => {
    const labels = map.entries.map((e) => e.label)
    expect(labels).toContain('npm run start')
    for (const e of map.entries) {
      expect(e.provenance).not.toBe('recorded')
      expect(e.why).not.toBe('')
    }
  })

  it('labels every claim Derived or Heuristic and never Recorded', () => {
    const all = [...map.findings, ...map.entries, ...map.edges]
    expect(all.length).toBeGreaterThan(0)
    for (const item of all) expect(['derived', 'heuristic']).toContain(item.provenance)
  })

  it('is deterministic apart from the clock', () => {
    const again = analyze(SHOP)
    expect({ ...again, generatedAt: '', stats: { ...again.stats, elapsedMs: 0 } }).toEqual({ ...map, generatedAt: '', stats: { ...map.stats, elapsedMs: 0 } })
  })
})

describe('findings', () => {
  it('reports parts that import each other, with the import lines as evidence', () => {
    const map = analyze({
      'src/auth/login.ts': "import { find } from '../users/store'\nexport const login = () => find()\n",
      'src/users/store.ts': "import { login } from '../auth/login'\nexport const find = () => login\n",
      'src/other/a.ts': 'export const a = 1\n'
    })
    const [cycle] = kinds(map, 'cycle')
    expect(cycle).toBeDefined()
    expect(names(map, cycle?.nodes ?? []).sort()).toEqual(['auth', 'users'])
    expect(cycle?.evidence.length).toBeGreaterThan(0)
    expect(cycle?.evidence.every((e) => e.path.startsWith('src/') && e.line > 0)).toBe(true)
  })

  it('reports an import whose target is not in the repository', () => {
    const map = analyze({
      'src/ui/Page.tsx': "import { Chart } from './Chart'\nexport const Page = () => Chart\n",
      'src/ui/other.ts': 'export const other = 1\n'
    })
    const [hit] = kinds(map, 'unresolved')
    expect(hit?.evidence[0]?.path).toBe('src/ui/Page.tsx')
    expect(hit?.evidence[0]?.text).toContain('./Chart')
  })

  it('does not call a package import unresolved', () => {
    const map = analyze({ 'src/a.ts': "import React from 'react'\nexport const a = React\n" })
    expect(kinds(map, 'unresolved')).toHaveLength(0)
  })

  it('reports a very large file, and only that', () => {
    const map = analyze({ 'src/big/gen.ts': body(900), 'src/big/small.ts': 'export const s = 1\n' })
    const [hit] = kinds(map, 'hotspot')
    expect(hit?.evidence.some((e) => e.path === 'src/big/gen.ts')).toBe(true)
    expect(hit?.evidence.some((e) => e.path === 'src/big/small.ts')).toBe(false)
    expect(kinds(analyze({ 'src/a/x.ts': body(300) }), 'hotspot')).toHaveLength(0)
  })

  it('reports parts that no test imports, and stops when one does', () => {
    const src = { 'src/billing/charge.ts': body(320), 'src/orders/place.ts': body(320), 'tests/other.test.ts': 'export const t = 1\n' }
    const before = kinds(analyze(src), 'untested').flatMap((f) => names(analyze(src), f.nodes))
    expect(before).toEqual(expect.arrayContaining(['billing', 'orders']))
    const tested = analyze({ ...src, 'tests/charge.test.ts': "import { v1 } from '../src/billing/charge'\nv1\n" })
    const left = kinds(tested, 'untested').flatMap((f) => names(tested, f.nodes))
    expect(left).toContain('orders')
    expect(left).not.toContain('billing')
  })

  it('says so when the snapshot has no tests at all', () => {
    const [none] = kinds(analyze({ 'src/a/x.ts': body(5) }), 'untested')
    expect(none?.title).toBe('No test files found')
    expect(none?.provenance).toBe('heuristic')
  })

  it('reports a file that nothing imports, but not entry points or the files that are used', () => {
    const map = analyze({
      'src/app/main.ts': "import { used } from './used'\nused\n",
      'src/app/used.ts': 'export const used = 1\n',
      'src/app/stale.ts': 'export const stale = 1\n'
    })
    const flagged = kinds(map, 'unreferenced').flatMap((f) => f.evidence.map((e) => e.path))
    expect(flagged).toContain('src/app/stale.ts')
    expect(flagged).not.toContain('src/app/main.ts')
    expect(flagged).not.toContain('src/app/used.ts')
  })

  it('reports a request that no route serves, as a note and not a warning', () => {
    const map = analyze({
      'src/ui/client.ts': "export const me = () => fetch('/api/me')\n",
      'src/api/server.ts': "const app = { get: (_p: string, _h: unknown) => 0 }\napp.get('/api/other', () => 1)\n"
    })
    const hit = kinds(map, 'no-provider').find((f) => f.evidence.some((e) => e.text.includes('/api/me')))
    expect(hit).toBeDefined()
    expect(hit?.level).toBe('info')
  })

  it('matches an IPC channel between a sender and a handler, and notes one that has no handler', () => {
    const map = analyze({
      'src/main/ipc.ts': "import { ipcMain } from 'electron'\nipcMain.handle('app:open', () => 1)\n",
      'src/preload/index.ts': "import { ipcRenderer } from 'electron'\nexport const open = () => ipcRenderer.invoke('app:open')\nexport const gone = () => ipcRenderer.invoke('app:gone')\n"
    })
    expect(map.interfaces.find((i) => i.name === 'app:open')?.status).toBe('matched')
    expect(map.interfaces.find((i) => i.name === 'app:gone')?.status).toBe('no-provider')
    const missing = kinds(map, 'no-provider').find((f) => f.title.includes('app:gone'))
    expect(missing?.provenance).toBe('heuristic')
    const edge = map.edges.find((e) => e.kind === 'ipc')
    expect(edge && names(map, [edge.from, edge.to])).toEqual(['preload', 'main'])
  })
})

describe('layering', () => {
  const front = { 'src/ui/App.tsx': "import React from 'react'\nexport const App = () => document.title\n", 'src/ui/format.ts': 'export const money = (n: number) => `$${n}`\n' }

  it('flags a back-end part importing from the interface when one end is a confident placement', () => {
    const map = analyze({
      ...front,
      'src/server/jobs.ts': "import { money } from '../ui/format'\nexport const run = () => money(1)\n",
      'src/server/server.ts': "import { createServer } from 'node:http'\ncreateServer(() => 0).listen(3000)\n"
    })
    const [hit] = kinds(map, 'layer')
    expect(hit?.title).toMatch(/imports ui/)
    expect(hit?.level).toBe('warn')
  })

  it('only notes it when both placements rest on a folder name alone', () => {
    const map = analyze({
      'src/services/orders.ts': "import { bill } from '../clients/billing'\nexport const order = () => bill()\n",
      'src/clients/billing.ts': 'export const bill = () => 1\n'
    })
    const hit = kinds(map, 'layer')[0]
    if (hit) expect(hit.level).toBe('info')
  })
})

describe('part cycles', () => {
  it('does not count a folder and its own subfolder as parts that import each other', () => {
    const map = analyze({
      'src/index.ts': "import { a } from './lib/a'\nexport const i = a\n",
      'src/config.ts': 'export const config = 1\n',
      'src/lib/a.ts': "import { config } from '../config'\nexport const a = config\n",
      'src/lib/b.ts': 'export const b = 1\n'
    })
    expect(kinds(map, 'cycle').filter((f) => f.level === 'warn')).toHaveLength(0)
  })

  it('still reports a loop between a folder and its subfolder as a note about the files', () => {
    const map = analyze({
      'src/index.ts': "import { a } from './lib/a'\nexport const i = a\n",
      'src/lib/a.ts': "import { i } from '../index'\nexport const a = i\n"
    })
    const [note] = kinds(map, 'cycle')
    expect(note?.level).toBe('info')
    expect(note?.title).toMatch(/2 files import each other/)
  })
})

describe('byte-order marks', () => {
  it('reads an import on the first line of a file that starts with one', () => {
    const map = analyze({
      'src/a/index.ts': "\ufeffimport { b } from '../b/b'\nexport const a = b\n",
      'src/b/b.ts': 'export const b = 1\n'
    })
    expect(map.edges.some((e) => e.kind === 'import' && map.nodes[e.from]?.name === 'a' && map.nodes[e.to]?.name === 'b')).toBe(true)
  })

  it('reads a package.json that starts with one', () => {
    const map = analyze({ 'package.json': '\ufeff' + JSON.stringify({ name: 'x', scripts: { start: 'node a.js' } }), 'a.js': 'console.log(1)\n' })
    expect(map.entries.map((e) => e.label)).toContain('npm run start')
  })
})

describe('what is kept out of the map', () => {
  it('redacts secrets that appear on an evidence line', () => {
    const value = fake('fake-', 'not-a-', 'secret-', 'value')
    const map = analyze({
      'src/ui/Page.tsx': `import { Chart } from './Chart' // password: ${value}\nexport const Page = Chart\n`,
      'src/ui/other.ts': 'export const other = 1\n'
    })
    const text = JSON.stringify(map)
    expect(text).not.toContain(value)
    expect(kinds(map, 'unresolved')[0]?.evidence[0]?.text).toContain('[secret]')
  })

  it('ignores dependency and build folders', () => {
    const map = analyze({
      'src/a/a.ts': 'export const a = 1\n',
      'node_modules/lib/index.js': body(5000),
      'dist/app.js': body(5000)
    })
    expect(map.stats.loc).toBeLessThan(100)
    expect(map.files.every((f) => !f.path.startsWith('node_modules/') && !f.path.startsWith('dist/'))).toBe(true)
  })

  it('does not fail on an empty repository or on files it could not read', () => {
    expect(analyze({}).nodes).toHaveLength(0)
    const unread = analyzeCodebase({ repoName: 'x', ref: 'WORKTREE', files: [{ path: 'src/big.ts', size: 9_999_999, text: null }] })
    expect(unread.stats.unread).toBe(1)
  })
})
