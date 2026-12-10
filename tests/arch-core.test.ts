import { describe, expect, it } from 'vitest'
import { groupFiles } from '../src/core/arch/components'
import { cyclePath, cycles, reachable } from '../src/core/arch/graph'
import { countLoc, fileRole, isIgnoredPath, isInfraPath, isTestPath, langOf, lineAt, lineStarts } from '../src/core/arch/inventory'
import { classifyTier, type TierFacts } from '../src/core/arch/tiers'

describe('inventory', () => {
  it('names the language by extension, and Dockerfiles by name', () => {
    expect(langOf('src/app.tsx')).toBe('ts')
    expect(langOf('a/b/Dockerfile')).toBe('docker')
    expect(langOf('Dockerfile.prod')).toBe('docker')
    expect(langOf('svc/Api.csproj')).toBe('xml')
    expect(langOf('infra/main.bicep')).toBe('bicep')
    expect(langOf('README.md')).toBe('md')
    expect(langOf('logo.png')).toBe('other')
  })

  it('leaves out dependencies, build output, lock files and generated code', () => {
    for (const p of ['node_modules/a/b.js', 'web/dist/app.js', 'src/api.min.js', 'package-lock.json', 'a/b/__pycache__/x.py', 'svc/bin/Debug/net8.0/x.dll', 'gen/user.pb.go']) {
      expect(isIgnoredPath(p), p).toBe(true)
    }
    for (const p of ['src/app.ts', 'docs/build.md', 'lib/vendor.ts', 'src/distance.ts']) expect(isIgnoredPath(p), p).toBe(false)
  })

  it('tells tests from source, and tool configuration from either', () => {
    expect(isTestPath('src/app.test.ts')).toBe(true)
    expect(isTestPath('tests/helpers.ts')).toBe(true)
    expect(isTestPath('pkg/test_models.py')).toBe(true)
    expect(isTestPath('svc/OrderTests.cs')).toBe(true)
    expect(isTestPath('src/latest.ts')).toBe(false)
    expect(fileRole('src/app.ts', 'ts')).toBe('source')
    expect(fileRole('tests/app.test.ts', 'ts')).toBe('test')
    expect(fileRole('vite.config.ts', 'ts')).toBe('config')
    expect(fileRole('.eslintrc.js', 'js')).toBe('config')
    expect(fileRole('README.md', 'md')).toBe('doc')
    expect(fileRole('docker-compose.yml', 'yaml')).toBe('infra')
    expect(fileRole('src/ui/main.css', 'css')).toBe('source')
    expect(fileRole('data/settings.json', 'json')).toBe('config')
  })

  it('recognises infrastructure files', () => {
    for (const p of ['Dockerfile', 'deploy/api.Dockerfile', 'docker-compose.yml', 'infra/main.tf', 'infra/main.bicep', '.github/workflows/ci.yml', 'azure-pipelines.yml']) {
      expect(isInfraPath(p), p).toBe(true)
    }
    expect(isInfraPath('config/settings.yaml')).toBe(false)
    expect(isInfraPath('.github/CODEOWNERS')).toBe(false)
  })

  it('counts non-blank lines and maps offsets to line numbers', () => {
    expect(countLoc('a\n\n  \nb\r\nc')).toBe(3)
    expect(countLoc('')).toBe(0)
    const starts = lineStarts('one\ntwo\r\nthree')
    expect(lineAt(starts, 0)).toBe(1)
    expect(lineAt(starts, 4)).toBe(2)
    expect(lineAt(starts, 9)).toBe(3)
  })
})

