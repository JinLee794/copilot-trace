// Geometry of the 2.5D architecture scene. Pure functions from a CodebaseMap to coordinates, so layout is testable and
// the renderer only has to draw polygons.
//
// The projection is an oblique ("cabinet") one: the front of every block is drawn flat, and depth runs up and to the
// right. That keeps text upright and readable, which a perspective camera cannot do.
//
//   screen.x = x + z * kx          screen.y = -(y + z * ky)
//
// `x` runs across a tier, `y` is height, `z` is depth. Tiers are slabs laid one behind another: the interface sits at
// the front, infrastructure at the back. The viewer is in front, above and to the right, so the visible faces of a
// block are its front, top and right side, and blocks further right or further back are drawn later.
import { reachable } from './graph'
import { TIER_INFO, TIER_ORDER, type ArchEdge, type ArchNode, type CodebaseMap, type EdgeKind, type Tier } from './types'

export interface Pt {
  x: number
  y: number
}

export interface Box {
  x: number
  y: number
  w: number
  h: number
}

export type TiltName = 'oblique' | 'shallow' | 'steep'

export const TILTS: Record<TiltName, { kx: number; ky: number; label: string }> = {
  oblique: { kx: 0.42, ky: 0.5, label: 'Balanced' },
  shallow: { kx: 0.5, ky: 0.3, label: 'Flat' },
  steep: { kx: 0.3, ky: 0.75, label: 'Tall' }
}

export type Lens = 'overview' | 'flow' | 'infra' | 'issues' | 'session'

export const LENSES: ReadonlyArray<{ id: Lens; label: string; blurb: string }> = [
  { id: 'overview', label: 'Overview', blurb: 'Every connection between parts.' },
  { id: 'flow', label: 'Request flow', blurb: 'How the front talks to the back: IPC, HTTP, sockets and data.' },
  { id: 'infra', label: 'Infrastructure', blurb: 'What builds, runs and deploys the code, and what it needs.' },
  { id: 'issues', label: 'Issues', blurb: 'Only the connections and parts that have a finding.' },
  { id: 'session', label: 'This session', blurb: 'Where the Copilot session read, edited or failed, and what the final changes touched.' }
]

export const EDGE_STYLE: Record<EdgeKind, { label: string; blurb: string }> = {
  import: { label: 'Imports', blurb: 'Code in one part imports code from another.' },
  ipc: { label: 'IPC call', blurb: 'One process sends a message that another process handles.' },
  http: { label: 'HTTP call', blurb: 'A request from one part reaches a route declared in another, or a host outside the repository.' },
  expose: { label: 'Exposed API', blurb: 'A script exposes an object to a page and the page uses it.' },
  socket: { label: 'WebSocket', blurb: 'A socket client and a socket server, matched by presence only.' },
  data: { label: 'Data or service', blurb: 'Code uses a database, queue, cache, storage or third-party service.' },
  builds: { label: 'Builds', blurb: 'A pipeline or image builds this code.' },
  runs: { label: 'Runs', blurb: 'A pipeline, container or workload runs or triggers on this code.' },
  deploys: { label: 'Deploys', blurb: 'A pipeline or template deploys this code.' },
  needs: { label: 'Needs', blurb: 'One piece of infrastructure depends on another.' },
  tests: { label: 'Tested by', blurb: 'Test files import this part.' }
}

const EVERYTHING: readonly EdgeKind[] = ['import', 'ipc', 'http', 'expose', 'socket', 'data', 'builds', 'runs', 'deploys', 'needs']

export const LENS_KINDS: Record<Lens, readonly EdgeKind[]> = {
  overview: EVERYTHING,
  flow: ['ipc', 'http', 'expose', 'socket', 'data'],
  infra: ['builds', 'runs', 'deploys', 'needs', 'data'],
  issues: EVERYTHING,
  session: EVERYTHING
}

