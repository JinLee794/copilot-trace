// Observations about the shape of the code. A finding is something worth a look, stated with the lines that back it and
// labelled as derived (a count or a resolved import) or heuristic (a reading of what the facts probably mean). There is
// no score and no ranking by risk: the product does not claim that a structure is unsafe, only that it is unusual
// enough to check.
import { cycles, cyclePath } from './graph'
import { LIMITS, TIER_INFO, type ArchEdge, type ArchFile, type ArchInterface, type ArchNode, type Evidence, type Finding, type FindingKind, type Tier } from './types'

export interface UnresolvedImport {
  file: number
  line: number
  spec: string
  text: string
}

export interface FindingContext {
  nodes: ArchNode[]
  /** Edges gain the indices of the findings that name them. */
  edges: ArchEdge[]
  files: ArchFile[]
  /** Importer → imported file indices, value imports only (type-only imports ship no code and cannot form a runtime cycle). */
  valueImports: number[][]
  unresolved: UnresolvedImport[]
  entryPaths: ReadonlySet<string>
  interfaces: ArchInterface[]
  infraFindings: ReadonlyArray<{ message: string; path: string; line: number }>
  /** Languages whose file-level imports are resolved, so "nothing imports this file" means something. */
  fileLevelLangs: ReadonlySet<string>
  /** Whether the repository has any test file at all. */
  hasTests: boolean
}

/** Tiers a dependency may not point at from a deeper layer. Services importing bridge code is normal bootstrapping and is not flagged. */
const UPWARD = new Set<Tier>(['interface'])

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`

function sample(evidence: readonly Evidence[]): Evidence[] {
  const seen = new Set<string>()
  const out: Evidence[] = []
  for (const e of evidence) {
    const key = `${e.path}:${e.line}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(e)
    if (out.length >= LIMITS.maxEvidence) break
  }
  return out
}

export function buildFindings(ctx: FindingContext): Finding[] {
  const out: Finding[] = []
  const add = (f: Omit<Finding, 'id'>): Finding => {
    const finding: Finding = { ...f, id: `f${out.length}`, evidence: sample(f.evidence) }
    out.push(finding)
    for (const e of finding.edges) ctx.edges[e].findings.push(out.length - 1)
    return finding
  }
  const nodeName = (i: number): string => ctx.nodes[i].name
  const edgeIndex = new Map<string, number>()
  ctx.edges.forEach((e, i) => edgeIndex.set(`${e.from}>${e.to}>${e.kind}`, i))

  componentCycles(ctx, add, nodeName, edgeIndex)
  fileCycles(ctx, add)
  layering(ctx, add, nodeName)
  runtimes(ctx, add, nodeName)
  unresolvedImports(ctx, add)
  boundaries(ctx, add)
  hotspots(ctx, add)
  untested(ctx, add)
  unreferenced(ctx, add)
  for (const f of ctx.infraFindings) {
    add({ kind: 'infra-ref', level: 'warn', title: f.message, detail: 'A reference in an infrastructure file points at something that is not in this repository snapshot.', provenance: 'derived', nodes: [], edges: [], files: [], evidence: [{ path: f.path, line: f.line, text: f.message, role: 'infra' }] })
  }
  return out
}

type Add = (f: Omit<Finding, 'id'>) => Finding

/** A folder and one inside it are one piece of the tree: the parent's own files importing a subfolder, and the subfolder importing a shared file above it, is normal. */
function nested(a: ArchNode, b: ArchNode): boolean {
  if (a.dir === undefined || b.dir === undefined || a.dir === b.dir) return false
  return a.dir === '' || b.dir === '' || a.dir.startsWith(b.dir + '/') || b.dir.startsWith(a.dir + '/')
}

/** Import edges between parts that count toward a part cycle: not tests, and not between a folder and its own subfolder. */
function partImports(ctx: FindingContext): number[][] {
  const adjacency: number[][] = ctx.nodes.map(() => [])
  for (const e of ctx.edges) {
    if (e.kind !== 'import' || e.typeOnly) continue
    if (ctx.nodes[e.from].tier === 'quality' || ctx.nodes[e.to].tier === 'quality') continue
    if (nested(ctx.nodes[e.from], ctx.nodes[e.to])) continue
    adjacency[e.from].push(e.to)
  }
  return adjacency
}

