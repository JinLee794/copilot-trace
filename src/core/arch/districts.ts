// Districts: parts that sit in one folder, folded into a single block so a big repository stays readable. A district is
// found from the folders the parts live in (nothing is guessed), and folding is a derived view: `foldMap` returns a
// CodebaseMap whose nodes are the districts and the parts that were left alone, plus the maps back to the original, so
// the scene, the findings, the entry points and the session overlay can all be drawn from one list of blocks and still
// be traced to the real parts.
import { compact } from './scene'
import { LIMITS, type ArchEdge, type ArchNode, type CodebaseMap, type EntryPoint, type Finding, type InfraKind, type Provenance, type Tier } from './types'
import type { Activity, Overlay } from './overlay'

export interface District {
  /** Stable for one map: `d:<tier>:<folder>`. */
  id: string
  /** The folder's own name, or the last two when another district has the same one. */
  name: string
  /** Repo-relative folder the parts are in. */
  path: string
  tier: Tier
  /** Indices into `CodebaseMap.nodes`, in map order. */
  nodes: number[]
}

/** The picture is crowded above this many blocks; below it nothing needs folding. */
export const FOLD_ABOVE = 24

/** Folders that only organise: a district is never named for one. */
const GENERIC = new Set(['src', 'source', 'sources', 'packages', 'apps', 'projects', 'modules', 'internal'])

const segmentsOf = (path: string): string[] => (path === '' ? [] : path.split('/'))
const dirnameOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf('/')))
const named = (path: string): string[] => segmentsOf(path).filter((s) => !GENERIC.has(s.toLowerCase()))

/** The folder a part lives in: its directory for code, where the declaring file is for infrastructure. Externals have none. */
function folderOf(n: ArchNode): string | null {
  if (n.kind === 'component') return n.dir ?? null
  if (n.kind === 'infra') return n.dir === undefined ? null : dirnameOf(n.dir)
  return null
}

/** The folder and every folder above it, nearest first, without the repository root. */
function folders(path: string): string[] {
  const out: string[] = []
  for (let p = path; p !== ''; p = dirnameOf(p)) out.push(p)
  return out
}

export function findDistricts(map: CodebaseMap): District[] {
  const byTier = new Map<Tier, Array<{ node: number; folder: string }>>()
  map.nodes.forEach((n, node) => {
    const folder = folderOf(n)
    if (folder === null) return
    const list = byTier.get(n.tier)
    if (list) list.push({ node, folder })
    else byTier.set(n.tier, [{ node, folder }])
  })

  const found: Array<{ tier: Tier; path: string; nodes: number[] }> = []
  for (const [tier, parts] of byTier) {
    const candidates = new Set<string>()
    for (const p of parts) for (const f of folders(p.folder)) if (named(f).length > 0) candidates.add(f)
    // The deepest folders go first, so a folder takes only what a deeper one has not already claimed.
    const order = [...candidates].sort((a, b) => segmentsOf(b).length - segmentsOf(a).length || a.localeCompare(b))
    const taken = new Set<number>()
    for (const path of order) {
      const inside = parts.filter((p) => !taken.has(p.node) && (p.folder === path || p.folder.startsWith(path + '/')))
      if (inside.length < 2) continue
      for (const p of inside) taken.add(p.node)
      found.push({ tier, path, nodes: inside.map((p) => p.node).sort((a, b) => a - b) })
    }
  }

  const base = (path: string, take: number): string => {
    const own = named(path)
    return (own.length === 0 ? segmentsOf(path) : own).slice(-take).join('/')
  }
  const count = new Map<string, number>()
  for (const d of found) count.set(base(d.path, 1), (count.get(base(d.path, 1)) ?? 0) + 1)
  return found
    .map((d): District => ({
      id: `d:${d.tier}:${d.path}`,
      name: (count.get(base(d.path, 1)) ?? 0) > 1 ? base(d.path, 2) : base(d.path, 1),
      path: d.path,
      tier: d.tier,
      nodes: d.nodes
    }))
    .sort((a, b) => a.nodes[0] - b.nodes[0])
}

/** True when the map has more blocks than is comfortable and there is something to fold. */
export function crowded(map: CodebaseMap, districts: readonly District[]): boolean {
  return districts.length > 0 && map.nodes.filter((n) => n.tier !== 'quality').length > FOLD_ABOVE
}

// --- folding -------------------------------------------------------------------------------------------------------

