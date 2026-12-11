// A pull request's change brief and suggested reading route. Counts come from a SYNTHETIC file inventory (invented paths,
// statuses and line counts); import links come from running the real analyzer on SYNTHETIC source text.
import { describe, expect, it } from 'vitest'
import { analyzeCodebase } from '../src/core/arch/analyze'
import type { CodebaseMap } from '../src/core/arch/types'
import type { ChangedFile, ChangeStatus } from '../src/core/gitTypes'
import { buildChangeBrief, buildReadingRoute, buildRelationships, changedGraph, routeRule, totalsDisagree } from '../src/core/prBrief'

const file = (path: string, status: ChangeStatus = 'M', additions: number | null = 1, deletions: number | null = 0, binary = false): ChangedFile => ({ path, status, additions, deletions, binary })

function mapOf(sources: Record<string, string>): CodebaseMap {
  return analyzeCodebase({ repoName: 'synthetic', ref: 'WORKTREE', files: Object.entries(sources).map(([path, text]) => ({ path, size: text.length, text })) })
}

/** core/base ← core/util ← core/service ← app/main, a two-file cycle, a test, and files the map does not link. */
const SOURCES: Record<string, string> = {
  'src/core/base.ts': 'export const base = 1\n',
  'src/core/util.ts': "import { base } from './base'\nexport const util = base + 1\n",
  'src/core/service.ts': "import { util } from './util'\nimport { base } from './base'\nexport const service = util + base\n",
  'src/app/main.ts': "import { service } from '../core/service'\nexport const main = service\n",
  'src/cycle/a.ts': "import { b } from './b'\nexport const a = () => b\n",
  'src/cycle/b.ts': "import { a } from './a'\nexport const b = () => a\n",
  'src/untouched/lib.ts': "import { base } from '../core/base'\nexport const lib = base\n",
  'tests/service.test.ts': "import { service } from '../src/core/service'\nexport const t = service\n",
  'docs/guide.md': '# Guide\n',
  'package.json': '{"name":"synthetic"}\n'
}

const CHANGED: ChangedFile[] = [
  file('src/app/main.ts', 'M', 4, 1),
  file('src/core/service.ts', 'M', 10, 2),
  file('src/core/util.ts', 'A', 8, 0),
  file('src/core/base.ts', 'M', 1, 1),
  file('src/cycle/b.ts', 'A', 3, 0),
  file('src/cycle/a.ts', 'A', 3, 0),
  file('tests/service.test.ts', 'A', 20, 0),
  file('docs/guide.md', 'M', 2, 2),
  file('package.json', 'M', 1, 1),
  file('src/old/gone.ts', 'D', 0, 40)
]