function componentCycles(ctx: FindingContext, add: Add, nodeName: (i: number) => string, edgeIndex: Map<string, number>): void {
  const adjacency = partImports(ctx)
  for (const members of cycles(adjacency)) {
    const path = cyclePath(adjacency, members)
    const loop = [...path, path[0]]
    const edges: number[] = []
    const evidence: Evidence[] = []
    for (let i = 0; i < loop.length - 1; i++) {
      const index = edgeIndex.get(`${loop[i]}>${loop[i + 1]}>import`)
      if (index === undefined) continue
      edges.push(index)
      evidence.push(...ctx.edges[index].evidence.slice(0, 2))
    }
    add({
      kind: 'cycle',
      level: 'warn',
      title: members.length === 1 ? `${nodeName(members[0])} imports itself through another folder` : `${plural(members.length, 'part')} import each other`,
      detail: `${loop.map(nodeName).join(' → ')}. Parts that import each other cannot be understood, tested or replaced one at a time.`,
      provenance: 'derived',
      nodes: members,
      edges,
      files: [],
      evidence
    })
  }
}

function fileCycles(ctx: FindingContext, add: Add): void {
  const together = new Map<number, number>()
  cycles(partImports(ctx)).forEach((members, i) => members.forEach((n) => together.set(n, i)))
  const groups = cycles(ctx.valueImports).filter((members) => {
    const nodes = new Set(members.map((f) => ctx.files[f].node))
    if (nodes.has(-1) || [...nodes].some((n) => ctx.nodes[n].tier === 'quality')) return false
    if (nodes.size === 1) return true
    // A loop across parts is already reported as a part cycle when those parts import each other both ways. What is left
    // is a loop between a folder and its subfolders, which no part cycle covers.
    const ids = new Set([...nodes].map((n) => together.get(n)))
    return !(ids.size === 1 && !ids.has(undefined))
  })
  groups.sort((a, b) => b.length - a.length)
  for (const members of groups.slice(0, 8)) {
    const nodes = [...new Set(members.map((f) => ctx.files[f].node))]
    const path = cyclePath(ctx.valueImports, members)
    const loop = [...path, path[0]]
    const evidence: Evidence[] = loop.slice(0, -1).map((f, i) => ({ path: ctx.files[f].path, line: 0, text: `imports ${ctx.files[loop[i + 1]].path}`, role: 'import' }))
    const where = nodes.length === 1 ? `inside ${ctx.nodes[nodes[0]].name}` : `across ${nodes.map((n) => ctx.nodes[n].name).join(' and ')}`
    add({
      kind: 'cycle',
      level: 'info',
      title: `${plural(members.length, 'file')} import each other ${where}`,
      detail: `${loop.map((f) => ctx.files[f].path.split('/').pop()).join(' → ')}. Loops inside one part, or between a folder and its subfolders, are common and often harmless, but they make load order matter.`,
      provenance: 'derived',
      nodes,
      edges: [],
      files: members.slice(0, 12),
      evidence
    })
  }
}

function layering(ctx: FindingContext, add: Add, nodeName: (i: number) => string): void {
  ctx.edges.forEach((e, index) => {
    if (e.kind !== 'import' || e.typeOnly) return
    const from = ctx.nodes[e.from]
    const to = ctx.nodes[e.to]
    if (from.kind !== 'component' || to.kind !== 'component') return
    if (from.tierConfidence === 'low' || to.tierConfidence === 'low') return
    const backwards = (UPWARD.has(to.tier) && from.tier !== 'interface' && from.tier !== 'quality') || (from.tier === 'shared' && (to.tier === 'services' || to.tier === 'bridge'))
    if (!backwards) return
    // A folder name alone puts a part at medium confidence. Two such guesses are not enough to call something a break.
    const sure = from.tierConfidence === 'high' || to.tierConfidence === 'high'
    add({
      kind: 'layer',
      level: sure ? 'warn' : 'info',
      title: `${nodeName(e.from)} (${TIER_INFO[from.tier].label}) imports ${nodeName(e.to)} (${TIER_INFO[to.tier].label})`,
      detail: 'Dependencies usually run from the front of the stack toward the back. This one runs the other way. Tiers are inferred from folder names, imports and structure, so check that they fit before acting on this.',
      provenance: 'heuristic',
      nodes: [e.from, e.to],
      edges: [index],
      files: [],
      evidence: e.evidence
    })
  })
}