export interface Fold {
  /** The map to draw: districts stand in for the parts inside them. Its `files` still describe the original parts. */
  map: CodebaseMap
  /** View node of each original node. */
  of: number[]
  /** Original nodes behind each view node. */
  members: number[][]
  /** Index into the districts given to `foldMap` for each view node that is a folded district, else -1. */
  district: number[]
  /** View edge of each original edge, or -1 for one that stays inside a district. */
  edgeOf: number[]
  /** Original edges behind each view edge. */
  edgeSources: number[][]
}

const CONFIDENCE: Record<ArchNode['tierConfidence'], number> = { low: 0, medium: 1, high: 2 }
const PROVENANCE: Record<Provenance, number> = { recorded: 0, derived: 1, heuristic: 2 }
const INFRA_WORD: Record<InfraKind, string> = {
  workflow: 'workflows', pipeline: 'pipelines', dockerfile: 'Dockerfiles', compose: 'compose files', kubernetes: 'manifests', terraform: 'modules',
  bicep: 'templates', helm: 'charts', serverless: 'functions', platform: 'configs'
}

const unique = (list: Iterable<number>): number[] => [...new Set(list)]

function mergeNodes(map: CodebaseMap, district: District, members: ArchNode[]): ArchNode {
  const infra = members[0].kind === 'infra'
  const files = members.reduce((s, n) => s + n.files, 0)
  const loc = members.reduce((s, n) => s + n.loc, 0)
  const kinds = new Set(members.map((n) => n.infraKind))
  const subtitle = infra
    ? kinds.size === 1 && members[0].infraKind ? `${members.length} ${INFRA_WORD[members[0].infraKind]}` : `${members.length} items`
    : `${members.length} parts · ${files} files · ${compact(loc)} lines`
  const langs = new Map<string, number>()
  for (const n of members) n.langs.forEach((l, k) => langs.set(l, (langs.get(l) ?? 0) + n.loc / (k + 1)))
  const packages = new Map<string, number>()
  for (const n of members) for (const p of n.packages) packages.set(p.name, (packages.get(p.name) ?? 0) + p.files)
  const runtimes = new Set(members.map((n) => n.runtime).filter((r): r is NonNullable<typeof r> => r !== undefined))
  const tested = members.map((n) => n.testFiles).filter((t): t is number => t !== null)
  const merged: ArchNode = {
    id: district.id,
    kind: infra ? 'infra' : 'component',
    name: district.name,
    subtitle,
    tier: district.tier,
    tierConfidence: members.reduce((low, n) => (CONFIDENCE[n.tierConfidence] < CONFIDENCE[low] ? n.tierConfidence : low), members[0].tierConfidence),
    tierWhy: [`${members.length} parts in ${district.path}`],
    dir: district.path,
    files,
    loc,
    langs: [...langs].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([l]) => l),
    fileIds: members
      .flatMap((n) => n.fileIds)
      .sort((a, b) => (map.files[b]?.loc ?? 0) - (map.files[a]?.loc ?? 0))
      .slice(0, LIMITS.maxFilesPerNode),
    packages: [...packages].map(([name, count]) => ({ name, files: count })).sort((a, b) => b.files - a.files || a.name.localeCompare(b.name)).slice(0, 8),
    detail: [],
    entryIds: unique(members.flatMap((n) => n.entryIds)).sort((a, b) => a - b),
    fanIn: 0,
    fanOut: 0,
    testFiles: tested.length === 0 ? null : tested.reduce((s, t) => s + t, 0),
    parts: members.length
  }
  if (infra && members[0].infraKind && kinds.size === 1) merged.infraKind = members[0].infraKind
  if (runtimes.size > 0) merged.runtime = runtimes.size === 1 ? [...runtimes][0] : 'mixed'
  return merged
}

