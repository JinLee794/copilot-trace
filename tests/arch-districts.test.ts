import { describe, expect, it } from 'vitest'
import { crowded, FOLD_ABOVE, findDistricts, foldMap, foldOverlay } from '../src/core/arch/districts'
import type { Overlay } from '../src/core/arch/overlay'
import { layoutScene, sceneOptionsFor } from '../src/core/arch/scene'
import type { ArchEdge, ArchNode, CodebaseMap, EdgeKind, Finding, Tier } from '../src/core/arch/types'

function node(name: string, tier: Tier, dir: string, over: Partial<ArchNode> = {}): ArchNode {
  return {
    id: `c:${dir}`, kind: 'component', name, subtitle: '', tier, tierConfidence: 'high', tierWhy: [], dir, files: 4, loc: 400, langs: ['ts'],
    fileIds: [], packages: [], detail: [], entryIds: [], fanIn: 0, fanOut: 0, testFiles: null, ...over
  }
}

function edge(from: number, to: number, kind: EdgeKind = 'import', over: Partial<ArchEdge> = {}): ArchEdge {
  return { id: `e${from}-${to}-${kind}`, from, to, kind, weight: 1, labels: [], provenance: 'derived', evidence: [], findings: [], ...over }
}

function mapOf(nodes: ArchNode[], edges: ArchEdge[] = [], over: Partial<CodebaseMap> = {}): CodebaseMap {
  return {
    version: 1, repoName: 'demo', ref: 'WORKTREE', generatedAt: '2025-01-01T00:00:00.000Z',
    stats: { listed: 0, analyzed: 0, loc: 0, langs: [], unread: 0, noImportAnalysis: 0, elapsedMs: 0 },
    notes: [], nodes, edges, files: [], entries: [], interfaces: [], findings: [], tiers: [], ...over
  }
}

const finding = (nodes: number[], edges: number[] = []): Finding => ({ id: 'f', kind: 'cycle', level: 'warn', title: 't', detail: '', provenance: 'derived', nodes, edges, files: [], evidence: [] })

// 0 main, 1 main/ipc, 2-4 services/*, 5 renderer, 6 renderer/hooks, 7 shared (alone), 8 a service-tier part elsewhere, 9 external
const nodes = [
  node('main', 'services', 'src/main'),
  node('main/ipc', 'bridge', 'src/main/ipc'),
  node('services/a', 'services', 'src/main/services/a', { files: 10, loc: 1000, fanOut: 1 }),
  node('services/b', 'services', 'src/main/services/b', { files: 20, loc: 2000 }),
  node('services/c', 'services', 'src/main/services/c', { files: 5, loc: 500, entryIds: [0] }),
  node('renderer', 'interface', 'src/renderer'),
  node('renderer/hooks', 'interface', 'src/renderer/hooks'),
  node('shared', 'shared', 'src/shared'),
  node('tools/x', 'services', 'tools/x'),
  node('Postgres', 'data', '', { kind: 'external', files: 0, loc: 0 })
]
nodes[9].dir = undefined

describe('findDistricts', () => {
  const map = mapOf(nodes)

  it('groups the parts of a tier that sit under one folder, deepest folder first', () => {
    const found = findDistricts(map)
    const byName = Object.fromEntries(found.map((d) => [d.name, d.nodes]))
    expect(byName).toEqual({ services: [2, 3, 4], renderer: [5, 6] })
    expect(found.find((d) => d.name === 'services')?.path).toBe('src/main/services')
  })

  it('never merges across tiers, leaves a lone part alone and ignores outside things', () => {
    const grouped = new Set(findDistricts(map).flatMap((d) => d.nodes))
    // `main` and `main/ipc` share a folder but not a tier; `shared` and `tools/x` have no neighbour; Postgres is not code.
    for (const n of [0, 1, 7, 8, 9]) expect(grouped.has(n)).toBe(false)
  })

  it('folds infrastructure by the folder that declares it', () => {
    const infra = (name: string, path: string): ArchNode => node(name, 'infra', path, { kind: 'infra', infraKind: 'workflow', files: 0, loc: 0 })
    const found = findDistricts(mapOf([infra('CI', '.github/workflows/ci.yml'), infra('Release', '.github/workflows/release.yml'), infra('Docker', 'Dockerfile')]))
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({ name: 'workflows', path: '.github/workflows', tier: 'infra', nodes: [0, 1] })
  })

  it('does not name a district after an organising folder, and tells two of the same name apart', () => {
    const map2 = mapOf([node('a', 'services', 'src/x'), node('b', 'services', 'src/y'), node('c', 'services', 'api/v1/a'), node('d', 'services', 'api/v1/b'), node('e', 'services', 'web/v1/a'), node('f', 'services', 'web/v1/b')])
    expect(findDistricts(map2).map((d) => d.name).sort()).toEqual(['api/v1', 'web/v1'])
  })

  it('has nothing to fold in a map without shared folders', () => {
    expect(findDistricts(mapOf([node('a', 'services', 'a'), node('b', 'services', 'b')]))).toEqual([])
  })
})