export interface SceneOptions {
  tilt: TiltName
  /** Tests and tooling sit in front of the interface and are hidden unless asked for. */
  showQuality: boolean
  edgeKinds: ReadonlySet<EdgeKind>
  /** Extra say over which edges are drawn, for example "only those with a finding". */
  edgeFilter?: (edge: ArchEdge) => boolean
  maxEdges?: number
  /** Widest a row of blocks may get, in scene units. Left out, the layout picks the one that fills the stage best. */
  rowLimit?: number
  /** Sets of parts that belong together (an open district): they sit side by side and get a floor outline of their own. */
  groups?: ReadonlyArray<{ id: string; label: string; nodes: readonly number[] }>
}

/** Scene settings for a lens: the connections it shows, and for "Issues" only those that carry a finding. */
export function sceneOptionsFor(lens: Lens, tilt: TiltName, showQuality: boolean): SceneOptions {
  const kinds = new Set<EdgeKind>(LENS_KINDS[lens])
  if (showQuality) kinds.add('tests')
  return { tilt, showQuality, edgeKinds: kinds, edgeFilter: lens === 'issues' ? (e) => e.findings.length > 0 : undefined }
}

export interface SceneBlock {
  /** Index into `CodebaseMap.nodes`. */
  node: number
  tier: Tier
  row: number
  /** World footprint and height. */
  x: number
  z: number
  w: number
  d: number
  h: number
  /** Polygons in screen space. */
  top: Pt[]
  front: Pt[]
  side: Pt[]
  center: Pt
  name: { at: Pt; text: string }
  stat: { at: Pt; text: string } | null
  /** Where a finding pin and an entry-point pin sit: the two back corners of the top face. */
  pinFinding: Pt
  pinEntry: Pt
  box: Box
}

export interface SceneEdge {
  /** Index into `CodebaseMap.edges`. */
  edge: number
  from: number
  to: number
  d: string
  head: Pt[]
  label: Pt
  width: number
}

export interface SceneSlab {
  tier: Tier
  poly: Pt[]
  title: string
  sub: string
  labelAt: Pt
  parts: number
}

export interface SceneGroup {
  id: string
  label: string
  /** Floor outlines, one for each row the group's blocks sit in. */
  polys: Pt[][]
  /** The front left corner of the outline nearest the viewer, where the group's label hangs. */
  labelAt: Pt
  /** Indices into `Scene.blocks`. */
  blocks: number[]
}

export interface Scene {
  tilt: TiltName
  kx: number
  ky: number
  slabs: SceneSlab[]
  groups: SceneGroup[]
  blocks: SceneBlock[]
  edges: SceneEdge[]
  /** Block indices in paint order: far to near, then left to right. */
  order: number[]
  /** Block index by node index, or -1 when the node has no block. */
  blockOfNode: number[]
  bounds: Box
}

// --- metrics -------------------------------------------------------------------------------------------------------

const GAP = 26
const ROW_LIMITS = [340, 420, 520, 640, 780] as const
/** The stage is wider than tall; the layout is judged against this shape so that it does not come out as a thin strip. */
const TARGET_ASPECT = 1.1
const MIN_WIDTH = 560
const DEPTH = 56
const ROW_GAP = 34
/** Screen pixels left clear between the top of a block and the face of the one behind it. */
const ROW_CLEAR = 12
/** Rows never stand further apart than this, however flat the tilt. */
const ROW_GAP_MAX = 104
const PAD = 20
const TIER_GAP = 70
const SLAB_PAD = 28
const CHAR_W = 6.4
const TITLE_CHAR_W = 8.6
const MAX_H = 49
const GROUP_PAD = 9

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v))
const round = (v: number): number => Math.round(v * 10) / 10

export const compact = (n: number): string => (n >= 10_000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n))

/** Shortens text to what fits in `px` pixels at the scene's label size. */
export function fitLabel(text: string, px: number): string {
  const chars = Math.max(1, Math.floor(px / CHAR_W))
  return text.length <= chars ? text : text.slice(0, Math.max(1, chars - 1)) + '…'
}

interface Size {
  w: number
  d: number
  h: number
}

/**
 * Width follows the file count, height follows lines of code, so a big part looks big and a one-file part does not. Height
 * grows slowly: the biggest part is about three and a half times the smallest, so a tall block never hides the name of the
 * one behind it.
 */