describe('groupFiles', () => {
  const file = (path: string, loc = 100): { path: string; loc: number } => ({ path, loc })
  const options = { repoName: 'repo', packageDirs: [''], packageNames: new Map<string, string>() }
  const namesOf = (groups: ReturnType<typeof groupFiles>): string[] => groups.map((g) => g.name).sort()

  it('opens a small repository up into its top folders instead of drawing one block', () => {
    const groups = groupFiles([file('src/ui/App.tsx'), file('src/ui/Form.tsx'), file('src/api/routes.ts'), file('src/auth/session.ts'), file('src/db/pool.ts')], options)
    expect(namesOf(groups)).toEqual(['api', 'auth', 'db', 'ui'])
    expect(groups.find((g) => g.name === 'ui')?.files).toEqual([0, 1])
  })

  it('keeps a flat repository as one part named after the repository', () => {
    const groups = groupFiles([file('index.ts'), file('util.ts')], options)
    expect(groups).toHaveLength(1)
    expect(groups[0].name).toBe('repo')
  })

  it('does not split a named folder that is small, but splits a big one', () => {
    const small = groupFiles([file('src/ui/a/A.tsx'), file('src/ui/b/B.tsx'), file('src/api/r.ts')], options)
    expect(namesOf(small)).toEqual(['api', 'ui'])
    const big = groupFiles([file('src/core/a/A.ts', 1500), file('src/core/b/B.ts', 1500), file('src/api/r.ts', 100)], options)
    expect(namesOf(big)).toEqual(['api', 'core/a', 'core/b'])
  })

  it('names a monorepo package after its manifest', () => {
    const groups = groupFiles(
      [file('packages/web/src/App.tsx'), file('packages/web/src/lib/x.ts'), file('packages/server/src/main.ts')],
      { repoName: 'mono', packageDirs: ['', 'packages/web', 'packages/server'], packageNames: new Map([['packages/web', '@acme/web'], ['packages/server', '@acme/server']]) }
    )
    expect(namesOf(groups).some((n) => n === 'web' || n.startsWith('web/'))).toBe(true)
    expect(namesOf(groups).some((n) => n === 'server' || n.startsWith('server/'))).toBe(true)
  })

  it('merges tiny groups deep in the tree once the map is crowded, but keeps a small top-level folder', () => {
    const crowd = Array.from({ length: 12 }, (_, i) => file(`src/m${String(i).padStart(2, '0')}/f.ts`, 3000))
    const groups = groupFiles([file('src/core/a.ts', 3000), file('src/core/deep/x/tiny.ts', 5), file('src/scripts/run.ts', 5), ...crowd], options)
    expect(namesOf(groups)).toContain('scripts')
    expect(namesOf(groups).some((n) => n.includes('deep'))).toBe(false)
    expect(groups.find((g) => g.name === 'core')?.files.sort()).toEqual([0, 1])
  })

  it('keeps small folders as their own parts while the map is small', () => {
    const groups = groupFiles([file('src/core/a.ts', 3000), file('src/core/deep/x/tiny.ts', 5), file('src/scripts/run.ts', 5)], options)
    expect(groups.length).toBe(3)
  })

  it('puts the files loose in the top folders into one part named for the repository', () => {
    const groups = groupFiles([file('src/server.ts', 20), file('index.html', 5), file('src/api/a.ts', 50), file('src/ui/b.ts', 50)], options)
    const loose = groups.find((g) => g.rootOnly)
    expect(loose?.files.sort()).toEqual([0, 1])
    expect(loose?.name).toBe(options.repoName)
    expect(groups.length).toBe(3)
  })

  it('caps the number of parts by merging the smallest', () => {
    const many = Array.from({ length: 40 }, (_, i) => file(`src/m${String(i).padStart(2, '0')}/f.ts`, 100 + i))
    const groups = groupFiles(many, { ...options, maxComponents: 10 })
    expect(groups.length).toBeLessThanOrEqual(10)
    expect(groups.reduce((s, g) => s + g.files.length, 0)).toBe(40)
  })

  it('gives parts with the same name distinct names and keys, and never drops a file', () => {
    const groups = groupFiles([file('web/ui/a.ts'), file('admin/ui/b.ts'), file('web/ui/c.ts')], options)
    const keys = new Set(groups.map((g) => g.key))
    expect(keys.size).toBe(groups.length)
    expect(new Set(groups.map((g) => g.name)).size).toBe(groups.length)
    expect(groups.flatMap((g) => g.files).sort()).toEqual([0, 1, 2])
  })

  it('handles an empty list', () => {
    expect(groupFiles([], options)).toEqual([])
  })
})