function runtimes(ctx: FindingContext, add: Add, nodeName: (i: number) => string): void {
  ctx.edges.forEach((e, index) => {
    if (e.kind !== 'import' || e.typeOnly) return
    const from = ctx.nodes[e.from]
    const to = ctx.nodes[e.to]
    if (!from.runtime || !to.runtime || from.runtime === 'mixed' || to.runtime === 'mixed' || from.runtime === to.runtime) return
    const word = (r: string): string => (r === 'browser' ? 'browser' : 'Node')
    add({
      kind: 'runtime',
      level: 'warn',
      title: `${word(from.runtime)} code in ${nodeName(e.from)} imports ${word(to.runtime)} code in ${nodeName(e.to)}`,
      detail: 'Code that runs in a browser cannot use Node APIs, and the other way round. Importing across that line usually fails at build or run time unless the import is only types. Runtimes are read from imports and API use, so this is a heuristic.',
      provenance: 'heuristic',
      nodes: [e.from, e.to],
      edges: [index],
      files: [],
      evidence: e.evidence
    })
  })
}

function unresolvedImports(ctx: FindingContext, add: Add): void {
  const byNode = new Map<number, UnresolvedImport[]>()
  for (const u of ctx.unresolved) {
    const node = ctx.files[u.file].node
    const list = byNode.get(node)
    if (list) list.push(u)
    else byNode.set(node, [u])
  }
  for (const [node, list] of [...byNode].sort((a, b) => b[1].length - a[1].length)) {
    const where = node >= 0 ? ctx.nodes[node].name : 'the repository'
    add({
      kind: 'unresolved',
      level: 'warn',
      title: `${plural(list.length, 'import')} in ${where} point at files that are not there`,
      detail: 'These relative imports did not match any file in this snapshot. A file may have been moved, deleted, or be generated at build time.',
      provenance: 'derived',
      nodes: node >= 0 ? [node] : [],
      edges: [],
      files: [...new Set(list.map((u) => u.file))].slice(0, 12),
      evidence: list.map((u) => ({ path: ctx.files[u.file].path, line: u.line, text: u.text, role: 'import' }))
    })
  }
}

function boundaries(ctx: FindingContext, add: Add): void {
  const channels = ctx.interfaces.filter((i) => i.kind === 'ipc' && i.status === 'no-provider')
  for (const i of channels.slice(0, 20)) {
    add({
      kind: 'no-provider',
      level: 'warn',
      title: `IPC channel ${i.name} is sent but nothing receives it`,
      detail: 'No handler for this channel was found in the repository. A channel built at run time would not show up here, so this is an absence in what was read, not proof that nothing handles it.',
      provenance: 'heuristic',
      nodes: i.consumerNodes,
      edges: [],
      files: [],
      evidence: i.consumers
    })
  }
  const calls = ctx.interfaces.filter((i) => i.kind === 'http' && i.status === 'no-provider')
  if (calls.length > 0) {
    add({
      kind: 'no-provider',
      level: 'info',
      title: `${plural(calls.length, 'request')} to paths no route here serves`,
      detail: 'They may reach another service, a proxy, or a route the analysis could not read. Absolute URLs to other hosts are not counted.',
      provenance: 'heuristic',
      nodes: [...new Set(calls.flatMap((c) => c.consumerNodes))],
      edges: [],
      files: [],
      evidence: calls.flatMap((c) => c.consumers.slice(0, 1))
    })
  }
  const unused = ctx.interfaces.filter((i) => (i.kind === 'http' || i.kind === 'ipc') && i.status === 'no-consumer')
  for (const kind of ['ipc', 'http'] as const) {
    const list = unused.filter((i) => i.kind === kind)
    if (list.length === 0) continue
    add({
      kind: 'no-consumer',
      level: 'info',
      title: kind === 'ipc' ? `${plural(list.length, 'IPC channel')} handled but never sent from this repository` : `${plural(list.length, 'HTTP route')} that nothing in this repository calls`,
      detail: kind === 'ipc' ? 'Another process, a test, or a name built at run time may send them.' : 'Browsers, other services, tests and scripts outside this repository may call them.',
      provenance: 'heuristic',
      nodes: [...new Set(list.flatMap((c) => c.providerNodes))],
      edges: [],
      files: [],
      evidence: list.flatMap((c) => c.providers.slice(0, 1))
    })
  }
}