export function blockSize(node: ArchNode): Size {
  if (node.kind === 'component') {
    const byFiles = 64 + 11 * Math.sqrt(Math.max(1, node.files))
    const byName = node.name.length * 6.8 + 22
    const h = clamp(Math.round(9 * Math.log10(node.loc + 10) + 5), 14, MAX_H)
    // A district says how many parts it holds on its front face, which needs room.
    const w = Math.round(clamp(Math.max(byFiles, byName, node.parts ? 150 : 0), 92, 176))
    return { w, d: DEPTH, h }
  }
  const w = Math.round(clamp(node.name.length * 6.8 + 28, 104, 170))
  return { w, d: DEPTH, h: node.kind === 'infra' ? 20 : 30 }
}

/** What a block says on its front face: size, or for a district how many parts it stands for. */
export function blockStat(n: ArchNode): string {
  if (n.kind !== 'component') return n.subtitle
  const lines = `${compact(n.loc)} lines`
  return n.parts ? `${n.parts} parts · ${lines}` : `${n.files} ${n.files === 1 ? 'file' : 'files'} · ${lines}`
}

/** Moves the members of each group next to each other, at the place of the group's first member. Other parts keep their order. */
export function clusterGroups(list: number[], groupOf: ReadonlyMap<number, number>): void {
  const out: number[] = []
  const done = new Set<number>()
  for (const n of list) {
    const g = groupOf.get(n)
    if (g === undefined) {
      out.push(n)
    } else if (!done.has(g)) {
      done.add(g)
      for (const m of list) if (groupOf.get(m) === g) out.push(m)
    }
  }
  list.splice(0, list.length, ...out)
}

// --- ordering ------------------------------------------------------------------------------------------------------

/** Orders blocks in every tier so that connected blocks sit above each other and edges cross less (barycenter sweeps). */
export function orderTiers(tiers: readonly Tier[], byTier: Map<Tier, number[]>, nodes: readonly ArchNode[], edges: readonly ArchEdge[]): void {
  const nbrs = new Map<number, number[]>()
  const link = (a: number, b: number): void => {
    const list = nbrs.get(a)
    if (list) list.push(b)
    else nbrs.set(a, [b])
  }
  const present = new Set<number>()
  for (const list of byTier.values()) for (const n of list) present.add(n)
  for (const e of edges) {
    if (!present.has(e.from) || !present.has(e.to)) continue
    link(e.from, e.to)
    link(e.to, e.from)
  }
  const pos = new Map<number, number>()
  const place = (tier: Tier): void => {
    const list = byTier.get(tier) ?? []
    list.forEach((n, i) => pos.set(n, (i + 0.5) / list.length))
  }
  for (const tier of tiers) {
    byTier.get(tier)?.sort((a, b) => nodes[b].loc - nodes[a].loc || nodes[a].name.localeCompare(nodes[b].name))
    place(tier)
  }
  for (const sequence of [tiers, [...tiers].reverse(), tiers, [...tiers].reverse()]) {
    for (const tier of sequence) {
      const list = byTier.get(tier)
      if (!list || list.length < 2) continue
      const key = new Map<number, number>()
      for (const n of list) {
        const others = (nbrs.get(n) ?? []).filter((m) => nodes[m].tier !== tier && pos.has(m))
        key.set(n, others.length > 0 ? others.reduce((s, m) => s + (pos.get(m) as number), 0) / others.length : (pos.get(n) as number))
      }
      const before = new Map(list.map((n, i) => [n, i]))
      list.sort((a, b) => (key.get(a) as number) - (key.get(b) as number) || (before.get(a) as number) - (before.get(b) as number))
      place(tier)
    }
  }
}

// --- layout --------------------------------------------------------------------------------------------------------

function unionBox(boxes: readonly Box[]): Box {
  let x0 = Infinity
  let y0 = Infinity
  let x1 = -Infinity
  let y1 = -Infinity
  for (const b of boxes) {
    x0 = Math.min(x0, b.x)
    y0 = Math.min(y0, b.y)
    x1 = Math.max(x1, b.x + b.w)
    y1 = Math.max(y1, b.y + b.h)
  }
  if (!Number.isFinite(x0)) return { x: 0, y: 0, w: 1, h: 1 }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
}

function pointsBox(points: readonly Pt[]): Box {
  const xs = points.map((p) => p.x)
  const ys = points.map((p) => p.y)
  const x = Math.min(...xs)
  const y = Math.min(...ys)
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y }
}