describe('buildChangeBrief', () => {
  it('counts what the inventory lists, by kind, and sums only line counts GitHub reported', () => {
    const brief = buildChangeBrief([
      file('src/a.ts', 'A', 10, 0),
      file('src/b.ts', 'M', 5, 3),
      file('src/c.ts', 'T', 1, 1),
      file('src/d.ts', 'D', 0, 7),
      file('src/e.ts', 'R', 0, 0),
      file('src/f.ts', 'C', 2, 0),
      file('src/g.ts', 'U', 4, 4),
      file('assets/logo.png', 'A', null, null, true),
      file('src/big.ts', 'M', null, null)
    ])
    expect(brief.files).toBe(9)
    expect(brief.kinds).toEqual({ added: 2, modified: 3, deleted: 1, renamed: 2, other: 1 })
    expect(brief.additions).toBe(22)
    expect(brief.deletions).toBe(15)
    expect(brief.binary).toBe(1)
    expect(brief.uncounted).toBe(2)
  })

  it('counts a file as a test by its path alone', () => {
    const brief = buildChangeBrief([file('tests/a.test.ts'), file('src/__tests__/b.ts'), file('src/c.spec.ts'), file('src/contest.ts'), file('src/latest.ts'), file('README.md')])
    expect(brief.tests).toBe(3)
  })

  it('lists the largest folders first, ties by name, and says how many it left out', () => {
    const files = [
      ...Array.from({ length: 3 }, (_, i) => file(`src/core/f${i}.ts`, 'M', 2, 1)),
      ...Array.from({ length: 2 }, (_, i) => file(`src/app/f${i}.ts`, 'M', 1, 1)),
      ...Array.from({ length: 2 }, (_, i) => file(`docs/guide/f${i}.md`, 'M', 1, 0)),
      file('src/ui/x.ts', 'M', null, null),
      file('README.md', 'M', 3, 0),
      file('package.json', 'M', 1, 1)
    ]
    const brief = buildChangeBrief(files, { areas: 3 })
    expect(brief.areas.map((a) => [a.label, a.files])).toEqual([
      ['src/core', 3],
      ['docs/guide', 2],
      ['Repository root', 2]
    ])
    expect(brief.moreAreas).toBe(2)
    expect(brief.areas[0]).toEqual({ key: 'dir:src/core', label: 'src/core', files: 3, additions: 6, deletions: 3, uncounted: 0 })
    const all = buildChangeBrief(files, { areas: 10 })
    expect(all.moreAreas).toBe(0)
    expect(all.areas.find((a) => a.label === 'src/ui')).toMatchObject({ files: 1, additions: 0, deletions: 0, uncounted: 1 })
    expect(all.areas.find((a) => a.label === 'Repository root')).toMatchObject({ files: 2, additions: 4 })
  })

  it('has numbers for an empty inventory too', () => {
    expect(buildChangeBrief([])).toEqual({ files: 0, kinds: { added: 0, modified: 0, deleted: 0, renamed: 0, other: 0 }, additions: 0, deletions: 0, uncounted: 0, binary: 0, tests: 0, areas: [], moreAreas: 0 })
  })

  it('stays linear on a 3,000-file inventory', () => {
    const files = Array.from({ length: 3000 }, (_, i) => file(`src/m${i % 120}/s${i % 7}/f${i}.ts`, i % 11 === 0 ? 'A' : 'M', i % 5, i % 3))
    const started = performance.now()
    const brief = buildChangeBrief(files)
    expect(brief.files).toBe(3000)
    expect(brief.areas).toHaveLength(6)
    expect(brief.moreAreas).toBe(114)
    expect(performance.now() - started).toBeLessThan(1000)
  })
})

describe('totalsDisagree', () => {
  const github = { additions: 42438, deletions: 2 }

  it('compares GitHub’s pull-request totals with the sum of the whole file list', () => {
    expect(totalsDisagree(github, { additions: 31572, deletions: 2 }, false)).toBe(true)
    expect(totalsDisagree(github, { additions: 42438, deletions: 5 }, false)).toBe(true)
    expect(totalsDisagree(github, { ...github }, false)).toBe(false)
  })

  it('does not compare against a partial list, which is already disclosed as partial', () => {
    expect(totalsDisagree(github, { additions: 100, deletions: 0 }, true)).toBe(false)
  })
})

describe('relationships between changed files', () => {
  const map = mapOf(SOURCES)

  it('says so when no architecture map is loaded, and invents nothing', () => {
    expect(changedGraph(CHANGED, null)).toBeNull()
    expect(buildRelationships(CHANGED, null)).toEqual({ basis: 'none', edges: 0, linked: 0, top: [] })
  })

  it('keeps only import links between files that are both in the change', () => {
    const graph = changedGraph(CHANGED, map)
    expect(graph?.imports.get('src/app/main.ts')).toEqual(['src/core/service.ts'])
    expect(graph?.imports.get('src/core/service.ts')).toEqual(['src/core/base.ts', 'src/core/util.ts'])
    expect(graph?.imports.get('tests/service.test.ts')).toEqual(['src/core/service.ts'])
    expect(graph?.imports.has('src/untouched/lib.ts')).toBe(false)
    expect(graph?.importedBy.get('src/core/base.ts')).toBe(2)
    expect(graph?.importedBy.has('src/untouched/lib.ts')).toBe(false)
  })

  it('ranks the changed files other changed files import most, ties by path', () => {
    const rel = buildRelationships(CHANGED, map, 3)
    expect(rel.basis).toBe('imports')
    expect(rel.top).toEqual([
      { path: 'src/core/base.ts', importedBy: 2 },
      { path: 'src/core/service.ts', importedBy: 2 },
      { path: 'src/core/util.ts', importedBy: 1 }
    ])
    expect(rel.edges).toBe(7)
    expect(rel.linked).toBe(7)
  })

  it('does not link to a deleted file, even one the map still lists', () => {
    const withGone = mapOf({ ...SOURCES, 'src/old/gone.ts': 'export const gone = 1\n', 'src/old/user.ts': "import { gone } from './gone'\nexport const user = gone\n" })
    const graph = changedGraph([...CHANGED, file('src/old/user.ts', 'M')], withGone)
    expect(graph?.importedBy.has('src/old/gone.ts')).toBe(false)
    expect(graph?.imports.has('src/old/user.ts')).toBe(false)
  })
})

