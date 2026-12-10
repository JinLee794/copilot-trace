import { describe, expect, it } from 'vitest'
import { blockSize, blockStat, clusterGroups, fitLabel, fitView, focusView, induced, layoutScene, LENS_KINDS, neighborBlock, panBy, reach, sceneOptionsFor, zoomAt, type SceneOptions } from '../src/core/arch/scene'
import type { ArchEdge, ArchNode, CodebaseMap, EdgeKind, Tier } from '../src/core/arch/types'

function node(name: string, tier: Tier, over: Partial<ArchNode> = {}): ArchNode {
  return {
    id: `c:${name}`, kind: 'component', name, subtitle: '', tier, tierConfidence: 'high', tierWhy: [], dir: name, files: 4, loc: 400, langs: ['ts'],
    fileIds: [], packages: [], detail: [], entryIds: [], fanIn: 0, fanOut: 0, testFiles: null, ...over
  }
}

function edge(from: number, to: number, kind: EdgeKind = 'import', weight = 1): ArchEdge {
  return { id: `e${from}-${to}-${kind}`, from, to, kind, weight, labels: [], provenance: 'derived', evidence: [], findings: [] }
}

function mapOf(nodes: ArchNode[], edges: ArchEdge[] = []): CodebaseMap {
  return {
    version: 1, repoName: 'demo', ref: 'WORKTREE', generatedAt: '2025-01-01T00:00:00.000Z',
    stats: { listed: 0, analyzed: 0, loc: 0, langs: [], unread: 0, noImportAnalysis: 0, elapsedMs: 0 },
    notes: [], nodes, edges, files: [], entries: [], interfaces: [], findings: [], tiers: []
  }
}

const opts = (over: Partial<SceneOptions> = {}): SceneOptions => ({ tilt: 'oblique', showQuality: false, edgeKinds: new Set(LENS_KINDS.overview), ...over })