interface Placed {
  node: number
  size: Size
}

function bezier(p0: Pt, c1: Pt, c2: Pt, p1: Pt, t: number): Pt {
  const u = 1 - t
  return {
    x: u * u * u * p0.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * p1.x,
    y: u * u * u * p0.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * p1.y
  }
}

export function layoutScene(map: CodebaseMap, options: SceneOptions): Scene {
  if (options.rowLimit !== undefined) return build(map, options, options.rowLimit)
  // Try each row width and keep the one that can be shown largest in a stage of the usual shape. Narrower rows mean
  // more rows (taller) but less skew sideways; a candidate has to win by 4% to replace a wider, calmer layout.
  let best: Scene | null = null
  let bestWidth = Infinity
  for (const limit of [...ROW_LIMITS].reverse()) {
    const scene = build(map, options, limit)
    const width = fitView(scene.bounds, TARGET_ASPECT).w
    if (best === null || width < bestWidth * 0.96) {
      best = scene
      bestWidth = width
    }
  }
  return best as Scene
}

function build(map: CodebaseMap, options: SceneOptions, rowLimit: number): Scene {
  const { kx, ky } = TILTS[options.tilt]
  const P = (x: number, y: number, z: number): Pt => ({ x: round(x + z * kx), y: round(-(y + z * ky)) })
  const nodes = map.nodes

  const byTier = new Map<Tier, number[]>()
  nodes.forEach((n, i) => {
    if (n.tier === 'quality' && !options.showQuality) return
    const list = byTier.get(n.tier)
    if (list) list.push(i)
    else byTier.set(n.tier, [i])
  })
  const tiers = TIER_ORDER.filter((t) => byTier.has(t))
  orderTiers(tiers, byTier, nodes, map.edges)
  const groupOf = new Map<number, number>()
  options.groups?.forEach((g, gi) => g.nodes.forEach((n) => groupOf.set(n, gi)))
  if (groupOf.size > 0) for (const list of byTier.values()) clusterGroups(list, groupOf)

  // Flow each tier into rows no wider than ROW_LIMIT.
  const rowsByTier = new Map<Tier, Placed[][]>()
  let width = MIN_WIDTH
  for (const tier of tiers) {
    const rows: Placed[][] = []
    let row: Placed[] = []
    let rowWidth = 0
    for (const node of byTier.get(tier) as number[]) {
      const size = blockSize(nodes[node])
      if (row.length > 0 && rowWidth + GAP + size.w > rowLimit) {
        rows.push(row)
        row = []
        rowWidth = 0
      }
      rowWidth += (row.length > 0 ? GAP : 0) + size.w
      row.push({ node, size })
      width = Math.max(width, rowWidth)
    }
    if (row.length > 0) rows.push(row)
    rowsByTier.set(tier, rows)
  }

  const slabs: SceneSlab[] = []
  const blocks: SceneBlock[] = []
  const blockOfNode = nodes.map(() => -1)
  let z = 0
  for (const tier of tiers) {
    const rows = rowsByTier.get(tier) as Placed[][]
    const z0 = z
    // A row stands far enough behind the one in front that the tallest block there does not cover the face of the blocks
    // behind it: the gap grows with that height and shrinks as the tilt shows more depth.
    const rowZ: number[] = []
    rows.forEach((_, r) => {
      const gap = r === 0 ? 0 : Math.min(ROW_GAP_MAX, Math.max(ROW_GAP, (Math.max(...rows[r - 1].map((p) => p.size.h)) + ROW_CLEAR) / ky))
      rowZ.push(r === 0 ? PAD : rowZ[r - 1] + DEPTH + gap)
    })
    const z1 = z0 + rowZ[rowZ.length - 1] + DEPTH + PAD
    z = z1 + TIER_GAP
    const poly = [P(-SLAB_PAD, 0, z0), P(width + SLAB_PAD, 0, z0), P(width + SLAB_PAD, 0, z1), P(-SLAB_PAD, 0, z1)]
    const parts = rows.reduce((s, r) => s + r.length, 0)
    slabs.push({
      tier,
      poly,
      title: TIER_INFO[tier].label,
      sub: `${parts} ${parts === 1 ? 'part' : 'parts'}`,
      labelAt: P(-SLAB_PAD - 14, 0, (z0 + z1) / 2),
      parts
    })
    rows.forEach((row, r) => {
      const rowWidth = row.reduce((s, p) => s + p.size.w, 0) + GAP * (row.length - 1)
      let x = (width - rowWidth) / 2
      const bz = z0 + rowZ[r]
      for (const { node, size } of row) {
        const { w, d, h } = size
        const n = nodes[node]
        const FL = P(x, 0, bz)
        const FR = P(x + w, 0, bz)
        const FLt = P(x, h, bz)
        const FRt = P(x + w, h, bz)
        const BRt = P(x + w, h, bz + d)
        const BLt = P(x, h, bz + d)
        const BRb = P(x + w, 0, bz + d)
        const center = P(x + w / 2, h, bz + d / 2)
        const statText = blockStat(n)
        const showStat = h >= 22 && w >= 96 && statText !== ''
        blockOfNode[node] = blocks.length
        blocks.push({
          node,
          tier,
          row: r,
          x,
          z: bz,
          w,
          d,
          h,
          top: [FLt, FRt, BRt, BLt],
          front: [FL, FR, FRt, FLt],
          side: [FR, BRb, BRt, FRt],
          center,
          name: { at: center, text: fitLabel(n.name, w - 12) },
          stat: showStat ? { at: P(x + w / 2, h / 2, bz), text: fitLabel(statText, w - 12) } : null,
          pinFinding: BRt,
          pinEntry: BLt,
          box: pointsBox([FL, FR, FRt, FLt, BRt, BLt, BRb])
        })
        x += w + GAP
      }
    })
  }

  // Painter's order: the farthest row first, then left to right, so nearer and right-hand blocks cover the rest.
  const order = blocks.map((_, i) => i).sort((a, b) => blocks[b].z - blocks[a].z || blocks[a].x - blocks[b].x)

  // A floor outline around each group's blocks in a row.
  const groups: SceneGroup[] = []
  if (options.groups) {
    options.groups.forEach((g, gi) => {
      const members = blocks.map((b, i) => (groupOf.get(b.node) === gi ? i : -1)).filter((i) => i >= 0)
      if (members.length === 0) return
      const byRow = new Map<string, number[]>()
      for (const i of members) {
        const key = `${blocks[i].tier}:${blocks[i].row}`
        byRow.set(key, [...(byRow.get(key) ?? []), i])
      }
      const polys = [...byRow.values()].map((row) => {
        const x0 = Math.min(...row.map((i) => blocks[i].x)) - GROUP_PAD
        const x1 = Math.max(...row.map((i) => blocks[i].x + blocks[i].w)) + GROUP_PAD
        const z0 = blocks[row[0]].z - GROUP_PAD
        const z1 = blocks[row[0]].z + blocks[row[0]].d + GROUP_PAD
        return [P(x0, 0, z0), P(x1, 0, z0), P(x1, 0, z1), P(x0, 0, z1)]
      })
      groups.push({ id: g.id, label: g.label, polys, labelAt: polys.reduce((best, p) => (p[0].y > best.y ? p[0] : best), polys[0][0]), blocks: members })
    })
  }

  const edges = layoutEdges(map, options, blocks, blockOfNode, P)

  const bounds = unionBox([
    ...slabs.map((s) =>
      pointsBox([...s.poly, { x: s.labelAt.x - Math.max(s.title.length * TITLE_CHAR_W, s.sub.length * 6) - 4, y: s.labelAt.y - 18 }, { x: s.labelAt.x, y: s.labelAt.y + 18 }])
    ),
    ...blocks.map((b) => ({ x: b.box.x, y: b.box.y - 10, w: b.box.w, h: b.box.h + 10 })),
    ...groups.flatMap((g) => [...g.polys.map(pointsBox), { x: g.labelAt.x, y: g.labelAt.y, w: 140, h: 22 }]),
    ...edges.map((e) => pointsBox([e.label]))
  ])
  return { tilt: options.tilt, kx, ky, slabs, groups, blocks, edges, order, blockOfNode, bounds }
}