/** Folds every district that is not in `open`. With nothing to fold the result is the map itself. */
export function foldMap(map: CodebaseMap, districts: readonly District[], open: ReadonlySet<string>): Fold {
  const folded = new Map<number, number>()
  districts.forEach((d, i) => {
    if (open.has(d.id)) return
    for (const n of d.nodes) folded.set(n, i)
  })
  if (folded.size === 0) {
    return {
      map,
      of: map.nodes.map((_, i) => i),
      members: map.nodes.map((_, i) => [i]),
      district: map.nodes.map(() => -1),
      edgeOf: map.edges.map((_, i) => i),
      edgeSources: map.edges.map((_, i) => [i])
    }
  }

  const nodes: ArchNode[] = []
  const of: number[] = map.nodes.map(() => -1)
  const members: number[][] = []
  const districtOfView: number[] = []
  const made = new Map<number, number>()
  map.nodes.forEach((n, i) => {
    const d = folded.get(i)
    if (d === undefined) {
      of[i] = nodes.length
      members.push([i])
      districtOfView.push(-1)
      nodes.push(n)
      return
    }
    let view = made.get(d)
    if (view === undefined) {
      view = nodes.length
      made.set(d, view)
      members.push([])
      districtOfView.push(d)
      nodes.push(n)
    }
    of[i] = view
    members[view].push(i)
  })
  for (const [d, view] of made) nodes[view] = mergeNodes(map, districts[d], members[view].map((i) => map.nodes[i]))

  const edges: ArchEdge[] = []
  const edgeSources: number[][] = []
  const edgeOf: number[] = map.edges.map(() => -1)
  const slot = new Map<string, number>()
  map.edges.forEach((e, i) => {
    const from = of[e.from]
    const to = of[e.to]
    if (from === to) return
    const key = `${from}>${to}:${e.kind}`
    const at = slot.get(key)
    if (at === undefined) {
      slot.set(key, edges.length)
      edgeOf[i] = edges.length
      edgeSources.push([i])
      edges.push({ ...e, from, to })
      return
    }
    const into = edges[at]
    edgeOf[i] = at
    edgeSources[at].push(i)
    into.weight += e.weight
    into.labels = [...new Set([...into.labels, ...e.labels])].slice(0, 8)
    into.evidence = [...into.evidence, ...e.evidence].slice(0, LIMITS.maxEvidence)
    into.findings = unique([...into.findings, ...e.findings])
    if (PROVENANCE[e.provenance] > PROVENANCE[into.provenance]) into.provenance = e.provenance
    if (!e.typeOnly) delete into.typeOnly
  })
  for (const [key, at] of slot) {
    // An aggregate gets its own id; a single connection keeps the one it had.
    if (edgeSources[at].length > 1) edges[at].id = `${nodes[edges[at].from].id}>${nodes[edges[at].to].id}:${key.slice(key.lastIndexOf(':') + 1)}`
  }

  // A district is imported by the parts outside it that import any of its parts; a part keeps the count it had.
  const ins = nodes.map(() => new Set<number>())
  const outs = nodes.map(() => new Set<number>())
  map.edges.forEach((e) => {
    if (e.kind !== 'import' || of[e.from] === of[e.to]) return
    ins[of[e.to]].add(e.from)
    outs[of[e.from]].add(e.to)
  })
  const sized = nodes.map((n, i) => (districtOfView[i] >= 0 && n.kind === 'component' ? { ...n, fanIn: ins[i].size, fanOut: outs[i].size } : n))

  const findings: Finding[] = map.findings.map((f) => ({
    ...f,
    nodes: unique(f.nodes.map((n) => of[n])),
    edges: unique(f.edges.map((e) => edgeOf[e]).filter((e) => e >= 0))
  }))
  const entries: EntryPoint[] = map.entries.map((e) => (e.node >= 0 ? { ...e, node: of[e.node] } : e))
  const interfaces = map.interfaces.map((i) => ({ ...i, providerNodes: unique(i.providerNodes.map((n) => of[n])), consumerNodes: unique(i.consumerNodes.map((n) => of[n])) }))

  return { map: { ...map, nodes: sized, edges, findings, entries, interfaces }, of, members, district: districtOfView, edgeOf, edgeSources }
}

/** The session overlay of the original parts, added up for the folded blocks. */
export function foldOverlay(overlay: Overlay, fold: Fold): Overlay {
  const nodes = fold.members.map((from): Activity => {
    const sum: Activity = { reads: 0, edits: 0, failures: 0, touchedFiles: 0, changedFiles: 0, added: 0, removed: 0 }
    for (const i of from) {
      const a = overlay.nodes[i]
      if (!a) continue
      sum.reads += a.reads
      sum.edits += a.edits
      sum.failures += a.failures
      sum.touchedFiles += a.touchedFiles
      sum.changedFiles += a.changedFiles
      sum.added += a.added
      sum.removed += a.removed
    }
    return sum
  })
  return { ...overlay, nodes }
}