describe('crowded', () => {
  it('asks for folding only when there are many blocks and a folder to fold', () => {
    const many = Array.from({ length: FOLD_ABOVE + 1 }, (_, i) => node(`p${i}`, 'services', `src/g${i % 3}/p${i}`))
    const map = mapOf(many)
    expect(crowded(map, findDistricts(map))).toBe(true)
    expect(crowded(map, [])).toBe(false)
    const few = mapOf(many.slice(0, 6))
    expect(crowded(few, findDistricts(few))).toBe(false)
  })
})

describe('foldMap', () => {
  const edges = [
    edge(2, 3), // inside services
    edge(2, 7, 'import', { weight: 3, labels: ['x'] }), // services -> shared
    edge(3, 7, 'import', { weight: 2, labels: ['y'], typeOnly: true }),
    edge(5, 2, 'ipc', { labels: ['trace:list'] }),
    edge(6, 5), // inside renderer
    edge(4, 9, 'data', { weight: 4 }),
    edge(0, 7)
  ]
  const entries = [{ id: 'n0', kind: 'server' as const, label: 'main', path: 'src/main/services/c/index.ts', line: 1, node: 4, provenance: 'derived' as const, why: '' }]
  const map = mapOf(nodes, edges, { findings: [finding([2, 3], [0]), finding([0, 7], [6])], entries })
  const districts = findDistricts(map)

  it('returns the map itself when every district is open', () => {
    const fold = foldMap(map, districts, new Set(districts.map((d) => d.id)))
    expect(fold.map).toBe(map)
    expect(fold.of).toEqual(map.nodes.map((_, i) => i))
    expect(fold.edgeOf).toEqual(map.edges.map((_, i) => i))
  })

  it('replaces the parts of a district by one block that adds up their size', () => {
    const fold = foldMap(map, districts, new Set())
    const services = fold.map.nodes.find((n) => n.name === 'services')!
    expect(services).toMatchObject({ kind: 'component', tier: 'services', files: 35, loc: 3500, parts: 3, dir: 'src/main/services', entryIds: [0] })
    expect(services.subtitle).toBe('3 parts · 35 files · 3.5k lines')
    expect(fold.map.nodes).toHaveLength(nodes.length - 2 - 1)
    expect(fold.members[fold.of[3]]).toEqual([2, 3, 4])
    expect(fold.of[2]).toBe(fold.of[4])
    expect(fold.district[fold.of[2]]).toBeGreaterThanOrEqual(0)
    expect(fold.district[fold.of[0]]).toBe(-1)
  })

  it('draws connections between districts once, adds up what they stand for and drops those inside one', () => {
    const fold = foldMap(map, districts, new Set())
    const services = fold.of[2]
    const shared = fold.of[7]
    expect(fold.edgeOf[0]).toBe(-1)
    expect(fold.edgeOf[4]).toBe(-1)
    const joined = fold.map.edges[fold.edgeOf[1]]
    expect(fold.edgeOf[2]).toBe(fold.edgeOf[1])
    expect(joined).toMatchObject({ from: services, to: shared, kind: 'import', weight: 5, labels: ['x', 'y'] })
    expect(joined.typeOnly).toBeUndefined()
    expect(fold.edgeSources[fold.edgeOf[1]]).toEqual([1, 2])
    // A connection between two plain parts keeps its own id and only moves to the new numbers.
    expect(fold.map.edges[fold.edgeOf[6]]).toMatchObject({ id: edges[6].id, from: fold.of[0], to: shared })
    expect(fold.edgeSources[fold.edgeOf[6]]).toEqual([6])
  })

  it('keeps type-only only when every connection behind it is type-only', () => {
    const typeOnly = mapOf(nodes, [edge(2, 7, 'import', { typeOnly: true }), edge(3, 7, 'import', { typeOnly: true })])
    const fold = foldMap(typeOnly, findDistricts(typeOnly), new Set())
    expect(fold.map.edges[0].typeOnly).toBe(true)
  })

  it('follows findings, entry points and interfaces to the folded blocks', () => {
    const fold = foldMap(map, districts, new Set())
    expect(fold.map.findings).toHaveLength(2)
    expect(fold.map.findings[0].nodes).toEqual([fold.of[2]])
    expect(fold.map.findings[0].edges).toEqual([])
    expect(fold.map.findings[1].edges).toEqual([fold.edgeOf[6]])
    expect(fold.map.entries[0].node).toBe(fold.of[4])
  })

  it('counts a district by the parts outside it that import it, and leaves other parts as they were', () => {
    const imports = mapOf(nodes, [edge(5, 2), edge(6, 3), edge(0, 4), edge(2, 7)])
    const fold = foldMap(imports, findDistricts(imports), new Set())
    expect(fold.map.nodes[fold.of[2]]).toMatchObject({ fanIn: 3, fanOut: 1 })
    expect(fold.map.nodes[fold.of[7]].fanIn).toBe(nodes[7].fanIn)
  })

  it('opens one district and folds the others', () => {
    const open = districts.find((d) => d.name === 'services')!
    const fold = foldMap(map, districts, new Set([open.id]))
    expect(fold.map.nodes.filter((n) => n.name.startsWith('services/'))).toHaveLength(3)
    expect(fold.map.nodes.some((n) => n.name === 'renderer' && n.parts === 2)).toBe(true)
  })

  it('lays out a folded map and the opened parts together, with an outline around the opened ones', () => {
    const open = districts.find((d) => d.name === 'services')!
    const fold = foldMap(map, districts, new Set([open.id]))
    const groups = [{ id: open.id, label: open.name, nodes: open.nodes.map((n) => fold.of[n]) }]
    const scene = layoutScene(fold.map, { ...sceneOptionsFor('overview', 'oblique', false), groups })
    expect(scene.groups).toHaveLength(1)
    expect(scene.groups[0].blocks.map((i) => scene.blocks[i].node).sort()).toEqual(groups[0].nodes.sort())
    // The opened parts sit side by side: no other part stands between two of them.
    const members = new Set(scene.groups[0].blocks)
    const row = scene.blocks.map((b, i) => ({ b, i })).filter(({ b }) => b.tier === 'services').sort((p, q) => p.b.z - q.b.z || p.b.x - q.b.x)
    const inside = row.map(({ i }) => members.has(i))
    expect(inside.join().replace(/true(,true)*/, 'T')).toMatch(/^(false,)*T(,false)*$/)
  })
})

describe('foldOverlay', () => {
  it('adds up what the session did in the parts of a district', () => {
    const map = mapOf(nodes, [])
    const act = (reads: number, edits: number, changedFiles = 0): Overlay['nodes'][number] => ({ reads, edits, failures: 0, touchedFiles: reads + edits, changedFiles, added: edits, removed: 0 })
    const overlay: Overlay = {
      nodes: nodes.map((_, i) => (i === 2 ? act(2, 1, 1) : i === 4 ? act(3, 0, 2) : act(0, 0))),
      files: new Map(), unmatchedTouches: 0, unmappedChanges: [], touchedTotal: 6, changedTotal: 3
    }
    const fold = foldMap(map, findDistricts(map), new Set())
    const out = foldOverlay(overlay, fold)
    expect(out.nodes).toHaveLength(fold.map.nodes.length)
    expect(out.nodes[fold.of[2]]).toMatchObject({ reads: 5, edits: 1, changedFiles: 3, touchedFiles: 6 })
    expect(out.nodes[fold.of[7]].reads).toBe(0)
  })
})