function layoutEdges(
  map: CodebaseMap,
  options: SceneOptions,
  blocks: readonly SceneBlock[],
  blockOfNode: readonly number[],
  P: (x: number, y: number, z: number) => Pt
): SceneEdge[] {
  const visible: Array<{ index: number; edge: ArchEdge }> = []
  map.edges.forEach((edge, index) => {
    if (!options.edgeKinds.has(edge.kind)) return
    if (blockOfNode[edge.from] < 0 || blockOfNode[edge.to] < 0) return
    if (options.edgeFilter && !options.edgeFilter(edge)) return
    visible.push({ index, edge })
  })
  visible.sort((a, b) => b.edge.weight - a.edge.weight || a.index - b.index)
  const kept = visible.slice(0, options.maxEdges ?? 300)

  // Edges between the same two blocks run side by side instead of on top of each other.
  const lanes = new Map<string, number[]>()
  for (const { index, edge } of kept) {
    const key = `${Math.min(edge.from, edge.to)}:${Math.max(edge.from, edge.to)}`
    const list = lanes.get(key)
    if (list) list.push(index)
    else lanes.set(key, [index])
  }

  const out: SceneEdge[] = []
  for (const { index, edge } of kept) {
    const a = blocks[blockOfNode[edge.from]]
    const b = blocks[blockOfNode[edge.to]]
    const group = lanes.get(`${Math.min(edge.from, edge.to)}:${Math.max(edge.from, edge.to)}`) as number[]
    const lane = (group.indexOf(index) - (group.length - 1) / 2) * 9

    let start: Pt
    let end: Pt
    let side = false
    if (Math.abs(b.z - a.z) < 1) {
      side = true
      const right = b.x > a.x
      start = right ? P(a.x + a.w, a.h, a.z + a.d / 2) : P(a.x, a.h, a.z + a.d / 2)
      end = right ? P(b.x, b.h, b.z + b.d / 2) : P(b.x + b.w, b.h, b.z + b.d / 2)
    } else if (b.z > a.z) {
      start = P(a.x + a.w / 2, a.h, a.z + a.d)
      end = P(b.x + b.w / 2, b.h, b.z)
    } else {
      start = P(a.x + a.w / 2, a.h, a.z)
      end = P(b.x + b.w / 2, b.h, b.z + b.d)
    }
    start = { x: round(start.x + lane), y: start.y }
    end = { x: round(end.x + lane), y: end.y }

    let c1: Pt
    let c2: Pt
    if (side) {
      const dx = end.x - start.x
      const lift = 26 + Math.abs(dx) * 0.08
      c1 = { x: start.x + dx * 0.3, y: start.y - lift }
      c2 = { x: end.x - dx * 0.3, y: end.y - lift }
    } else {
      const mid = start.y + (end.y - start.y) * 0.5
      c1 = { x: start.x, y: mid }
      c2 = { x: end.x, y: mid }
    }

    const tx = end.x - c2.x
    const ty = end.y - c2.y
    const len = Math.hypot(tx, ty) || 1
    const ux = tx / len
    const uy = ty / len
    const back = { x: end.x - ux * 9, y: end.y - uy * 9 }
    const head = [end, { x: round(back.x - uy * 4), y: round(back.y + ux * 4) }, { x: round(back.x + uy * 4), y: round(back.y - ux * 4) }]
    const r = (p: Pt): string => `${round(p.x)} ${round(p.y)}`
    out.push({
      edge: index,
      from: edge.from,
      to: edge.to,
      d: `M${r(start)}C${r(c1)} ${r(c2)} ${r(end)}`,
      head,
      label: bezier(start, c1, c2, end, 0.5),
      width: round(clamp(1 + Math.log2(Math.max(1, edge.weight)) * 0.6, 1.2, 4.5))
    })
  }
  return out
}

