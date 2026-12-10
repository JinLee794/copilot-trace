// The analyzer: repository files in, a CodebaseMap out. Pure and deterministic, so it runs in a worker thread, the
// main process or a test the same way. The steps, in order: read what each file is and imports; group source files into
// components; resolve imports into file and component edges; read boundaries (HTTP, IPC, exposed objects) and infra;
// place each component on a tier; then derive entry points and findings.
import { createResolver, extractImports, type ImportRef, type Resolution } from './imports'
import { techForHost, techForImage, techForPackage, type Tech } from './catalog'
import { detectEntries, type EntryDraft } from './entries'
import { groupFiles, type Group } from './components'
import { buildFindings, type UnresolvedImport } from './findings'
import { detectInfra, type InfraAsset } from './infra'
import { countLoc, fileRole, isIgnoredPath, LANGS, langOf, lineStarts } from './inventory'
import { collectConstants, detectSignals, matchHttp, normalizePath, type ChannelHit, type FileSignals, type NamedHit } from './signals'
import { classifyTier } from './tiers'
import { redactText } from '../sanitize'
import { basename, dirname } from '../paths'
import {
  LIMITS,
  TIER_ORDER,
  type AnalyzeInput,
  type ArchEdge,
  type ArchFile,
  type ArchInterface,
  type ArchNode,
  type CodebaseMap,
  type EdgeKind,
  type EntryKind,
  type EntryPoint,
  type Evidence,
  type ExternalCategory,
  type FileRole,
  type InputFile,
  type LangStat,
  type Provenance,
  type Runtime,
  type Tier
} from './types'

const SIGNAL_LANGS = new Set(['ts', 'js', 'vue', 'svelte', 'py', 'go', 'cs', 'java', 'kt', 'rs', 'rb', 'php'])
/** Languages whose imports name files, so "no file imports this one" is a meaningful statement. */
const FILE_LEVEL_LANGS = new Set(['ts', 'js', 'vue', 'svelte', 'py', 'rb', 'php'])

interface Rec {
  file: InputFile
  lang: string
  role: 'source' | 'test'
  loc: number
  /** Position in `recs`, which is also the index in `CodebaseMap.files`. */
  index: number
  node: number
  refs: ImportRef[]
  res: Resolution[]
  signals: FileSignals | null
  starts: number[] | null
}

const EXTERNAL_LABEL: Record<ExternalCategory, string> = {
  database: 'Database',
  cache: 'Cache',
  queue: 'Queue or events',
  storage: 'Storage',
  api: 'External API',
  ai: 'AI service',
  auth: 'Identity',
  observability: 'Monitoring',
  search: 'Search'
}