describe('layoutScene', () => {
  const nodes = [node('ui', 'interface'), node('api', 'bridge'), node('core', 'services'), node('db', 'data', { kind: 'external', loc: 0, files: 0, name: 'Postgres' }), node('tests', 'quality')]

  it('draws one block per node and keeps the quality tier out unless asked', () => {
    const map = mapOf(nodes)
    const plain = layoutScene(map, opts())
    expect(plain.blocks.map((b) => b.node).sort()).toEqual([0, 1, 2, 3])
    expect(plain.blockOfNode[4]).toBe(-1)
    expect(plain.slabs.map((s) => s.tier)).toEqual(['interface', 'bridge', 'services', 'data'])
    const withTests = layoutScene(map, opts({ showQuality: true }))
    expect(withTests.slabs[0].tier).toBe('quality')
    expect(withTests.blocks).toHaveLength(5)
  })

  it('puts tiers one behind another with the interface nearest and nothing overlapping in depth', () => {
    const scene = layoutScene(mapOf(nodes), opts())
    const z = (tier: Tier): number => scene.blocks.find((b) => b.tier === tier)!.z
    expect(z('interface')).toBeLessThan(z('bridge'))
    expect(z('bridge')).toBeLessThan(z('services'))
    expect(z('services')).toBeLessThan(z('data'))
    // Farther tiers are higher on the screen.
    const top = (tier: Tier): number => scene.slabs.find((s) => s.tier === tier)!.poly[0].y
    expect(top('data')).toBeLessThan(top('interface'))
  })

  it('wraps a crowded tier into rows that never overlap', () => {
    const many = Array.from({ length: 14 }, (_, i) => node(`part-${i}`, 'interface', { files: 30 }))
    const scene = layoutScene(mapOf(many), opts())
    const rows = new Set(scene.blocks.map((b) => b.row))
    expect(rows.size).toBeGreaterThan(1)
    for (const a of scene.blocks) {
      for (const b of scene.blocks) {
        if (a === b || a.row !== b.row) continue
        expect(a.x + a.w <= b.x || b.x + b.w <= a.x).toBe(true)
      }
    }
    const first = scene.blocks.filter((b) => b.row === 0)
    const second = scene.blocks.filter((b) => b.row === 1)
    expect(Math.min(...second.map((b) => b.z))).toBeGreaterThan(Math.max(...first.map((b) => b.z)))
  })

  it('stands a row far enough behind the one in front that tall blocks do not cover the face behind them', () => {
    const tall = Array.from({ length: 14 }, (_, i) => node(`part-${i}`, 'interface', { files: 30, loc: 50000 }))
    const scene = layoutScene(mapOf(tall), opts({ tilt: 'steep' }))
    const front = scene.blocks.filter((b) => b.row === 0)
    const back = scene.blocks.filter((b) => b.row === 1)
    const clear = (Math.min(...back.map((b) => b.z)) - (front[0].z + front[0].d)) * scene.ky - Math.max(...front.map((b) => b.h))
    expect(clear).toBeGreaterThanOrEqual(11.9)
    // Short blocks do not need the room.
    const short = layoutScene(mapOf(tall.map((n) => ({ ...n, loc: 20 }))), opts({ tilt: 'steep' }))
    const gap = (s: typeof scene): number => Math.min(...s.blocks.filter((b) => b.row === 1).map((b) => b.z)) - Math.min(...s.blocks.filter((b) => b.row === 0).map((b) => b.z))
    expect(gap(short)).toBeLessThan(gap(scene))
  })

  it('paints far blocks first, then left to right', () => {
    const scene = layoutScene(mapOf(nodes), opts())
    const placed = scene.order.map((i) => scene.blocks[i])
    for (let i = 1; i < placed.length; i++) {
      const a = placed[i - 1]
      const b = placed[i]
      expect(a.z > b.z || (a.z === b.z && a.x <= b.x)).toBe(true)
    }
  })

  it('orders blocks so that connected parts line up and edges do not cross', () => {
    const map = mapOf(
      [node('a1', 'interface', { loc: 900 }), node('a2', 'interface', { loc: 100 }), node('b1', 'services', { loc: 100 }), node('b2', 'services', { loc: 900 })],
      [edge(0, 2), edge(1, 3)]
    )
    const scene = layoutScene(map, opts())
    const x = (n: number): number => scene.blocks[scene.blockOfNode[n]].x
    expect(x(0) < x(1)).toBe(x(2) < x(3))
  })

  it('is stable: the same map gives the same scene', () => {
    const map = mapOf(nodes, [edge(0, 1), edge(1, 2), edge(2, 3, 'data')])
    expect(layoutScene(map, opts())).toEqual(layoutScene(map, opts()))
  })

  it('keeps every block and label inside the bounds', () => {
    const scene = layoutScene(mapOf(nodes, [edge(0, 1), edge(1, 2)]), opts({ showQuality: true }))
    for (const b of scene.blocks) {
      expect(b.box.x).toBeGreaterThanOrEqual(scene.bounds.x)
      expect(b.box.y).toBeGreaterThanOrEqual(scene.bounds.y)
      expect(b.box.x + b.box.w).toBeLessThanOrEqual(scene.bounds.x + scene.bounds.w)
      expect(b.box.y + b.box.h).toBeLessThanOrEqual(scene.bounds.y + scene.bounds.h)
    }
    for (const s of scene.slabs) expect(s.labelAt.x).toBeGreaterThan(scene.bounds.x)
  })

  it('shows more depth in the tall tilt than in the flat one', () => {
    const map = mapOf(nodes)
    expect(layoutScene(map, opts({ tilt: 'steep' })).bounds.h).toBeGreaterThan(layoutScene(map, opts({ tilt: 'shallow' })).bounds.h)
  })
})