// --- reachability --------------------------------------------------------------------------------------------------

export type ReachDirection = 'down' | 'up' | 'both'

/** The parts that a part reaches, the parts that reach it, or both. Test edges are left out unless asked for. */
export function reach(
  map: CodebaseMap,
  start: number,
  direction: ReachDirection = 'down',
  kinds: ReadonlySet<EdgeKind> = new Set(EVERYTHING)
): { nodes: Set<number>; edges: Set<number> } {
  const out = map.nodes.map((): number[] => [])
  const inc = map.nodes.map((): number[] => [])
  map.edges.forEach((e, i) => {
    if (!kinds.has(e.kind)) return
    out[e.from].push(i)
    inc[e.to].push(i)
  })
  const nodes = new Set<number>([start])
  const edges = new Set<number>()
  if (direction !== 'up') {
    const down = reachable(start, (v) => out[v].map((i) => map.edges[i].to))
    for (const n of down) nodes.add(n)
    for (const n of down) for (const i of out[n]) edges.add(i)
  }
  if (direction !== 'down') {
    const up = reachable(start, (v) => inc[v].map((i) => map.edges[i].from))
    for (const n of up) nodes.add(n)
    for (const n of up) for (const i of inc[n]) edges.add(i)
  }
  return { nodes, edges }
}