describe('reading route', () => {
  const map = mapOf(SOURCES)
  const route = (files: ChangedFile[], m: CodebaseMap | null = map) => buildReadingRoute(files, m).stops.map((s) => s.path)

  it('reads code first, then tests, then docs and configuration, then deleted files', () => {
    const { stops } = buildReadingRoute(CHANGED, map)
    expect(stops.map((s) => s.group)).toEqual(['code', 'code', 'code', 'code', 'code', 'code', 'test', 'other', 'other', 'removed'])
    expect(stops.at(-1)?.path).toBe('src/old/gone.ts')
    expect(stops.find((s) => s.path === 'tests/service.test.ts')?.group).toBe('test')
    expect(stops.find((s) => s.path === 'package.json')?.group).toBe('other')
  })

  it('puts a file after the changed files it imports, and says how deep each one sits', () => {
    const { basis, stops } = buildReadingRoute(CHANGED, map)
    expect(basis).toBe('imports')
    const code = stops.filter((s) => s.group === 'code')
    const at = (path: string) => code.findIndex((s) => s.path === path)
    expect(at('src/core/base.ts')).toBeLessThan(at('src/core/util.ts'))
    expect(at('src/core/util.ts')).toBeLessThan(at('src/core/service.ts'))
    expect(at('src/core/service.ts')).toBeLessThan(at('src/app/main.ts'))
    expect(code.find((s) => s.path === 'src/core/base.ts')).toMatchObject({ depth: 0, imports: 0, importedBy: 2 })
    expect(code.find((s) => s.path === 'src/core/service.ts')).toMatchObject({ depth: 2, imports: 2, importedBy: 2 })
    expect(code.find((s) => s.path === 'src/app/main.ts')).toMatchObject({ depth: 3, imports: 1, importedBy: 0 })
  })

  it('lists every changed file exactly once and gives the same route however the inventory was ordered', () => {
    const forward = route(CHANGED)
    expect(new Set(forward).size).toBe(CHANGED.length)
    expect([...forward].sort()).toEqual(CHANGED.map((f) => f.path).sort())
    expect(route([...CHANGED].reverse())).toEqual(forward)
    expect(route([...CHANGED.slice(5), ...CHANGED.slice(0, 5)])).toEqual(forward)
  })

  it('cuts an import cycle instead of looping, and still lists both files', () => {
    const stops = buildReadingRoute(CHANGED, map).stops
    expect(stops.map((s) => s.path)).toEqual(expect.arrayContaining(['src/cycle/a.ts', 'src/cycle/b.ts']))
    for (const s of stops) expect(Number.isFinite(s.depth)).toBe(true)
  })

  it('falls back to folders when there is no map, and says it did', () => {
    const { basis, stops } = buildReadingRoute(CHANGED, null)
    expect(basis).toBe('paths')
    expect(stops.every((s) => s.depth === 0 && s.imports === 0 && s.importedBy === 0)).toBe(true)
    expect(stops.slice(0, 6).map((s) => s.path)).toEqual(['src/app/main.ts', 'src/core/base.ts', 'src/core/service.ts', 'src/core/util.ts', 'src/cycle/a.ts', 'src/cycle/b.ts'])
    expect(routeRule('imports')).not.toBe(routeRule('paths'))
    expect(routeRule('paths')).toMatch(/architecture map/i)
  })

  it('walks a 2,500-file import chain without recursion', () => {
    const count = 2500
    const sources: Record<string, string> = {}
    for (let i = 0; i < count; i++) sources[`src/chain/f${i}.ts`] = i === count - 1 ? 'export const end = 1\n' : `import { v } from './f${i + 1}'\nexport const v${i} = v\n`
    const files = Array.from({ length: count }, (_, i) => file(`src/chain/f${i}.ts`))
    const { basis, stops } = buildReadingRoute(files, mapOf(sources))
    expect(basis).toBe('imports')
    expect(stops).toHaveLength(count)
    expect(stops[0]).toMatchObject({ path: `src/chain/f${count - 1}.ts`, depth: 0 })
    expect(stops.at(-1)).toMatchObject({ path: 'src/chain/f0.ts', depth: count - 1 })
  })
})