function hotspots(ctx: FindingContext, add: Add): void {
  const byNode = new Map<number, number[]>()
  ctx.files.forEach((f, i) => {
    if (f.role !== 'source' || f.node < 0 || ctx.nodes[f.node].tier === 'quality') return
    if (f.loc >= 700 || (f.loc >= 400 && f.fanIn >= 8)) {
      const list = byNode.get(f.node)
      if (list) list.push(i)
      else byNode.set(f.node, [i])
    }
  })
  for (const [node, list] of byNode) {
    list.sort((a, b) => ctx.files[b].loc * (1 + ctx.files[b].fanIn) - ctx.files[a].loc * (1 + ctx.files[a].fanIn))
    add({
      kind: 'hotspot',
      level: 'info',
      title: `${plural(list.length, 'large file')} in ${ctx.nodes[node].name}`,
      detail: 'Large files that other files lean on are expensive to change. Counted as 700 or more lines, or 400 or more lines imported by at least 8 files.',
      provenance: 'derived',
      nodes: [node],
      edges: [],
      files: list.slice(0, 8),
      evidence: list.slice(0, 5).map((i) => ({ path: ctx.files[i].path, line: 0, text: `${ctx.files[i].loc} lines, imported by ${plural(ctx.files[i].fanIn, 'file')}`, role: 'size' }))
    })
  }
}

function untested(ctx: FindingContext, add: Add): void {
  if (!ctx.hasTests) {
    add({
      kind: 'untested',
      level: 'info',
      title: 'No test files found',
      detail: 'Nothing in this snapshot looks like a test. Tests kept outside the repository are not visible here.',
      provenance: 'heuristic',
      nodes: [],
      edges: [],
      files: [],
      evidence: []
    })
    return
  }
  const bare = ctx.nodes
    .map((n, i) => ({ n, i }))
    .filter(({ n }) => n.kind === 'component' && n.tier !== 'quality' && n.testFiles === 0 && (n.files >= 3 || n.loc >= 300))
  if (bare.length === 0) return
  add({
    kind: 'untested',
    level: 'info',
    title: `${plural(bare.length, 'part')} that no test file imports`,
    detail: `${bare.map(({ n }) => n.name).join(', ')}. Tests may exercise them indirectly, through the running app, or in a language this analysis does not read.`,
    provenance: 'heuristic',
    nodes: bare.map(({ i }) => i),
    edges: [],
    files: [],
    evidence: []
  })
}

function unreferenced(ctx: FindingContext, add: Add): void {
  const byNode = new Map<number, number[]>()
  const totals = new Map<number, number>()
  ctx.files.forEach((f, i) => {
    if (f.role !== 'source' || f.node < 0 || !ctx.fileLevelLangs.has(f.lang)) return
    totals.set(f.node, (totals.get(f.node) ?? 0) + 1)
    const name = f.path.split('/').pop() ?? ''
    if (f.fanIn > 0 || ctx.entryPaths.has(f.path) || /\.d\.ts$/.test(name) || /^(?:index|main|mod|__init__|__main__|app|program)\./i.test(name)) return
    const list = byNode.get(f.node)
    if (list) list.push(i)
    else byNode.set(f.node, [i])
  })
  for (const [node, list] of byNode) {
    const total = totals.get(node) ?? 0
    // When most of a folder is unreferenced the framework probably loads it by convention (pages, routes, plugins).
    if (list.length === 0 || (total >= 8 && list.length / total >= 0.5)) continue
    if (ctx.nodes[node].tier === 'quality') continue
    add({
      kind: 'unreferenced',
      level: 'info',
      title: `${plural(list.length, 'file')} in ${ctx.nodes[node].name} that no other file imports`,
      detail: 'They may be unused, or loaded in a way imports cannot show: by a framework convention, a config file, a script, or a dynamic name.',
      provenance: 'heuristic',
      nodes: [node],
      edges: [],
      files: list.slice(0, 12),
      evidence: list.slice(0, 6).map((i) => ({ path: ctx.files[i].path, line: 0, text: `${ctx.files[i].loc} lines`, role: 'file' }))
    })
  }
}

export const FINDING_LABEL: Record<FindingKind, string> = {
  cycle: 'Import cycle',
  layer: 'Dependency direction',
  runtime: 'Runtime boundary',
  unresolved: 'Missing import target',
  hotspot: 'Large file',
  untested: 'No tests reach it',
  unreferenced: 'Not imported',
  'no-provider': 'Nothing answers',
  'no-consumer': 'Nothing calls it',
  'infra-ref': 'Broken infra reference'
}