const facts = (over: Partial<TierFacts>): TierFacts => ({
  name: 'x', dir: 'src/x', files: 10, packages: [], uiFiles: 0, routeFiles: 0, handlerFiles: 0, exposeFiles: 0, clientFiles: 0, hasHtmlEntry: false,
  hasCliEntry: false, hasServerEntry: false, fanIn: 0, fanOut: 0, siblings: 6, langs: ['ts'], ...over
})

describe('classifyTier', () => {
  it('puts UI code at the front, with the reason', () => {
    const t = classifyTier(facts({ name: 'ui', dir: 'src/ui', uiFiles: 8, packages: [{ name: 'react', files: 8 }] }))
    expect(t.tier).toBe('interface')
    expect(t.confidence).not.toBe('low')
    expect(t.why.length).toBeGreaterThan(0)
  })

  it('puts route, IPC and exposed-API code on the bridge', () => {
    expect(classifyTier(facts({ name: 'api', dir: 'src/api', routeFiles: 4 })).tier).toBe('bridge')
    expect(classifyTier(facts({ name: 'preload', dir: 'src/preload', exposeFiles: 1, files: 1 })).tier).toBe('bridge')
    expect(classifyTier(facts({ name: 'x', dir: 'src/x', handlerFiles: 6 })).tier).toBe('bridge')
  })

  it('puts database code in the data tier and tests in quality', () => {
    expect(classifyTier(facts({ name: 'db', dir: 'src/db', packages: [{ name: 'pg', files: 3 }] })).tier).toBe('data')
    expect(classifyTier(facts({ name: 'scripts', dir: 'scripts' })).tier).toBe('quality')
  })

  it('treats a part that many others import and that imports none as shared', () => {
    expect(classifyTier(facts({ name: 'x', dir: 'src/x', fanIn: 4, fanOut: 0 })).tier).toBe('shared')
    expect(classifyTier(facts({ name: 'core', dir: 'src/core', fanIn: 4, fanOut: 1 })).tier).toBe('shared')
  })

  it('does not call a lone part "shared" from structure alone', () => {
    expect(classifyTier(facts({ name: 'x', dir: 'src/x', fanIn: 4, fanOut: 0, siblings: 2 })).tier).not.toBe('shared')
  })

  it('falls back to Services with low confidence, and says why', () => {
    const t = classifyTier(facts({ name: 'zzz', dir: 'src/zzz' }))
    expect(t).toMatchObject({ tier: 'services', confidence: 'low' })
    expect(t.why[0]).toMatch(/default/)
  })

  it('weighs the last folder name over earlier ones', () => {
    expect(classifyTier(facts({ name: 'ui/api', dir: 'src/ui/api' })).tier).toBe('bridge')
  })
})

describe('graph', () => {
  it('finds strongly connected components and ignores self loops and single nodes', () => {
    const found = cycles([[1], [2], [0], [4], [3], [], [5]]).map((c) => [...c].sort())
    expect(found.sort()).toEqual([[0, 1, 2], [3, 4]])
  })

  it('gives a path around a cycle', () => {
    const adjacency = [[1], [2], [0]]
    const path = cyclePath(adjacency, [0, 1, 2])
    expect(path.length).toBeGreaterThanOrEqual(3)
    for (let i = 0; i < path.length; i++) expect(adjacency[path[i]]).toContain(path[(i + 1) % path.length])
  })

  it('walks a long chain without recursing', () => {
    const n = 50_000
    const chain = Array.from({ length: n }, (_, i) => (i + 1 < n ? [i + 1] : []))
    chain[n - 1] = [0]
    expect(cycles(chain)).toHaveLength(1)
    expect(reachable(0, (v) => chain[v]).size).toBe(n)
  })

  it('finds what is reachable, including the start', () => {
    const adjacency = [[1, 2], [3], [3], [], [0]]
    expect([...reachable(0, (v) => adjacency[v])].sort()).toEqual([0, 1, 2, 3])
  })
})