const compact = (n: number): string => (n >= 10_000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n))
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`

function clean(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return redactText(flat.length > LIMITS.maxEvidenceChars ? flat.slice(0, LIMITS.maxEvidenceChars - 1) + '…' : flat)
}

function lineText(rec: Rec, line: number): string {
  const text = rec.file.text
  if (text === null || line < 1) return ''
  const starts = (rec.starts ??= lineStarts(text))
  const from = starts[line - 1]
  if (from === undefined) return ''
  return clean(text.slice(from, starts[line] ?? text.length))
}

/** Accumulates links between two nodes into one edge, keeping a few labels and sample lines. */
class EdgeBook {
  readonly list: ArchEdge[] = []
  private readonly byKey = new Map<string, ArchEdge>()

  add(from: number, to: number, kind: EdgeKind, link: { label?: string; evidence?: Evidence[]; provenance?: Provenance; typeOnly?: boolean; weight?: number }): ArchEdge | null {
    if (from === to || from < 0 || to < 0) return null
    const key = `${from}>${to}>${kind}`
    let edge = this.byKey.get(key)
    if (!edge) {
      edge = { id: `e${this.list.length}`, from, to, kind, weight: 0, labels: [], provenance: link.provenance ?? 'derived', evidence: [], findings: [] }
      if (link.typeOnly) edge.typeOnly = true
      this.byKey.set(key, edge)
      this.list.push(edge)
    }
    edge.weight += link.weight ?? 1
    if (link.label && edge.labels.length < 6 && !edge.labels.includes(link.label)) edge.labels.push(link.label)
    for (const e of link.evidence ?? []) {
      if (edge.evidence.length >= LIMITS.maxEvidence) break
      if (!edge.evidence.some((x) => x.path === e.path && x.line === e.line)) edge.evidence.push(e)
    }
    if (link.provenance === 'heuristic') edge.provenance = 'heuristic'
    if (!link.typeOnly) delete edge.typeOnly
    return edge
  }
}

interface Manifests {
  dirs: string[]
  names: Map<string, string>
}

interface PackageJson {
  name?: unknown
  dependencies?: unknown
  scripts?: unknown
  workspaces?: unknown
}

function parsePackageJson(text: string): PackageJson | null {
  try {
    const value: unknown = JSON.parse(text)
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as PackageJson) : null
  } catch {
    return null
  }
}

function readManifests(files: readonly InputFile[]): Manifests {
  const dirs = new Set<string>()
  const names = new Map<string, string>()
  for (const f of files) {
    const name = basename(f.path)
    const dir = dirname(f.path) === '.' ? '' : dirname(f.path)
    if (name === 'package.json') {
      const json = f.text === null ? null : parsePackageJson(f.text)
      // A package.json that only says `{"type": "module"}` is a folder setting, not a package.
      if (f.text === null || (json !== null && (json.name || json.dependencies || json.scripts || json.workspaces))) {
        dirs.add(dir)
        if (json && typeof json.name === 'string') names.set(dir, json.name)
      }
    } else if (name === 'go.mod') {
      dirs.add(dir)
      const m = f.text ? /^module\s+(\S+)/m.exec(f.text) : null
      if (m) names.set(dir, m[1].split('/').pop() ?? m[1])
    } else if (name === 'Cargo.toml' || name === 'pyproject.toml') {
      dirs.add(dir)
      const m = f.text ? /^name\s*=\s*["']([^"']+)["']/m.exec(f.text) : null
      if (m) names.set(dir, m[1])
    } else if (/\.(?:csproj|fsproj)$/i.test(name)) {
      dirs.add(dir)
      names.set(dir, name.replace(/\.[a-z]+$/i, ''))
    } else if (/^(?:pom\.xml|build\.gradle(?:\.kts)?|composer\.json|Gemfile|mix\.exs|setup\.py|deno\.json)$/.test(name)) {
      dirs.add(dir)
    }
  }
  return { dirs: [...dirs], names }
}

function topLangs(recs: readonly Rec[]): string[] {
  const loc = new Map<string, number>()
  for (const r of recs) if (LANGS[r.lang]?.code || r.lang === 'html' || r.lang === 'css') loc.set(r.lang, (loc.get(r.lang) ?? 0) + r.loc)
  return [...loc].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([lang]) => lang)
}

function langLabel(langs: readonly string[]): string {
  return langs.map((l) => LANGS[l]?.label ?? l).slice(0, 2).join(', ')
}

function pickPackage(path: string, dirs: readonly string[]): string {
  let best = ''
  for (const d of dirs) if (d.length > best.length && path.startsWith(d + '/')) best = d
  return best
}

const ENTRY_RANK: Record<EntryKind, number> = { app: 0, server: 1, cli: 2, html: 3, worker: 4, function: 5, container: 6, workflow: 7, script: 8 }

export function analyzeCodebase(input: AnalyzeInput): CodebaseMap {
  const started = Date.now()
  const notes: string[] = [...(input.notes ?? [])]
  // A UTF-8 byte-order mark would sit in front of the first line's `import` and hide it, and would break JSON parsing.
  const live = input.files.filter((f) => !isIgnoredPath(f.path)).map((f) => (f.text !== null && f.text.charCodeAt(0) === 0xfeff ? { ...f, text: f.text.slice(1) } : f))

  // --- 1. what each file is ---------------------------------------------------------------------------------------
  const recs: Rec[] = []
  let unread = 0
  for (const file of live) {
    const lang = langOf(file.path)
    const role: FileRole = fileRole(file.path, lang)
    if (role !== 'source' && role !== 'test') continue
    if (file.text === null) {
      if (LANGS[lang]?.code) unread++
      continue
    }
    recs.push({ file, lang, role, loc: countLoc(file.text), index: recs.length, node: -1, refs: [], res: [], signals: null, starts: null })
  }
  const recByPath = new Map<string, Rec>(recs.map((r) => [r.file.path, r]))

  const resolver = createResolver(live)
  const consts = collectConstants(live)

  const unresolved: UnresolvedImport[] = []
  const unresolvedByRec = new Map<number, number>()
  for (const rec of recs) {
    const text = rec.file.text as string
    if (LANGS[rec.lang]?.imports) {
      rec.refs = extractImports(rec.lang, text)
      rec.res = rec.refs.map((ref) => resolver.resolve(rec.file.path, rec.lang, ref))
      rec.res.forEach((res, i) => {
        const ref = rec.refs[i]
        if (res.kind !== 'unresolved' || (rec.lang === 'py' && ref.kind === 'module') || ref.spec.includes('${')) return
        unresolvedByRec.set(rec.index, (unresolvedByRec.get(rec.index) ?? 0) + 1)
        if (unresolved.length < 400) unresolved.push({ file: rec.index, line: ref.line, spec: ref.spec, text: lineText(rec, ref.line) })
      })
    }
    if (rec.role === 'source' && SIGNAL_LANGS.has(rec.lang)) rec.signals = detectSignals(rec.file.path, rec.lang, text, consts)
  }

  // --- 2. components ------------------------------------------------------------------------------------------------
  const manifests = readManifests(live)
  const sourceRecs = recs.filter((r) => r.role === 'source')
  const groups: Group[] = groupFiles(
    sourceRecs.map((r) => ({ path: r.file.path, loc: r.loc })),
    { repoName: input.repoName, packageDirs: manifests.dirs, packageNames: manifests.names }
  )
  const nodes: ArchNode[] = []
  const groupRecs: Rec[][] = []
  for (const group of groups) {
    const members = group.files.map((i) => sourceRecs[i])
    const index = nodes.length
    for (const rec of members) rec.node = index
    groupRecs.push(members)
    nodes.push({
      id: `c:${group.key}`,
      kind: 'component',
      name: group.name,
      subtitle: '',
      tier: 'services',
      tierConfidence: 'low',
      tierWhy: [],
      dir: group.dir,
      files: members.length,
      loc: group.loc,
      langs: topLangs(members),
      fileIds: [],
      packages: [],
      detail: [],
      entryIds: [],
      fanIn: 0,
      fanOut: 0,
      testFiles: null
    })
  }
  const componentCount = nodes.length

  // --- 3. file and component import edges -------------------------------------------------------------------------
  const book = new EdgeBook()
  const fileImports: number[][] = recs.map(() => [])
  const valueImports: number[][] = recs.map(() => [])
  const fanInFiles = new Int32Array(recs.length)
  const packageUse = nodes.map(() => new Map<string, Set<number>>())
  const testTouches = new Map<number, Set<number>>()
  const techUse = new Map<string, { tech: Tech; byNode: Map<number, { count: number; evidence: Evidence[] }> }>()

  const noteTech = (tech: Tech, node: number, evidence: Evidence): void => {
    let entry = techUse.get(tech.key)
    if (!entry) techUse.set(tech.key, (entry = { tech, byNode: new Map() }))
    const use = entry.byNode.get(node) ?? { count: 0, evidence: [] }
    use.count++
    if (use.evidence.length < LIMITS.maxEvidence) use.evidence.push(evidence)
    entry.byNode.set(node, use)
  }

  for (const rec of recs) {
    const targets = new Map<number, { typeOnly: boolean; line: number }>()
    rec.res.forEach((res, i) => {
      const ref = rec.refs[i]
      if (res.kind === 'internal') {
        for (const path of res.paths) {
          const target = recByPath.get(path)
          if (!target || target === rec) continue
          const seen = targets.get(target.index)
          const typeOnly = ref.kind === 'type'
          if (!seen) targets.set(target.index, { typeOnly, line: ref.line })
          else if (!typeOnly) seen.typeOnly = false
        }
      } else if (res.kind === 'external' && rec.node >= 0) {
        const use = packageUse[rec.node].get(res.pkg) ?? new Set<number>()
        use.add(rec.index)
        packageUse[rec.node].set(res.pkg, use)
        const tech = techForPackage(res.pkg)
        if (tech) noteTech(tech, rec.node, { path: rec.file.path, line: ref.line, text: lineText(rec, ref.line), role: 'import' })
      }
    })
    for (const [target, info] of targets) {
      const to = recs[target]
      fanInFiles[target]++
      if (fileImports[rec.index].length < LIMITS.maxImportsPerFile) fileImports[rec.index].push(target)
      if (!info.typeOnly) valueImports[rec.index].push(target)
      const evidence: Evidence = { path: rec.file.path, line: info.line, text: lineText(rec, info.line), role: 'import' }
      if (rec.role === 'test') {
        if (to.node >= 0) {
          const set = testTouches.get(to.node) ?? new Set<number>()
          set.add(rec.index)
          testTouches.set(to.node, set)
        }
      } else if (to.role === 'source') {
        book.add(rec.node, to.node, 'import', { evidence: [evidence], typeOnly: info.typeOnly })
      }
    }
  }

  // Fan-in and fan-out in distinct components.
  const outs = nodes.map(() => new Set<number>())
  const ins = nodes.map(() => new Set<number>())
  for (const e of book.list) {
    outs[e.from].add(e.to)
    ins[e.to].add(e.from)
  }

  // --- 4. entry points (needed to place components) ---------------------------------------------------------------
  const entryDrafts = detectEntries(live)
  const entryKindsByNode = nodes.map(() => new Set<EntryKind>())
  for (const d of entryDrafts) {
    const rec = recByPath.get(d.path)
    if (rec && rec.node >= 0) entryKindsByNode[rec.node].add(d.kind)
  }

  // --- 5. tiers -----------------------------------------------------------------------------------------------------
  nodes.forEach((node, i) => {
    const members = groupRecs[i]
    const sig = members.map((r) => r.signals).filter((s): s is FileSignals => s !== null)
    const browser = sig.reduce((s, x) => s + x.runtime.browser, 0)
    const nodeCount = sig.reduce((s, x) => s + x.runtime.node, 0)
    let runtime: Runtime | undefined
    if (browser + nodeCount >= 2) runtime = browser / (browser + nodeCount) >= 0.7 ? 'browser' : nodeCount / (browser + nodeCount) >= 0.7 ? 'node' : 'mixed'
    if (runtime) node.runtime = runtime
    node.packages = [...packageUse[i]].map(([name, set]) => ({ name, files: set.size })).sort((a, b) => b.files - a.files || a.name.localeCompare(b.name)).slice(0, 8)
    node.fanIn = ins[i].size
    node.fanOut = outs[i].size
    const guess = classifyTier({
      name: node.name,
      dir: node.dir ?? '',
      files: node.files,
      packages: node.packages,
      uiFiles: sig.filter((s) => s.ui).length,
      routeFiles: sig.filter((s) => s.routes.length > 0).length,
      handlerFiles: sig.filter((s) => s.ipcHandlers.length > 0).length,
      exposeFiles: sig.filter((s) => s.exposes.length > 0).length,
      clientFiles: sig.filter((s) => s.httpCalls.length + s.ipcCalls.length > 0).length,
      runtime,
      hasHtmlEntry: entryKindsByNode[i].has('html'),
      hasCliEntry: entryKindsByNode[i].has('cli'),
      hasServerEntry: entryKindsByNode[i].has('server'),
      fanIn: node.fanIn,
      fanOut: node.fanOut,
      siblings: componentCount,
      langs: node.langs
    })
    node.tier = guess.tier
    node.tierConfidence = guess.confidence
    node.tierWhy = guess.why
  })

  // --- 6. tests -----------------------------------------------------------------------------------------------------
  const testRecs = recs.filter((r) => r.role === 'test')
  const hasTests = testRecs.length > 0
  const testNodeByPkg = new Map<string, number>()
  for (const rec of testRecs) {
    const pkg = pickPackage(rec.file.path, manifests.dirs)
    let index = testNodeByPkg.get(pkg)
    if (index === undefined) {
      index = nodes.length
      testNodeByPkg.set(pkg, index)
      const label = pkg === '' ? 'tests' : `${(manifests.names.get(pkg) ?? basename(pkg)).replace(/^@[^/]+\//, '')} tests`
      nodes.push({
        id: `c:${pkg}#tests`, kind: 'component', name: label, subtitle: '', tier: 'quality', tierConfidence: 'high', tierWhy: ['test files'],
        dir: pkg, files: 0, loc: 0, langs: [], fileIds: [], packages: [], detail: [], entryIds: [], fanIn: 0, fanOut: 0, testFiles: null
      })
    }
    rec.node = index
    nodes[index].files++
    nodes[index].loc += rec.loc
  }
  for (const [, index] of testNodeByPkg) {
    const members = testRecs.filter((r) => r.node === index)
    nodes[index].langs = topLangs(members)
    const use = new Map<string, number>()
    for (const r of members) {
      r.res.forEach((res) => {
        if (res.kind === 'external') use.set(res.pkg, (use.get(res.pkg) ?? 0) + 1)
      })
    }
    nodes[index].packages = [...use].map(([name, files]) => ({ name, files })).sort((a, b) => b.files - a.files).slice(0, 6)
  }
  for (let i = 0; i < componentCount; i++) nodes[i].testFiles = hasTests ? (testTouches.get(i)?.size ?? 0) : null
  for (const [target, files] of testTouches) {
    const byTestNode = new Map<number, Rec[]>()
    for (const f of files) {
      const rec = recs[f]
      byTestNode.set(rec.node, [...(byTestNode.get(rec.node) ?? []), rec])
    }
    for (const [testNode, list] of byTestNode) {
      book.add(testNode, target, 'tests', { weight: list.length, evidence: list.slice(0, 2).map((r) => ({ path: r.file.path, line: 0, text: 'test file imports this part', role: 'import' })) })
    }
  }

  // --- 7. boundaries ----------------------------------------------------------------------------------------------
  const interfaces: ArchInterface[] = []
  const addInterface = (i: Omit<ArchInterface, 'id'>): void => {
    interfaces.push({ ...i, id: `i${interfaces.length}` })
  }
  const evOf = (rec: Rec, hit: { line: number; text: string }, role: string): Evidence => ({ path: rec.file.path, line: hit.line, text: clean(hit.text), role })
  const sigRecs = recs.filter((r) => r.signals !== null)

  // IPC channels: senders point at receivers.
  const channels = new Map<string, { handlers: Array<{ rec: Rec; hit: ChannelHit }>; callers: Array<{ rec: Rec; hit: ChannelHit }> }>()
  const channel = (name: string): { handlers: Array<{ rec: Rec; hit: ChannelHit }>; callers: Array<{ rec: Rec; hit: ChannelHit }> } => {
    let c = channels.get(name)
    if (!c) channels.set(name, (c = { handlers: [], callers: [] }))
    return c
  }
  for (const rec of sigRecs) {
    for (const hit of rec.signals!.ipcHandlers) channel(hit.channel).handlers.push({ rec, hit })
    for (const hit of rec.signals!.ipcCalls) channel(hit.channel).callers.push({ rec, hit })
  }
  for (const [name, c] of [...channels].sort((a, b) => a[0].localeCompare(b[0]))) {
    const display = name.startsWith('$') ? name.slice(1) : name
    const providerNodes = [...new Set(c.handlers.map((h) => h.rec.node))]
    const consumerNodes = [...new Set(c.callers.map((h) => h.rec.node))]
    for (const caller of c.callers) {
      for (const handler of c.handlers) {
        book.add(caller.rec.node, handler.rec.node, 'ipc', {
          label: display,
          evidence: [evOf(caller.rec, caller.hit, 'caller'), evOf(handler.rec, handler.hit, 'handler')],
          provenance: name.startsWith('$') ? 'heuristic' : 'derived'
        })
      }
    }
    addInterface({
      kind: 'ipc',
      name: display,
      providers: c.handlers.slice(0, LIMITS.maxEvidence).map((h) => evOf(h.rec, h.hit, 'handler')),
      consumers: c.callers.slice(0, LIMITS.maxEvidence).map((h) => evOf(h.rec, h.hit, 'caller')),
      providerNodes,
      consumerNodes,
      status: c.handlers.length === 0 ? 'no-provider' : c.callers.length === 0 ? 'no-consumer' : 'matched'
    })
  }

  // Objects exposed to a page (`contextBridge`) and the code that reaches for them.
  const exposed = new Map<string, Array<{ rec: Rec; hit: NamedHit }>>()
  for (const rec of sigRecs) for (const hit of rec.signals!.exposes) exposed.set(hit.name, [...(exposed.get(hit.name) ?? []), { rec, hit }])
  for (const [name, providers] of exposed) {
    const users: Array<{ rec: Rec; hit: NamedHit }> = []
    for (const rec of sigRecs) {
      if (providers.some((p) => p.rec === rec)) continue
      for (const hit of rec.signals!.globalUses) if (hit.name === name) users.push({ rec, hit })
    }
    for (const user of users) for (const provider of providers) book.add(user.rec.node, provider.rec.node, 'expose', { label: `window.${name}`, evidence: [evOf(user.rec, user.hit, 'caller'), evOf(provider.rec, provider.hit, 'expose')] })
    addInterface({
      kind: 'expose',
      name: `window.${name}`,
      providers: providers.slice(0, LIMITS.maxEvidence).map((p) => evOf(p.rec, p.hit, 'expose')),
      consumers: users.slice(0, LIMITS.maxEvidence).map((u) => evOf(u.rec, u.hit, 'caller')),
      providerNodes: [...new Set(providers.map((p) => p.rec.node))],
      consumerNodes: [...new Set(users.map((u) => u.rec.node))],
      status: users.length === 0 ? 'no-consumer' : 'matched'
    })
  }

  // HTTP: routes against calls.
  const routes: Array<{ id: string; rec: Rec; method: string; path: string; line: number; text: string }> = []
  const calls: Array<{ id: string; rec: Rec; method: string | null; url: string; line: number; text: string }> = []
  const hostUse = new Map<string, { calls: number; node: Map<number, Evidence[]> }>()
  for (const rec of sigRecs) {
    for (const r of rec.signals!.routes) routes.push({ id: `r${routes.length}`, rec, method: r.method, path: r.path, line: r.line, text: r.text })
    for (const c of rec.signals!.httpCalls) {
      if (c.absolute && c.host) {
        const key = techForHost(c.host)?.key ? `tech:${techForHost(c.host)!.key}` : `host:${c.host}`
        const tech = techForHost(c.host)
        if (tech) noteTech(tech, rec.node, evOf(rec, c, 'caller'))
        else {
          const entry = hostUse.get(key) ?? { calls: 0, node: new Map() }
          entry.calls++
          const list = entry.node.get(rec.node) ?? []
          if (list.length < 3) list.push(evOf(rec, c, 'caller'))
          entry.node.set(rec.node, list)
          hostUse.set(key, entry)
        }
      } else if (!c.absolute && c.url.startsWith('/')) {
        calls.push({ id: `c${calls.length}`, rec, method: c.method, url: c.url, line: c.line, text: c.text })
      }
    }
  }
  const matches = matchHttp(
    routes.map((r) => ({ id: r.id, method: r.method, path: r.path })),
    calls.map((c) => ({ id: c.id, method: c.method, path: c.url }))
  )
  const routeById = new Map(routes.map((r) => [r.id, r]))
  const callById = new Map(calls.map((c) => [c.id, c]))
  const matchedCalls = new Set<string>()
  const matchedRoutes = new Set<string>()
  for (const m of matches) {
    const route = routeById.get(m.route)
    const call = callById.get(m.call)
    if (!route || !call) continue
    matchedCalls.add(call.id)
    matchedRoutes.add(route.id)
    book.add(call.rec.node, route.rec.node, 'http', {
      label: `${route.method} ${route.path}`,
      evidence: [evOf(call.rec, call, 'caller'), evOf(route.rec, route, 'route')],
      provenance: m.exact ? 'derived' : 'heuristic'
    })
  }
  const httpInterfaces = new Map<string, { providers: Evidence[]; consumers: Evidence[]; pNodes: Set<number>; cNodes: Set<number>; matched: boolean; hasRoute: boolean; hasCall: boolean }>()
  const httpEntry = (name: string): NonNullable<ReturnType<typeof httpInterfaces.get>> => {
    let e = httpInterfaces.get(name)
    if (!e) httpInterfaces.set(name, (e = { providers: [], consumers: [], pNodes: new Set(), cNodes: new Set(), matched: false, hasRoute: false, hasCall: false }))
    return e
  }
  for (const r of routes) {
    const e = httpEntry(`${r.method} ${normalizePath(r.path)}`)
    e.hasRoute = true
    e.pNodes.add(r.rec.node)
    if (e.providers.length < LIMITS.maxEvidence) e.providers.push(evOf(r.rec, r, 'route'))
    if (matchedRoutes.has(r.id)) e.matched = true
  }
  for (const m of matches) {
    const route = routeById.get(m.route)
    const call = callById.get(m.call)
    if (!route || !call) continue
    const e = httpEntry(`${route.method} ${normalizePath(route.path)}`)
    e.hasCall = true
    e.cNodes.add(call.rec.node)
    if (e.consumers.length < LIMITS.maxEvidence) e.consumers.push(evOf(call.rec, call, 'caller'))
  }
  for (const c of calls) {
    if (matchedCalls.has(c.id)) continue
    const e = httpEntry(`${c.method ?? 'ANY'} ${normalizePath(c.url)}`)
    e.hasCall = true
    e.cNodes.add(c.rec.node)
    if (e.consumers.length < LIMITS.maxEvidence) e.consumers.push(evOf(c.rec, c, 'caller'))
  }
  for (const [name, e] of [...httpInterfaces].sort((a, b) => a[0].localeCompare(b[0])).slice(0, 400)) {
    addInterface({
      kind: 'http',
      name,
      providers: e.providers,
      consumers: e.consumers,
      providerNodes: [...e.pNodes],
      consumerNodes: [...e.cNodes],
      status: e.hasRoute && e.hasCall ? 'matched' : e.hasRoute ? 'no-consumer' : 'no-provider'
    })
  }

  // WebSockets and the like: presence-based, so always a heuristic.
  const socketServers = sigRecs.filter((r) => r.signals!.socketServers.length > 0)
  const socketClients = sigRecs.filter((r) => r.signals!.socketClients.length > 0)
  for (const client of socketClients) {
    for (const server of socketServers) {
      book.add(client.node, server.node, 'socket', {
        label: 'WebSocket',
        evidence: [evOf(client, client.signals!.socketClients[0], 'caller'), evOf(server, server.signals!.socketServers[0], 'handler')],
        provenance: 'heuristic'
      })
    }
  }
  if (socketServers.length > 0 || socketClients.length > 0) {
    addInterface({
      kind: 'socket',
      name: 'WebSocket',
      providers: socketServers.slice(0, LIMITS.maxEvidence).map((r) => evOf(r, r.signals!.socketServers[0], 'handler')),
      consumers: socketClients.slice(0, LIMITS.maxEvidence).map((r) => evOf(r, r.signals!.socketClients[0], 'caller')),
      providerNodes: [...new Set(socketServers.map((r) => r.node))],
      consumerNodes: [...new Set(socketClients.map((r) => r.node))],
      status: socketServers.length === 0 ? 'no-provider' : socketClients.length === 0 ? 'no-consumer' : 'matched'
    })
  }

  // --- 8. infrastructure --------------------------------------------------------------------------------------------
  const infra = detectInfra(live)
  const externalNode = new Map<string, number>()
  const ensureExternal = (key: string, name: string, category: ExternalCategory): number => {
    let index = externalNode.get(key)
    if (index === undefined) {
      index = nodes.length
      externalNode.set(key, index)
      nodes.push({
        id: `x:${key}`, kind: 'external', name, subtitle: EXTERNAL_LABEL[category], tier: 'data', tierConfidence: 'high', tierWhy: [`${EXTERNAL_LABEL[category].toLowerCase()} used by the code`],
        externalCategory: category, files: 0, loc: 0, langs: [], fileIds: [], packages: [], detail: [], entryIds: [], fanIn: 0, fanOut: 0, testFiles: null
      })
    }
    return index
  }

  const assetNode = new Map<string, number>()
  const assetEntries: Array<{ asset: InfraAsset; node: number }> = []
  for (const asset of infra.assets) {
    const techs = asset.images.map((image) => techForImage(image))
    const backing = asset.images.length > 0 && techs.every((t) => t !== null) && !asset.refs.some((r) => r.kind === 'builds') && (asset.kind === 'compose' || asset.kind === 'kubernetes')
    if (backing) {
      const tech = techs[0] as Tech
      const index = ensureExternal(tech.key, tech.label, tech.category)
      assetNode.set(asset.id, index)
      const where = `${asset.kind === 'compose' ? 'Compose service' : 'Workload'} ${asset.name}`
      const extra = asset.ports.length > 0 ? ` (ports ${asset.ports.slice(0, 3).join(', ')})` : ''
      if (nodes[index].detail.length < 6) nodes[index].detail.push(`Runs as ${where} in ${asset.path}${extra}`)
      continue
    }
    const index = nodes.length
    assetNode.set(asset.id, index)
    assetEntries.push({ asset, node: index })
    nodes.push({
      id: `i:${asset.id}`, kind: 'infra', name: asset.name, subtitle: asset.subtitle, tier: 'infra', tierConfidence: 'high', tierWhy: [`declared in ${asset.path}`],
      dir: asset.path, infraKind: asset.kind, files: 0, loc: 0, langs: [], fileIds: [], packages: [], detail: asset.detail.slice(0, 8), entryIds: [], fanIn: 0, fanOut: 0, testFiles: null
    })
  }

  const componentsUnder = (path: string): number[] => {
    if (path === '') return []
    const inside: number[] = []
    let ancestor = -1
    for (let i = 0; i < componentCount; i++) {
      const dir = nodes[i].dir ?? ''
      if (dir === path || dir.startsWith(path + '/')) inside.push(i)
      else if (dir !== '' && path.startsWith(dir + '/') && (ancestor < 0 || dir.length > (nodes[ancestor].dir ?? '').length)) ancestor = i
    }
    if (inside.length > 0) return inside.slice(0, 8)
    return ancestor >= 0 ? [ancestor] : []
  }
  const REF_KIND: Record<string, EdgeKind> = { builds: 'builds', deploys: 'deploys', 'triggers-on': 'runs', mounts: 'runs' }
  for (const { asset, node } of assetEntries) {
    for (const ref of asset.refs) {
      for (const target of componentsUnder(ref.path)) {
        book.add(node, target, REF_KIND[ref.kind] ?? 'runs', { label: ref.why, evidence: [{ path: asset.path, line: ref.line, text: ref.why, role: 'infra' }] })
      }
    }
  }
  for (const asset of infra.assets) {
    const from = assetNode.get(asset.id)
    if (from === undefined) continue
    for (const need of asset.needs) {
      const to = assetNode.get(need.id)
      if (to !== undefined) book.add(from, to, 'needs', { label: need.why, evidence: [{ path: asset.path, line: asset.line, text: need.why, role: 'infra' }] })
    }
  }

  // Technologies the code imports, and hosts it calls.
  for (const [key, use] of techUse) {
    const index = ensureExternal(key, use.tech.label, use.tech.category)
    let files = 0
    for (const [node, info] of use.byNode) {
      files += info.count
      book.add(node, index, 'data', { weight: info.count, label: use.tech.label, evidence: info.evidence })
    }
    if (nodes[index].detail.length < 6) nodes[index].detail.push(`Used from ${plural(use.byNode.size, 'part')} (${plural(files, 'import or call')})`)
  }
  const hosts = [...hostUse].sort((a, b) => b[1].calls - a[1].calls).slice(0, 6)
  for (const [key, use] of hosts) {
    const host = key.slice('host:'.length)
    const index = ensureExternal(key, host, 'api')
    for (const [node, evidence] of use.node) book.add(node, index, 'http', { weight: evidence.length, label: host, evidence, provenance: 'derived' })
    if (nodes[index].detail.length < 6) nodes[index].detail.push(`Called ${plural(use.calls, 'time')} from code`)
  }

  // --- 9. files and nodes ------------------------------------------------------------------------------------------
  const files: ArchFile[] = recs.map((rec, i) => ({
    path: rec.file.path,
    lang: rec.lang,
    role: rec.role,
    loc: rec.loc,
    bytes: rec.file.size,
    node: rec.node,
    imports: fileImports[i],
    fanIn: fanInFiles[i],
    unresolved: unresolvedByRec.get(i) ?? 0
  }))
  const idsByNode = new Map<number, number[]>()
  files.forEach((f, i) => {
    if (f.node < 0) return
    const list = idsByNode.get(f.node)
    if (list) list.push(i)
    else idsByNode.set(f.node, [i])
  })
  for (const [node, ids] of idsByNode) nodes[node].fileIds = ids.sort((a, b) => files[b].loc - files[a].loc).slice(0, LIMITS.maxFilesPerNode)
  nodes.forEach((n) => {
    if (n.kind === 'component') n.subtitle = `${plural(n.files, 'file')} · ${compact(n.loc)} lines · ${langLabel(n.langs)}`.replace(/ · $/, '')
  })
  for (const n of nodes) {
    if (n.kind !== 'component') {
      n.fanIn = 0
      n.fanOut = 0
    }
  }

  // --- 10. entry points -------------------------------------------------------------------------------------------
  const entries: EntryPoint[] = []
  const nodeForPath = (path: string): number => {
    const rec = recByPath.get(path)
    if (rec) return rec.node
    for (const [assetId, node] of assetNode) if (assetId && nodes[node].dir === path && nodes[node].kind === 'infra') return node
    const dir = dirname(path) === '.' ? '' : dirname(path)
    let best = -1
    for (let i = 0; i < componentCount; i++) {
      const d = nodes[i].dir ?? ''
      if (d !== '' && (dir === d || dir.startsWith(d + '/')) && (best < 0 || d.length > (nodes[best].dir ?? '').length)) best = i
    }
    return best
  }
  const addEntry = (d: EntryDraft, node: number): void => {
    entries.push({ id: `n${entries.length}`, kind: d.kind, label: d.label, path: d.path, line: d.line, node, provenance: d.provenance, why: d.why })
  }
  for (const d of entryDrafts) addEntry(d, nodeForPath(d.path))
  for (const { asset, node } of assetEntries) {
    const kind: EntryKind = asset.kind === 'workflow' || asset.kind === 'pipeline' ? 'workflow' : asset.kind === 'serverless' ? 'function' : 'container'
    for (const e of asset.entries.slice(0, 4)) addEntry({ kind, label: e.label, path: asset.path, line: e.line, why: e.why, provenance: 'derived' }, node)
  }
  entries.sort((a, b) => ENTRY_RANK[a.kind] - ENTRY_RANK[b.kind] || a.path.localeCompare(b.path) || a.line - b.line)
  entries.splice(150)
  entries.forEach((e, i) => {
    e.id = `n${i}`
    if (e.node >= 0) nodes[e.node].entryIds.push(i)
  })

  // --- 11. findings -------------------------------------------------------------------------------------------------
  const findings = buildFindings({
    nodes,
    edges: book.list,
    files,
    valueImports,
    unresolved,
    entryPaths: new Set(entries.map((e) => e.path)),
    interfaces,
    infraFindings: infra.findings,
    fileLevelLangs: FILE_LEVEL_LANGS,
    hasTests
  })

  // --- 12. report ---------------------------------------------------------------------------------------------------
  const langTotals = new Map<string, LangStat>()
  for (const rec of recs) {
    const stat = langTotals.get(rec.lang) ?? { lang: rec.lang, files: 0, loc: 0 }
    stat.files++
    stat.loc += rec.loc
    langTotals.set(rec.lang, stat)
  }
  const noImport = recs.filter((r) => LANGS[r.lang]?.code && !LANGS[r.lang].imports)
  if (recs.length === 0) notes.push('No source files were found to analyze.')
  if (unread > 0) notes.push(`${plural(unread, 'source file')} could not be read (too large or not text) and ${unread === 1 ? 'is' : 'are'} not part of the map.`)
  if (noImport.length > 0) {
    const names = [...new Set(noImport.map((r) => LANGS[r.lang].label))].slice(0, 4).join(', ')
    notes.push(`Imports are not analyzed for ${names} (${plural(noImport.length, 'file')}); they count toward size but not toward dependencies.`)
  }
  const present = new Set<Tier>(nodes.map((n) => n.tier))

  return {
    version: 1,
    repoName: input.repoName,
    ref: input.ref,
    generatedAt: new Date().toISOString(),
    stats: {
      listed: input.files.length,
      analyzed: recs.length,
      loc: recs.reduce((sum, r) => sum + r.loc, 0),
      langs: [...langTotals.values()].sort((a, b) => b.loc - a.loc),
      unread,
      noImportAnalysis: noImport.length,
      elapsedMs: Date.now() - started
    },
    notes,
    nodes,
    edges: book.list,
    files,
    entries,
    interfaces,
    findings,
    tiers: TIER_ORDER.filter((t) => present.has(t))
  }
}