describe('scene edges', () => {
  const nodes = [node('ui', 'interface'), node('preload', 'bridge'), node('main', 'services'), node('core', 'shared'), node('ui2', 'interface')]

  describe('sceneOptionsFor', () => {
    it('takes its connections from the lens, adds test edges only with the quality tier, and filters the issues lens', () => {
      expect([...sceneOptionsFor('flow', 'oblique', false).edgeKinds].sort()).toEqual(['data', 'expose', 'http', 'ipc', 'socket'])
      expect(sceneOptionsFor('flow', 'oblique', false).edgeKinds.has('tests')).toBe(false)
      expect(sceneOptionsFor('overview', 'steep', true).edgeKinds.has('tests')).toBe(true)
      const issues = sceneOptionsFor('issues', 'oblique', false)
      const withFinding = { ...edge(0, 1), findings: [0] }
      expect(issues.edgeFilter?.(withFinding)).toBe(true)
      expect(issues.edgeFilter?.(edge(0, 1))).toBe(false)
      expect(sceneOptionsFor('overview', 'oblique', false).edgeFilter).toBeUndefined()
      expect(sceneOptionsFor('session', 'shallow', false).tilt).toBe('shallow')
    })
  })

  it('draws only the chosen kinds between nodes that have blocks', () => {
    const map = mapOf(nodes, [edge(0, 1, 'expose'), edge(1, 2, 'ipc'), edge(2, 3, 'import'), edge(0, 3, 'tests')])
    const flow = layoutScene(map, opts({ edgeKinds: new Set(LENS_KINDS.flow) }))
    expect(flow.edges.map((e) => map.edges[e.edge].kind).sort()).toEqual(['expose', 'ipc'])
    const all = layoutScene(map, opts())
    expect(all.edges).toHaveLength(3)
    const filtered = layoutScene(map, opts({ edgeFilter: (e) => e.weight > 1, maxEdges: 5 }))
    expect(filtered.edges).toHaveLength(0)
  })

  it('drops edges whose end is hidden', () => {
    const withTests = [...nodes, node('tests', 'quality')]
    const map = mapOf(withTests, [edge(5, 0, 'tests')])
    expect(layoutScene(map, opts({ edgeKinds: new Set(['tests']) })).edges).toHaveLength(0)
    expect(layoutScene(map, opts({ showQuality: true, edgeKinds: new Set(['tests']) })).edges).toHaveLength(1)
  })

  it('ends each arrow on its path and points it along the curve', () => {
    const map = mapOf(nodes, [edge(0, 1, 'expose'), edge(2, 1, 'ipc')])
    for (const e of layoutScene(map, opts()).edges) {
      const end = /(-?[\d.]+) (-?[\d.]+)$/.exec(e.d)!
      expect(e.head[0]).toEqual({ x: Number(end[1]), y: Number(end[2]) })
      expect(e.head).toHaveLength(3)
      for (const p of e.head) expect(Number.isFinite(p.x) && Number.isFinite(p.y)).toBe(true)
      expect(Number.isFinite(e.label.x)).toBe(true)
    }
  })

  it('runs edges between the same two parts side by side', () => {
    const map = mapOf(nodes, [edge(0, 1, 'expose'), edge(1, 0, 'ipc'), edge(0, 1, 'http')])
    const scene = layoutScene(map, opts())
    const starts = scene.edges.map((e) => e.d.slice(1, e.d.indexOf(' ')))
    expect(new Set(starts).size).toBe(3)
  })

  it('arcs over the top when two parts sit side by side', () => {
    const map = mapOf(nodes, [edge(0, 4)])
    const scene = layoutScene(map, opts())
    const centre = (n: number): { x: number; y: number } => scene.blocks[scene.blockOfNode[n]].center
    expect(centre(0).y).toBe(centre(4).y)
    const nums = scene.edges[0].d.match(/-?[\d.]+/g)!.map(Number)
    const [sx, sy, c1x, c1y, c2x, c2y, ex, ey] = nums
    expect(c1y).toBeLessThan(sy)
    expect(c2y).toBeLessThan(ey)
    expect(Math.abs(ex - sx)).toBeGreaterThan(0)
    expect(c1x).toBeGreaterThan(sx)
    expect(c2x).toBeLessThan(ex)
  })

  it('makes heavier edges thicker, within a range', () => {
    const map = mapOf(nodes, [edge(0, 1, 'import', 1), edge(1, 2, 'import', 64), edge(2, 3, 'import', 100000)])
    const widths = layoutScene(map, opts()).edges.map((e) => e.width)
    expect(Math.min(...widths)).toBeGreaterThanOrEqual(1.2)
    expect(Math.max(...widths)).toBeLessThanOrEqual(4.5)
    expect(Math.max(...widths)).toBeGreaterThan(Math.min(...widths))
  })
})

describe('reach', () => {
  const nodes = [node('a', 'interface'), node('b', 'bridge'), node('c', 'services'), node('d', 'shared'), node('e', 'shared')]
  const map = mapOf(nodes, [edge(0, 1, 'expose'), edge(1, 2, 'ipc'), edge(2, 3, 'import'), edge(4, 2, 'import'), edge(2, 4, 'tests')])

  it('follows connections downstream', () => {
    const r = reach(map, 1, 'down')
    expect([...r.nodes].sort()).toEqual([1, 2, 3])
    expect([...r.edges].sort()).toEqual([1, 2])
  })

  it('follows them upstream and in both directions', () => {
    expect([...reach(map, 2, 'up').nodes].sort()).toEqual([0, 1, 2, 4])
    expect([...reach(map, 2, 'both').nodes].sort()).toEqual([0, 1, 2, 3, 4])
  })

  it('leaves test edges out unless asked, and handles a part with no edges', () => {
    expect(reach(map, 4, 'down').nodes.has(2)).toBe(true)
    expect(reach(map, 4, 'down', new Set(['tests'])).nodes.has(3)).toBe(false)
    expect(reach(map, 3, 'down').nodes.size).toBe(1)
  })
})