/** The given parts and the connections that run between two of them: the picture of "just these parts". */
export function induced(map: CodebaseMap, nodes: ReadonlySet<number>): { nodes: ReadonlySet<number>; edges: ReadonlySet<number> } {
  const edges = new Set<number>()
  map.edges.forEach((e, i) => {
    if (nodes.has(e.from) && nodes.has(e.to)) edges.add(i)
  })
  return { nodes, edges }
}

// --- keyboard navigation -------------------------------------------------------------------------------------------

export type NavDirection = 'left' | 'right' | 'back' | 'front'

/**
 * The block to move to from `from` with the arrow keys: left and right stay in the same row, back and front go to the
 * nearest block in the next row or tier, preferring the one that sits closest across. Returns -1 at an edge.
 */
export function neighborBlock(scene: Scene, from: number, direction: NavDirection): number {
  const here = scene.blocks[from]
  if (!here) return -1
  const mid = here.x + here.w / 2
  let best = -1
  let bestScore = Infinity
  scene.blocks.forEach((b, i) => {
    if (i === from) return
    const sameRow = Math.abs(b.z - here.z) < 1
    let score: number
    if (direction === 'left' || direction === 'right') {
      if (!sameRow) return
      const gap = direction === 'right' ? b.x - here.x : here.x - b.x
      if (gap <= 0) return
      score = gap
    } else {
      const ahead = direction === 'back' ? b.z - here.z : here.z - b.z
      if (ahead <= 0) return
      score = ahead * 1000 + Math.abs(b.x + b.w / 2 - mid)
    }
    if (score < bestScore) {
      bestScore = score
      best = i
    }
  })
  return best
}

// --- camera --------------------------------------------------------------------------------------------------------

/** The visible rectangle of the scene, in scene units. This is the SVG `viewBox`. */
export type View = Box

/** `below` is extra room under the scene, in scene units, for controls that float over the bottom of the stage. */
export function fitView(bounds: Box, aspect: number, margin = 28, below = 0): View {
  const w0 = bounds.w + margin * 2
  const h0 = bounds.h + margin * 2 + below
  let w = w0
  let h = h0
  if (w / h < aspect) w = h * aspect
  else h = w / aspect
  return { x: bounds.x - margin - (w - w0) / 2, y: bounds.y - margin - (h - h0) / 2, w, h }
}

/** Zooms by `factor` (above 1 zooms in) keeping the scene point `at` under the same screen position. */
export function zoomAt(view: View, factor: number, at: Pt, limits: { minW: number; maxW: number }): View {
  const w = clamp(view.w / factor, limits.minW, limits.maxW)
  const k = w / view.w
  return { x: at.x - (at.x - view.x) * k, y: at.y - (at.y - view.y) * k, w, h: view.h * k }
}

export function panBy(view: View, dx: number, dy: number): View {
  return { ...view, x: view.x + dx, y: view.y + dy }
}

/** Moves the view so `box` is centred, leaving the zoom alone unless the box does not fit. */
export function focusView(view: View, box: Box): View {
  const k = Math.max(1, (box.w * 1.6) / view.w, (box.h * 1.6) / view.h)
  const w = view.w * k
  const h = view.h * k
  return { x: box.x + box.w / 2 - w / 2, y: box.y + box.h / 2 - h / 2, w, h }
}