describe('induced', () => {
  const nodes = [node('a', 'interface'), node('b', 'bridge'), node('c', 'services'), node('d', 'shared')]
  const map = mapOf(nodes, [edge(0, 1, 'expose'), edge(1, 2, 'ipc'), edge(2, 3, 'import')])

  it('keeps only the connections that run between two of the given parts', () => {
    const r = induced(map, new Set([1, 2, 3]))
    expect([...r.nodes].sort()).toEqual([1, 2, 3])
    expect([...r.edges].sort()).toEqual([1, 2])
  })

  it('has no connections for a lone part or for parts that do not touch', () => {
    expect(induced(map, new Set([1])).edges.size).toBe(0)
    expect(induced(map, new Set([0, 3])).edges.size).toBe(0)
  })
})

describe('camera', () => {
  const bounds = { x: -200, y: -400, w: 1000, h: 500 }

  it('fits the bounds inside a view with the requested aspect', () => {
    const v = fitView(bounds, 2, 20)
    expect(v.w / v.h).toBeCloseTo(2)
    expect(v.x).toBeLessThanOrEqual(bounds.x - 20 + 1e-6)
    expect(v.x + v.w).toBeGreaterThanOrEqual(bounds.x + bounds.w + 20 - 1e-6)
    expect(v.y + v.h).toBeGreaterThanOrEqual(bounds.y + bounds.h + 20 - 1e-6)
    const tall = fitView(bounds, 0.5, 20)
    expect(tall.w / tall.h).toBeCloseTo(0.5)
    expect(tall.h).toBeGreaterThanOrEqual(bounds.h + 40)
  })

  it('leaves extra room under the scene when asked', () => {
    const roomy = fitView(bounds, 2, 20, 60)
    expect(roomy.y + roomy.h - (bounds.y + bounds.h)).toBeCloseTo(20 + 60)
    expect(roomy.y).toBeCloseTo(bounds.y - 20)
    expect(roomy.w / roomy.h).toBeCloseTo(2)
  })

  it('zooms about a point so that point stays put, and respects the limits', () => {
    const v = fitView(bounds, 2)
    const at = { x: 100, y: -150 }
    const z = zoomAt(v, 2, at, { minW: 100, maxW: 5000 })
    expect(z.w).toBeCloseTo(v.w / 2)
    expect((at.x - z.x) / z.w).toBeCloseTo((at.x - v.x) / v.w)
    expect((at.y - z.y) / z.h).toBeCloseTo((at.y - v.y) / v.h)
    expect(zoomAt(v, 1000, at, { minW: 100, maxW: 5000 }).w).toBe(100)
    expect(zoomAt(v, 0.0001, at, { minW: 100, maxW: 5000 }).w).toBe(5000)
  })

  it('pans and centres on a box', () => {
    const v = fitView(bounds, 2)
    expect(panBy(v, 10, -5)).toMatchObject({ x: v.x + 10, y: v.y - 5, w: v.w, h: v.h })
    const f = focusView(v, { x: 0, y: 0, w: 100, h: 50 })
    expect(f.x + f.w / 2).toBeCloseTo(50)
    expect(f.y + f.h / 2).toBeCloseTo(25)
    expect(f.w).toBeCloseTo(v.w)
    const wide = focusView(v, { x: 0, y: 0, w: v.w * 2, h: 10 })
    expect(wide.w).toBeGreaterThan(v.w)
  })
})

describe('keyboard navigation', () => {
  const many = [
    ...Array.from({ length: 10 }, (_, i) => node(`ui-${i}`, 'interface', { files: 30 })),
    node('api-a', 'bridge'),
    node('api-b', 'bridge'),
    node('core', 'services')
  ]
  const scene = layoutScene(mapOf(many), opts())
  const at = (name: string): number => scene.blockOfNode[many.findIndex((n) => n.name === name)]

  it('moves along a row and stops at its ends', () => {
    const first = scene.blocks.filter((b) => b.tier === 'interface' && b.row === 0).sort((a, b) => a.x - b.x)
    const a = scene.blocks.indexOf(first[0])
    const b = scene.blocks.indexOf(first[1])
    expect(neighborBlock(scene, a, 'right')).toBe(b)
    expect(neighborBlock(scene, b, 'left')).toBe(a)
    expect(neighborBlock(scene, a, 'left')).toBe(-1)
  })

  it('moves back and front between rows and tiers, to the nearest block across', () => {
    const rows = [...new Set(scene.blocks.filter((b) => b.tier === 'interface').map((b) => b.row))]
    expect(rows.length).toBeGreaterThan(1)
    const front = scene.blocks.findIndex((b) => b.tier === 'interface' && b.row === 0)
    const behind = neighborBlock(scene, front, 'back')
    expect(scene.blocks[behind].tier).toBe('interface')
    expect(scene.blocks[behind].row).toBe(1)
    expect(neighborBlock(scene, behind, 'front')).toBeGreaterThanOrEqual(0)
    expect(scene.blocks[neighborBlock(scene, behind, 'front')].row).toBe(0)
    expect(scene.blocks[neighborBlock(scene, at('api-a'), 'back')].tier).toBe('services')
    expect(neighborBlock(scene, at('core'), 'back')).toBe(-1)
    expect(neighborBlock(scene, 999, 'left')).toBe(-1)
  })

  it('reaches every block from the first one with the arrow keys', () => {
    const seen = new Set<number>([0])
    const queue = [0]
    for (let head = 0; head < queue.length; head++) {
      for (const dir of ['left', 'right', 'back', 'front'] as const) {
        const next = neighborBlock(scene, queue[head], dir)
        if (next >= 0 && !seen.has(next)) {
          seen.add(next)
          queue.push(next)
        }
      }
    }
    expect(seen.size).toBe(scene.blocks.length)
  })
})

describe('block sizes and labels', () => {
  it('grows with files and lines but stays within bounds', () => {
    const small = blockSize(node('x', 'interface', { files: 1, loc: 10 }))
    const big = blockSize(node('x', 'interface', { files: 400, loc: 200000 }))
    expect(big.w).toBeGreaterThan(small.w)
    expect(big.h).toBeGreaterThan(small.h)
    expect(small.h).toBeGreaterThanOrEqual(14)
    expect(big.w).toBeLessThanOrEqual(176)
  })

  it('keeps the tallest block close to the shortest, so one never hides the name of the one behind it', () => {
    const small = blockSize(node('x', 'interface', { files: 1, loc: 10 }))
    const huge = blockSize(node('x', 'interface', { files: 4000, loc: 5_000_000 }))
    expect(huge.h).toBeLessThanOrEqual(49)
    expect(huge.h / small.h).toBeLessThan(4)
    // A typical part (a few thousand lines) is clearly taller than a tiny one.
    expect(blockSize(node('x', 'interface', { loc: 5000 })).h - blockSize(node('x', 'interface', { loc: 50 })).h).toBeGreaterThan(10)
  })

  it('says how many parts a district stands for on its front face', () => {
    const district = node('services', 'services', { files: 35, loc: 3500, parts: 3 })
    expect(blockStat(district)).toBe('3 parts · 3.5k lines')
    expect(blockStat(node('x', 'services', { files: 1, loc: 40 }))).toBe('1 file · 40 lines')
    const scene = layoutScene(mapOf([district]), opts())
    expect(scene.blocks[0].stat?.text).toBe('3 parts · 3.5k lines')
  })

  it('moves the members of a group next to each other and leaves the rest in order', () => {
    const list = [10, 11, 12, 13, 14, 15]
    clusterGroups(list, new Map([[10, 0], [12, 0], [15, 0], [13, 1], [14, 1]]))
    expect(list).toEqual([10, 12, 15, 11, 13, 14])
  })

  it('widens a block for a long name and shortens a label that does not fit', () => {
    expect(blockSize(node('a-rather-long-component-name', 'interface', { files: 1 })).w).toBeGreaterThan(blockSize(node('ui', 'interface', { files: 1 })).w)
    expect(fitLabel('short', 200)).toBe('short')
    const cut = fitLabel('renderer/components/very/long/name', 60)
    expect(cut.endsWith('…')).toBe(true)
    expect(cut.length).toBeLessThan(12)
  })
})
