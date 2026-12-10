// Infrastructure and delivery files -> assets. Dockerfiles, Compose, Kubernetes, Helm, Terraform, Bicep, CI/CD pipelines and
// hosting-platform descriptors are read as text only (never executed, fetched or resolved over the network) and turned into
// assets with the repository paths they build, run, deploy, mount or react to, plus the other assets they need.
//
// Everything here is a literal reading of a file, so provenance is always `derived`. Parsing is deliberately shallow and
// forgiving: unknown shapes are skipped, templated values (`{{ }}`, unresolved `${VAR}`) are never guessed, secret values are
// never copied, and every list is capped. Nothing throws; a file that cannot be read contributes nothing.
import { basename, toPosix } from '../paths'
import { lineAt, lineStarts } from './inventory'
import { parseYamlWithLines } from './lightYaml'
import type { YamlValue } from './lightYaml'
import { LIMITS } from './types'
import type { InfraKind, InputFile, Provenance } from './types'

export interface InfraRef {
  /** Repo-relative path of a file or directory ('' = repository root), '/'-separated, no leading './' and no trailing '/'. */
  path: string
  why: string
  line: number
  kind: 'builds' | 'runs' | 'deploys' | 'triggers-on' | 'mounts'
}

export interface InfraAsset {
  /**
   * Stable, unique within the result: 'compose:docker-compose.yml#api', 'docker:services/api/Dockerfile',
   * 'k8s:deploy/api.yaml#Deployment/api', 'tf:infra/main', 'bicep:infra/main.bicep', 'workflow:.github/workflows/ci.yml', ...
   */
  id: string
  kind: InfraKind
  name: string
  /** One short line: 'Docker Compose service · image postgres:16', 'GitHub Actions · on push, pull_request'. */
  subtitle: string
  path: string
  line: number
  /** Up to 8 short facts. */
  detail: string[]
  provenance: Provenance
  refs: InfraRef[]
  /** Other assets in the same result this one needs (compose depends_on, ingress -> service -> workload, workflow job -> Dockerfile, bicep module -> file). */
  needs: Array<{ id: string; why: string }>
  /** Container images / base images found (raw refs like 'postgres:16'); the orchestrator maps known ones to technologies. */
  images: string[]
  ports: string[]
  /** Things that start this asset or what it runs: CMD/ENTRYPOINT, workflow triggers, k8s container command, compose command. */
  entries: Array<{ label: string; line: number; why: string }>
}

export interface InfraFinding {
  message: string
  path: string
  line: number
}

const MAX_ASSETS = 300
const MAX_DETAIL = 8
const MAX_REFS = 20
const MAX_NEEDS = 20
const MAX_ENTRIES = 20
const MAX_LIST = 20
const MAX_FINDINGS = 200

type Dict = { [key: string]: YamlValue }
type Path = Array<string | number>

// --- context -------------------------------------------------------------------------------------------------------

interface Parsed {
  docs: YamlValue[]
  lineOf: (doc: number, path: Path) => number
}

interface K8sWorkload {
  asset: InfraAsset
  ns: string
  labels: Record<string, string>
}

interface K8sService {
  asset: InfraAsset
  ns: string
  name: string
  selector: Record<string, string>
  line: number
}

interface K8sIngress {
  asset: InfraAsset
  ns: string
  name: string
  backends: Array<{ service: string; line: number }>
}

interface Ctx {
  byPath: Map<string, InputFile>
  dirs: Set<string>
  assets: InfraAsset[]
  ids: Set<string>
  findings: InfraFinding[]
  seenFindings: Set<string>
  dropped: { count: number; first: string }
  /** Build context directory per Dockerfile path, as declared by the Compose file or pipeline that builds it. */
  contexts: Map<string, { dir: string; by: string }>
  yamlCache: Map<string, Parsed | null>
  k8s: { workloads: K8sWorkload[]; services: K8sService[]; ingresses: K8sIngress[] }
}

function makeCtx(files: readonly InputFile[]): Ctx {
  const byPath = new Map<string, InputFile>()
  const dirs = new Set<string>([''])
  for (const f of files) {
    const p = toPosix(f.path)
    byPath.set(p, f)
    for (let i = p.indexOf('/'); i >= 0; i = p.indexOf('/', i + 1)) dirs.add(p.slice(0, i))
  }
  return {
    byPath,
    dirs,
    assets: [],
    ids: new Set(),
    findings: [],
    seenFindings: new Set(),
    dropped: { count: 0, first: '' },
    contexts: new Map(),
    yamlCache: new Map(),
    k8s: { workloads: [], services: [], ingresses: [] }
  }
}

const exists = (cx: Ctx, p: string): boolean => cx.byPath.has(p) || cx.dirs.has(p)

function yamlOf(cx: Ctx, file: InputFile): Parsed | null {
  if (cx.yamlCache.has(file.path)) return cx.yamlCache.get(file.path) ?? null
  const text = file.text ?? ''
  let parsed: Parsed | null = null
  if (/\.json$/i.test(file.path)) {
    const v = parseJson(text)
    if (v !== undefined) parsed = { docs: [v], lineOf: () => 1 }
  } else {
    parsed = parseYamlWithLines(text)
  }
  cx.yamlCache.set(file.path, parsed)
  return parsed
}

function publish(cx: Ctx, a: InfraAsset): void {
  if (cx.assets.length >= MAX_ASSETS) {
    if (cx.dropped.count++ === 0) cx.dropped.first = a.path
    return
  }
  let id = a.id
  for (let n = 2; cx.ids.has(id); n++) id = `${a.id}~${n}`
  a.id = id
  cx.ids.add(id)
  cx.assets.push(a)
}

function addFinding(cx: Ctx, message: string, path: string, line: number): void {
  const key = `${path}\u0000${line}\u0000${message}`
  if (cx.findings.length >= MAX_FINDINGS || cx.seenFindings.has(key)) return
  cx.seenFindings.add(key)
  cx.findings.push({ message, path, line: Math.max(1, line) })
}

// --- value helpers -------------------------------------------------------------------------------------------------

const isMap = (v: unknown): v is Dict => typeof v === 'object' && v !== null && !Array.isArray(v)
const list = (v: YamlValue | undefined): YamlValue[] => (Array.isArray(v) ? v : [])
const keysOf = (v: YamlValue | undefined): string[] => (isMap(v) ? Object.keys(v) : [])

function str(v: YamlValue | undefined): string | undefined {
  return typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : undefined
}

function dig(v: YamlValue | undefined, ...path: Path): YamlValue | undefined {
  let cur = v
  for (const p of path) {
    if (typeof p === 'number') cur = Array.isArray(cur) ? cur[p] : undefined
    else cur = isMap(cur) ? cur[p] : undefined
  }
  return cur
}

const strList = (v: YamlValue | undefined): string[] =>
  list(v).map(str).filter((s): s is string => s !== undefined)

function clip(s: string, n = 140): string {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n - 1) + '…' : t
}

/** Masks things that look like inline credentials in a command line before it is shown anywhere. */
function scrub(s: string): string {
  return s
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1***@')
    .replace(/((?:password|passwd|pwd|secret|token|api[-_]?key|access[-_]?key)\w*[=:]\s*)(?!\$|\{\{)[^\s"']+/gi, '$1***')
}

function parseJson(text: string): YamlValue | undefined {
  try {
    return JSON.parse(text) as YamlValue
  } catch {
    // jsonc: drop comments and trailing commas, then try once more
  }
  let out = ''
  let quote = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quote) {
      out += c
      if (c === '\\') out += text[++i] ?? ''
      else if (c === '"') quote = false
    } else if (c === '"') {
      quote = true
      out += c
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++
      out += '\n'
    } else if (c === '/' && text[i + 1] === '*') {
      const e = text.indexOf('*/', i + 2)
      i = e < 0 ? text.length : e + 1
    } else out += c
  }
  try {
    return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1')) as YamlValue
  } catch {
    return undefined
  }
}

// --- paths ---------------------------------------------------------------------------------------------------------

/** Parent directory of a repo path, '' for the root. */
function dirOf(p: string): string {
  const i = p.lastIndexOf('/')
  return i < 0 ? '' : p.slice(0, i)
}

/**
 * Joins `rel` onto the repo-relative directory `base`, resolving `.` and `..`. Null for URLs, absolute paths, anything with a
 * variable in it, and paths that climb out of the repository.
 */
function resolvePath(base: string, rel: string): string | null {
  const p = toPosix(rel.trim())
  if (p === '' || p.startsWith('/') || p.startsWith('~') || /^[a-z][a-z0-9+.-]*:/i.test(p) || /[$`]|\{\{/.test(p)) return null
  const parts = base === '' ? [] : base.split('/')
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      if (parts.length === 0) return null
      parts.pop()
    } else parts.push(seg)
  }
  return parts.join('/')
}

/** The leading part of a glob without wildcards: `api/**` -> `api`, `**\/*.md` -> ''. A glob-free path is returned whole. */
function staticPrefix(glob: string): string {
  const out: string[] = []
  for (const seg of toPosix(glob).split('/')) {
    if (/[*?[\]{}]/.test(seg)) break
    out.push(seg)
  }
  return out.join('/')
}

/** Resolves a (possibly glob) path from a config file to an existing repo path. */
function existingPath(cx: Ctx, base: string, rel: string): string | null {
  const p = resolvePath(base, staticPrefix(rel) || '.')
  return p !== null && exists(cx, p) ? p : null
}

// --- adders --------------------------------------------------------------------------------------------------------

function mkAsset(id: string, kind: InfraKind, name: string, subtitle: string, path: string, line: number): InfraAsset {
  return { id, kind, name, subtitle, path, line: line > 0 ? line : 1, detail: [], provenance: 'derived', refs: [], needs: [], images: [], ports: [], entries: [] }
}

function addDetail(a: InfraAsset, d: string | false | null | undefined): void {
  if (!d || a.detail.length >= MAX_DETAIL) return
  const text = clip(d)
  if (!a.detail.includes(text)) a.detail.push(text)
}

function addRef(a: InfraAsset, kind: InfraRef['kind'], path: string, why: string, line: number): void {
  if (a.refs.length >= MAX_REFS || a.refs.some((r) => r.path === path && r.kind === kind)) return
  a.refs.push({ path, kind, why: clip(why, 120), line: Math.max(1, line) })
}

function addNeed(a: InfraAsset, id: string, why: string): void {
  if (a.needs.length < MAX_NEEDS && !a.needs.some((n) => n.id === id)) a.needs.push({ id, why: clip(why, 100) })
}

/** Image references are kept raw, minus any credentials embedded in a registry URL. */
function addImage(a: InfraAsset, image: string | null | undefined): void {
  if (!image || image.length > 300 || /\s/.test(image) || a.images.length >= MAX_LIST) return
  const clean = image.replace(/^[^/@\s]+:[^/@\s]*@(?=[^/]+\/)/, '')
  if (!a.images.includes(clean)) a.images.push(clean)
}

function addPort(a: InfraAsset, port: string | undefined): void {
  if (port && port.length <= 40 && a.ports.length < MAX_LIST && !a.ports.includes(port)) a.ports.push(port)
}

function addEntry(a: InfraAsset, label: string, line: number, why: string): void {
  const text = scrub(clip(label, 110))
  if (text === '' || a.entries.length >= MAX_ENTRIES || a.entries.some((e) => e.label === text && e.why === why)) return
  a.entries.push({ label: text, line: Math.max(1, line), why: clip(why, 100) })
}

/** `${VAR}`, `${VAR:-default}` and `$VAR` substituted from `vars` or the default; null when anything stays unresolved. */
function substitute(s: string, vars?: ReadonlyMap<string, string>): string | null {
  if (!s.includes('$')) return s
  let ok = true
  const out = s.replace(/\$(?:\{([A-Za-z_]\w*)(?::?[-=]([^}]*))?\}|([A-Za-z_]\w*))/g, (_m, braced?: string, fallback?: string, bare?: string) => {
    const v = vars?.get(braced ?? bare ?? '') ?? fallback
    if (v === undefined || v.includes('$')) {
      ok = false
      return ''
    }
    return v
  })
  return ok && !out.includes('$') ? out : null
}

/** Splits shell text into commands (on `&&`, `||`, `;`, `|`) made of words. Quotes group words; nothing is expanded. */
function shellCommands(line: string): string[][] {
  const cmds: string[][] = []
  let words: string[] = []
  let cur = ''
  let has = false
  let quote = ''
  const word = (): void => {
    if (has) words.push(cur)
    cur = ''
    has = false
  }
  const command = (): void => {
    word()
    if (words.length > 0) cmds.push(words)
    words = []
  }
  for (let i = 0; i < line.length && cmds.length < 50; i++) {
    const c = line[i]
    if (quote) {
      if (c === quote) quote = ''
      else if (c === '\\' && quote === '"' && i + 1 < line.length) cur += line[++i]
      else cur += c
    } else if (c === '"' || c === "'") {
      quote = c
      has = true
    } else if (c === '\\' && i + 1 < line.length) {
      cur += line[++i]
      has = true
    } else if (c === ' ' || c === '\t') word()
    else if (c === '&' || c === '|' || c === ';') command()
    else if (c === '#' && !has) break
    else {
      cur += c
      has = true
    }
  }
  command()
  return cmds
}

// --- Dockerfile ----------------------------------------------------------------------------------------------------

interface Instruction {
  op: string
  args: string
  line: number
}

function dockerInstructions(text: string): Instruction[] {
  const out: Instruction[] = []
  const lines = text.split('\n')
  for (let i = 0; i < lines.length && out.length < 5000; i++) {
    let cur = lines[i].replace(/\r$/, '').trim()
    if (cur === '' || cur[0] === '#') continue
    const line = i + 1
    while (cur.endsWith('\\') && i + 1 < lines.length) {
      cur = cur.slice(0, -1).trimEnd()
      i++
      const next = lines[i].replace(/\r$/, '').trim()
      cur += next[0] === '#' ? '\\' : ' ' + next
    }
    if (cur.endsWith('\\')) cur = cur.slice(0, -1).trimEnd()
    const m = /^([A-Za-z]+)\s*([\s\S]*)$/.exec(cur)
    if (!m) continue
    const op = m[1].toUpperCase()
    out.push({ op, args: m[2], line })
    const here = op === 'RUN' || op === 'COPY' || op === 'ADD' ? /<<-?\s*["']?([A-Za-z_]\w*)["']?/.exec(m[2]) : null
    if (here && !m[2].includes('<<<')) {
      // skip the heredoc body so its lines are not read as instructions
      while (i + 1 < lines.length && lines[++i].trim() !== here[1]) continue
    }
  }
  return out
}

function dockerName(path: string): string {
  const base = basename(path)
  const lower = base.toLowerCase()
  const variant = lower.startsWith('dockerfile.') ? base.slice(11) : lower.endsWith('.dockerfile') ? base.slice(0, -11) : ''
  const dir = basename(dirOf(path))
  if (!variant) return dir || 'Dockerfile'
  return dir ? `${dir} · ${variant}` : variant
}

/** `["a", "b"]` or `a b` -> words. */
function instructionWords(args: string): string[] {
  const t = args.trim()
  if (t.startsWith('[')) {
    try {
      const v = JSON.parse(t) as unknown
      if (Array.isArray(v)) return v.map(String)
    } catch {
      // not JSON after all; read it as shell words
    }
  }
  return shellCommands(t).flat()
}

function dockerfileAsset(cx: Ctx, file: InputFile): void {
  const path = file.path
  const a = mkAsset(`docker:${path}`, 'dockerfile', dockerName(path), 'Dockerfile', path, 1)
  const context = cx.contexts.get(path) ?? { dir: dirOf(path), by: '' }
  const note = context.by ? `the build context set by ${context.by}` : "the Dockerfile's folder (assumed build context)"
  const args = new Map<string, string>()
  const stages = new Set<string>()
  let stageCount = 0
  let finalImage = ''
  let workdir = ''
  let cmd: Instruction | undefined
  let entry: Instruction | undefined
  let exposed: string[] = []

  for (const ins of dockerInstructions(file.text ?? '')) {
    if (ins.op === 'ARG') {
      const m = /^([A-Za-z_]\w*)=(\S*)/.exec(ins.args.trim())
      if (m) args.set(m[1], m[2].replace(/^["']|["']$/g, ''))
    } else if (ins.op === 'FROM') {
      const w = ins.args.split(/\s+/).filter((x) => x !== '' && !x.startsWith('--'))
      const resolved = w[0] ? substitute(w[0], args) : null
      const lower = resolved?.toLowerCase() ?? ''
      if (resolved && !stages.has(lower) && lower !== 'scratch') addImage(a, resolved)
      finalImage = resolved ?? w[0] ?? ''
      if (w[1]?.toLowerCase() === 'as' && w[2]) stages.add(w[2].toLowerCase())
      stageCount++
      cmd = undefined
      entry = undefined
      workdir = ''
      exposed = []
    } else if (ins.op === 'CMD') cmd = ins
    else if (ins.op === 'ENTRYPOINT') entry = ins
    else if (ins.op === 'WORKDIR') workdir = ins.args.trim()
    else if (ins.op === 'EXPOSE') exposed.push(...ins.args.split(/\s+/))
    else if ((ins.op === 'COPY' || ins.op === 'ADD') && a.refs.length < MAX_REFS) {
      const words = instructionWords(ins.args)
      if (words.some((w) => w.startsWith('--from'))) continue
      const operands = words.filter((w) => !w.startsWith('--'))
      for (const src of operands.slice(0, -1)) {
        if (/^(?:[a-z][a-z0-9+.-]*:\/\/|git@)/i.test(src) || src.includes('<<')) continue
        const p = existingPath(cx, context.dir, src)
        if (p !== null) addRef(a, 'builds', p, `${ins.op} ${src} from ${note}`, ins.line)
      }
    }
  }

  for (const [e, why] of [[entry, 'Dockerfile ENTRYPOINT'], [cmd, 'Dockerfile CMD']] as const) {
    if (e) addEntry(a, instructionWords(e.args).join(' '), e.line, why)
  }
  for (const p of exposed) {
    const m = /^(\d{1,5})(?:\/(tcp|udp))?$/i.exec(p)
    if (m) addPort(a, m[2]?.toLowerCase() === 'udp' ? `${m[1]}/udp` : m[1])
  }
  a.subtitle = ['Dockerfile', stageCount > 1 ? `${stageCount} stages` : '', finalImage].filter(Boolean).join(' · ')
  if (stageCount > 1) addDetail(a, `multi-stage build: ${stageCount} stages`)
  addDetail(a, workdir && `WORKDIR ${workdir}`)
  addDetail(a, cx.contexts.has(path) && `build context: ${context.dir || '/'} (${context.by})`)
  publish(cx, a)
}

// --- Docker Compose ------------------------------------------------------------------------------------------------

function composePort(v: YamlValue): string | undefined {
  if (isMap(v)) {
    const target = str(v.target)
    const published = str(v.published)
    return target ? (published ? `${published}:${target}` : target) : undefined
  }
  return str(v)
}

function composeFile(cx: Ctx, file: InputFile): void {
  const parsed = yamlOf(cx, file)
  if (!parsed) return
  const dir = dirOf(file.path)
  parsed.docs.forEach((doc, di) => {
    const services = isMap(doc) ? doc.services : undefined
    if (!isMap(services)) return
    for (const name of Object.keys(services)) {
      const svc = services[name]
      if (!isMap(svc)) continue
      const at = (...p: Path): number => parsed.lineOf(di, ['services', name, ...p])
      const a = mkAsset(`compose:${file.path}#${name}`, 'compose', name, '', file.path, at())
      const parts: string[] = []

      const image = typeof svc.image === 'string' ? svc.image : undefined
      if (image) {
        parts.push(`image ${image}`)
        addImage(a, substitute(image))
      }

      const build = svc.build
      const buildCtx = typeof build === 'string' ? build : isMap(build) ? (str(build.context) ?? '.') : undefined
      if (buildCtx !== undefined) {
        parts.push(`build ${buildCtx}`)
        const ctxDir = resolvePath(dir, substitute(buildCtx) ?? '$')
        const line = at('build')
        if (ctxDir !== null) {
          const ctxExists = exists(cx, ctxDir)
          addRef(a, 'builds', ctxDir, `build context of service ${name}`, line)
          if (!ctxExists) addFinding(cx, `Compose service "${name}" builds from "${buildCtx}", which is not in the repository`, file.path, line)
          const inline = isMap(build) && build.dockerfile_inline !== undefined
          const dfRaw = isMap(build) ? str(build.dockerfile) : undefined
          const dockerfile = inline ? null : resolvePath(ctxDir, substitute(dfRaw ?? 'Dockerfile') ?? '$')
          if (dockerfile !== null) {
            addRef(a, 'builds', dockerfile, `Dockerfile of service ${name}`, at('build', 'dockerfile') || line)
            if (cx.byPath.has(dockerfile)) {
              addNeed(a, `docker:${dockerfile}`, `builds ${basename(dockerfile)}`)
              if (!cx.contexts.has(dockerfile)) cx.contexts.set(dockerfile, { dir: ctxDir, by: `compose service ${name}` })
            } else if (ctxExists) {
              addFinding(cx, `Compose service "${name}" uses Dockerfile "${dfRaw ?? 'Dockerfile'}", which is not in "${ctxDir || '/'}"`, file.path, line)
            }
          }
        }
        if (isMap(build) && typeof build.target === 'string') addDetail(a, `build target ${build.target}`)
      }
      a.subtitle = ['Docker Compose service', ...parts].join(' · ')

      for (const p of [...list(svc.ports), ...list(svc.expose)]) addPort(a, composePort(p))

      const deps = svc.depends_on
      const depNames = Array.isArray(deps) ? strList(deps) : keysOf(deps)
      for (const d of depNames) {
        const cond = isMap(deps) && isMap(deps[d]) ? str((deps[d] as Dict).condition) : undefined
        addNeed(a, `compose:${file.path}#${d}`, `depends_on${cond ? ` (${cond})` : ''}`)
      }

      for (const key of ['entrypoint', 'command'] as const) {
        const v = svc[key]
        const text = typeof v === 'string' ? v : Array.isArray(v) ? strList(v).join(' ') : ''
        if (text) addEntry(a, text, at(key), `compose ${key}`)
      }

      for (const vol of list(svc.volumes)) {
        const src = isMap(vol) ? (vol.type === 'bind' ? str(vol.source) : undefined) : str(vol)?.split(':')[0]
        if (src === undefined || !/^\.{1,2}(?:\/|$)/.test(src)) continue
        const p = resolvePath(dir, src)
        if (p !== null && exists(cx, p)) addRef(a, 'mounts', p, `volume mounted into service ${name}`, at('volumes'))
      }

      const env = svc.environment
      const envCount = Array.isArray(env) ? env.length : keysOf(env).length
      if (envCount > 0) addDetail(a, `${envCount} env vars`)
      const envFiles = typeof svc.env_file === 'string' ? 1 : list(svc.env_file).length
      if (envFiles > 0) addDetail(a, `${envFiles} env file${envFiles === 1 ? '' : 's'}`)
      const profiles = strList(svc.profiles)
      if (profiles.length > 0) addDetail(a, `profiles: ${profiles.join(', ')}`)
      if (svc.healthcheck !== undefined) addDetail(a, 'healthcheck')
      if (typeof svc.restart === 'string') addDetail(a, `restart: ${svc.restart}`)
      publish(cx, a)
    }
  })
}

// --- Kubernetes ----------------------------------------------------------------------------------------------------

const WORKLOAD_KINDS = new Set(['Deployment', 'StatefulSet', 'DaemonSet', 'Job', 'CronJob', 'Pod', 'ReplicaSet'])
const PASSIVE_KINDS = new Set(['ConfigMap', 'Secret', 'PersistentVolumeClaim', 'HorizontalPodAutoscaler'])

function looksLikeKubernetes(file: InputFile): boolean {
  const t = file.text ?? ''
  if (/\.json$/i.test(file.path)) return /"apiVersion"\s*:/.test(t) && /"kind"\s*:/.test(t)
  if (/(?:^|\/)templates\/.+\.ya?ml$/i.test(file.path) && t.includes('{{')) return false
  return /^apiVersion:/m.test(t) && /^kind:/m.test(t)
}

function labelMap(v: YamlValue | undefined): Record<string, string> {
  const out: Record<string, string> = Object.create(null) as Record<string, string>
  if (isMap(v)) for (const k of Object.keys(v)) out[k] = str(v[k]) ?? ''
  return out
}

function kubernetesFile(cx: Ctx, file: InputFile): void {
  const parsed = yamlOf(cx, file)
  if (!parsed) return
  const path = file.path
  const passive: Array<{ kind: string; name: string; line: number }> = []
  let made = 0

  parsed.docs.forEach((doc, di) => {
    if (!isMap(doc)) return
    const kind = str(doc.kind)
    if (!kind || typeof doc.apiVersion !== 'string') return
    const meta = isMap(doc.metadata) ? doc.metadata : {}
    const name = (str(meta.name) ?? str(meta.generateName) ?? kind).replace(/-$/, '')
    const ns = str(meta.namespace) ?? ''
    const at = (...p: Path): number => parsed.lineOf(di, p)
    const base = at() || 1
    const id = `k8s:${path}#${kind}/${name}`

    if (WORKLOAD_KINDS.has(kind)) {
      const tpl: Path = kind === 'Pod' ? [] : kind === 'CronJob' ? ['spec', 'jobTemplate', 'spec', 'template'] : ['spec', 'template']
      const podPath: Path = kind === 'Pod' ? ['spec'] : [...tpl, 'spec']
      const pod = dig(doc, ...podPath)
      const a = mkAsset(id, 'kubernetes', name, '', path, base)
      const names: string[] = []
      for (const group of ['initContainers', 'containers'] as const) {
        list(dig(pod, group)).forEach((c, ci) => {
          if (!isMap(c)) return
          const cname = str(c.name) ?? `container ${ci + 1}`
          if (group === 'containers') names.push(cname)
          addImage(a, str(c.image))
          for (const p of list(c.ports)) {
            if (!isMap(p)) continue
            const num = str(p.containerPort)
            if (num) addPort(a, str(p.protocol)?.toUpperCase() === 'UDP' ? `${num}/udp` : num)
          }
          const cmd = [...strList(c.command), ...strList(c.args)].join(' ')
          if (cmd) {
            const cmdLine = at(...podPath, group, ci, c.command !== undefined ? 'command' : 'args')
            addEntry(a, `${cname}: ${cmd}`, cmdLine, `${group === 'initContainers' ? 'init ' : ''}container command`)
          }
        })
      }
      const imgs = a.images.length
      a.subtitle = `Kubernetes ${kind}${imgs > 0 ? ` · ${a.images[0]}` : ''}${imgs > 1 ? ` +${imgs - 1}` : ''}`
      const replicas = dig(doc, 'spec', 'replicas')
      if (replicas !== undefined && typeof replicas !== 'object') addDetail(a, `replicas: ${String(replicas)}`)
      if (kind === 'CronJob') {
        const sched = str(dig(doc, 'spec', 'schedule'))
        if (sched) {
          addDetail(a, `schedule: ${sched}`)
          addEntry(a, `schedule ${sched}`, at('spec', 'schedule'), 'CronJob schedule')
        }
      }
      if (ns) addDetail(a, `namespace ${ns}`)
      if (names.length > 0) addDetail(a, `containers: ${names.join(', ')}`)
      const sa = str(dig(pod, 'serviceAccountName'))
      if (sa) addDetail(a, `service account ${sa}`)
      publish(cx, a)
      made++
      cx.k8s.workloads.push({ asset: a, ns, labels: labelMap(dig(doc, ...tpl, 'metadata', 'labels')) })
    } else if (kind === 'Service') {
      const spec = isMap(doc.spec) ? doc.spec : {}
      const type = str(spec.type) ?? 'ClusterIP'
      const a = mkAsset(id, 'kubernetes', name, `Kubernetes Service · ${type}`, path, base)
      for (const p of list(spec.ports)) {
        if (!isMap(p)) continue
        const port = str(p.port)
        const target = str(p.targetPort)
        if (port) addPort(a, target && target !== port ? `${port}:${target}` : port)
      }
      if (ns) addDetail(a, `namespace ${ns}`)
      if (typeof spec.externalName === 'string') addDetail(a, `external name ${spec.externalName}`)
      const selector = labelMap(spec.selector)
      const pairs = Object.keys(selector)
      if (pairs.length > 0) addDetail(a, `selects ${pairs.slice(0, 3).map((k) => `${k}=${selector[k]}`).join(', ')}`)
      publish(cx, a)
      made++
      cx.k8s.services.push({ asset: a, ns, name, selector, line: at('spec', 'selector') || base })
    } else if (kind === 'Ingress') {
      const spec = isMap(doc.spec) ? doc.spec : {}
      const a = mkAsset(id, 'kubernetes', name, 'Kubernetes Ingress', path, base)
      const backends: K8sIngress['backends'] = []
      const backendName = (b: YamlValue | undefined): string | undefined => str(dig(b, 'service', 'name')) ?? str(dig(b, 'serviceName'))
      const def = backendName(spec.defaultBackend)
      if (def) backends.push({ service: def, line: at('spec', 'defaultBackend') || base })
      list(spec.rules).forEach((rule, ri) => {
        const host = str(dig(rule, 'host')) ?? '*'
        list(dig(rule, 'http', 'paths')).forEach((p, pi) => {
          const svc = backendName(dig(p, 'backend'))
          const route = `${host}${str(dig(p, 'path')) ?? '/'}`
          addDetail(a, svc ? `${route} → ${svc}` : route)
          if (svc) backends.push({ service: svc, line: at('spec', 'rules', ri, 'http', 'paths', pi, 'backend') || base })
        })
      })
      const hosts = list(spec.rules).map((r) => str(dig(r, 'host'))).filter((h): h is string => !!h)
      if (hosts.length > 0) a.subtitle = `Kubernetes Ingress · ${hosts.slice(0, 2).join(', ')}${hosts.length > 2 ? ` +${hosts.length - 2}` : ''}`
      if (typeof spec.ingressClassName === 'string') addDetail(a, `class ${spec.ingressClassName}`)
      publish(cx, a)
      made++
      cx.k8s.ingresses.push({ asset: a, ns, name, backends })
    } else if (PASSIVE_KINDS.has(kind) && passive.length < 40) {
      passive.push({ kind, name, line: base })
    }
  })

  if (made === 0 && passive.length > 0) {
    const kinds = [...new Set(passive.map((p) => p.kind))]
    const a = mkAsset(`k8s:${path}#config`, 'kubernetes', 'config & storage', `Kubernetes ${kinds.join(', ')}`, path, passive[0].line)
    // names only: Secret and ConfigMap data is never read
    for (const p of passive) addDetail(a, `${p.kind} ${p.name}`)
    publish(cx, a)
  }
}

/** Resolves Services to workloads and Ingresses to Services once every manifest has been read. */
function linkKubernetes(cx: Ctx): void {
  const { workloads, services, ingresses } = cx.k8s
  for (const s of services) {
    const keys = Object.keys(s.selector)
    if (keys.length === 0) continue
    const hits = workloads.filter((w) => w.ns === s.ns && keys.every((k) => w.labels[k] === s.selector[k]))
    for (const w of hits) addNeed(s.asset, w.asset.id, 'selector matches its pod labels')
    if (hits.length === 0) {
      addFinding(
        cx,
        `Service "${s.name}" selects pods (${keys.slice(0, 3).map((k) => `${k}=${s.selector[k]}`).join(', ')}) that no workload in the repository defines`,
        s.asset.path,
        s.line
      )
    }
  }
  for (const ing of ingresses) {
    for (const b of ing.backends) {
      const svc = services.find((s) => s.name === b.service && s.ns === ing.ns)
      if (svc) addNeed(ing.asset, svc.asset.id, `routes to Service ${b.service}`)
      else addFinding(cx, `Ingress "${ing.name}" routes to Service "${b.service}", which is not defined in the repository`, ing.asset.path, b.line)
    }
  }
  for (const s of services) {
    for (const w of workloads) if (s.asset.needs.some((n) => n.id === w.asset.id)) addDetail(w.asset, `exposed by Service ${s.name}`)
  }
}

// --- Helm ----------------------------------------------------------------------------------------------------------

function helmChart(cx: Ctx, file: InputFile): void {
  const parsed = yamlOf(cx, file)
  const doc = parsed?.docs[0]
  if (!parsed || !isMap(doc) || typeof doc.name !== 'string') return
  const dir = dirOf(file.path)
  const version = str(doc.version)
  const a = mkAsset(`helm:${file.path}`, 'helm', doc.name, `Helm chart${version ? ` · v${version}` : ''}`, file.path, parsed.lineOf(0, ['name']))
  if (version) addDetail(a, `version ${version}`)
  const app = str(doc.appVersion)
  if (app) addDetail(a, `appVersion ${app}`)
  if (typeof doc.type === 'string' && doc.type !== 'application') addDetail(a, `type ${doc.type}`)
  const deps = list(doc.dependencies).filter(isMap)
  const depNames = deps.map((d) => str(d.name)).filter((n): n is string => !!n)
  if (depNames.length > 0) addDetail(a, `dependencies: ${depNames.slice(0, 6).join(', ')}${depNames.length > 6 ? ', …' : ''}`)
  deps.forEach((d, i) => {
    const repo = str(d.repository)
    if (!repo?.startsWith('file://')) return
    const target = resolvePath(dir, repo.slice(7))
    if (target === null || !exists(cx, target)) return
    const line = parsed.lineOf(0, ['dependencies', i])
    addRef(a, 'deploys', target, `local subchart ${str(d.name) ?? ''}`.trim(), line)
    addNeed(a, `helm:${target}/Chart.yaml`, `subchart ${str(d.name) ?? ''}`.trim())
  })
  publish(cx, a)
}

// --- Terraform -----------------------------------------------------------------------------------------------------

interface TfBlock {
  type: string
  labels: string[]
  line: number
  body: string
}

/** Offset just past the string that starts at `i`; `${ ... }` interpolations may contain strings of their own. */
function tfSkipString(t: string, i: number, depth: number): number {
  for (i++; i < t.length; i++) {
    const c = t[i]
    if (c === '\\') i++
    else if (c === '"') return i + 1
    else if ((c === '$' || c === '%') && t[i + 1] === '{' && depth < 16) i = tfSkipBraces(t, i + 1, depth + 1) - 1
    else if (c === '\n' && depth === 0) return i
  }
  return t.length
}

/** Offset just past the `}` matching the `{` at `i`, ignoring braces in strings, comments and heredocs. */
function tfSkipBraces(t: string, i: number, depth: number): number {
  let open = 0
  for (; i < t.length; i++) {
    const c = t[i]
    if (c === '{') open++
    else if (c === '}') {
      if (--open <= 0) return i + 1
    } else if (c === '"') i = tfSkipString(t, i, depth) - 1
    else if (c === '#' || (c === '/' && t[i + 1] === '/')) i = lineEnd(t, i) - 1
    else if (c === '/' && t[i + 1] === '*') {
      const e = t.indexOf('*/', i + 2)
      i = e < 0 ? t.length : e + 1
    } else if (c === '<' && t[i + 1] === '<') i = tfSkipHeredoc(t, i) - 1
  }
  return t.length
}

function lineEnd(t: string, i: number): number {
  const e = t.indexOf('\n', i)
  return e < 0 ? t.length : e
}

function tfSkipHeredoc(t: string, i: number): number {
  const m = /<<-?([A-Za-z_]\w*)[ \t]*\r?\n/y
  m.lastIndex = i
  const hit = m.exec(t)
  if (!hit) return i + 2
  let p = i + hit[0].length
  while (p < t.length) {
    const e = lineEnd(t, p)
    if (t.slice(p, e).trim() === hit[1]) return e
    p = e + 1
  }
  return t.length
}

function tfBlocks(text: string): TfBlock[] {
  const out: TfBlock[] = []
  const starts = lineStarts(text)
  const n = text.length
  const ident = /[A-Za-z_][\w-]*/y
  let i = 0
  while (i < n && out.length < 4000) {
    const c = text[i]
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n') i++
    else if (c === '#' || (c === '/' && text[i + 1] === '/')) i = lineEnd(text, i)
    else if (c === '/' && text[i + 1] === '*') {
      const e = text.indexOf('*/', i + 2)
      i = e < 0 ? n : e + 2
    } else {
      ident.lastIndex = i
      const head = ident.exec(text)
      if (!head) {
        i = lineEnd(text, i) + 1
        continue
      }
      const start = i
      i += head[0].length
      const labels: string[] = []
      for (;;) {
        while (text[i] === ' ' || text[i] === '\t') i++
        if (text[i] === '"') {
          const e = tfSkipString(text, i, 0)
          labels.push(text.slice(i + 1, Math.max(i + 1, e - 1)))
          i = e
        } else {
          ident.lastIndex = i
          const l = ident.exec(text)
          if (!l) break
          labels.push(l[0])
          i += l[0].length
        }
        if (labels.length > 4) break
      }
      if (text[i] === '{') {
        const end = tfSkipBraces(text, i, 0)
        out.push({ type: head[0], labels, line: lineAt(starts, start), body: text.slice(i + 1, Math.max(i + 1, end - 1)) })
        i = end
      } else i = lineEnd(text, i)
    }
  }
  return out
}

function topCounts(counts: ReadonlyMap<string, number>, shown: number): string {
  const sorted = [...counts].sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1))
  const parts = sorted.slice(0, shown).map(([k, v]) => (v > 1 ? `${k} ×${v}` : k))
  return parts.join(', ') + (sorted.length > shown ? ', …' : '')
}

function terraform(cx: Ctx, files: InputFile[]): void {
  const byDir = new Map<string, InputFile[]>()
  for (const f of files) {
    const d = dirOf(f.path)
    const group = byDir.get(d)
    if (group) group.push(f)
    else byDir.set(d, [f])
  }
  for (const [dir, group] of byDir) {
    const primary = group.find((f) => basename(f.path).toLowerCase() === 'main.tf') ?? group[0]
    const types = new Map<string, number>()
    const providers = new Set<string>()
    let resources = 0
    let data = 0
    let modules = 0
    let backend = ''
    let first: { path: string; line: number } | undefined
    const a = mkAsset(`tf:${dir || '.'}`, 'terraform', dir ? basename(dir) : 'root', '', primary.path, 1)
    for (const f of group) {
      for (const b of tfBlocks(f.text ?? '')) {
        if ((b.type === 'resource' || b.type === 'data') && b.labels.length >= 2) {
          if (b.type === 'resource') {
            resources++
            types.set(b.labels[0], (types.get(b.labels[0]) ?? 0) + 1)
          } else data++
          providers.add(b.labels[0].split('_')[0])
          if (!first && f === primary && b.type === 'resource') first = { path: f.path, line: b.line }
        } else if (b.type === 'provider' && b.labels[0]) providers.add(b.labels[0])
        else if (b.type === 'terraform') {
          const m = /^\s*backend\s+"([^"]+)"/m.exec(b.body)
          if (m) backend = m[1]
        } else if (b.type === 'module') {
          modules++
          const src = /^\s*source\s*=\s*"([^"]*)"/m.exec(b.body)?.[1]
          if (src && /^\.{1,2}\//.test(src)) {
            const target = resolvePath(dirOf(f.path), src)
            if (target !== null && exists(cx, target)) {
              addRef(a, 'deploys', target, `module "${b.labels[0] ?? ''}" source ${src} (${f.path}:${b.line})`, f === primary ? b.line : 1)
              addNeed(a, `tf:${target || '.'}`, `module "${b.labels[0] ?? ''}" from ${src}`)
            }
          }
        }
      }
    }
    if (first) a.line = first.line
    a.subtitle = `Terraform module · ${resources} resource${resources === 1 ? '' : 's'}`
    if (resources > 0) addDetail(a, `${resources} resources: ${topCounts(types, 4)}`)
    if (data > 0) addDetail(a, `${data} data source${data === 1 ? '' : 's'}`)
    if (modules > 0) addDetail(a, `${modules} module call${modules === 1 ? '' : 's'}`)
    if (providers.size > 0) addDetail(a, `providers: ${[...providers].sort().slice(0, 6).join(', ')}`)
    if (backend) addDetail(a, `state backend: ${backend}`)
    if (group.length > 1) addDetail(a, `${group.length} .tf files`)
    publish(cx, a)
  }
}

// --- Bicep ---------------------------------------------------------------------------------------------------------

function bicepFile(cx: Ctx, file: InputFile): void {
  const text = (file.text ?? '').replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
  const lines = text.split('\n')
  const dir = dirOf(file.path)
  const types = new Map<string, number>()
  let resources = 0
  let modules = 0
  let params = 0
  let outputs = 0
  let scope = ''
  let first = 0
  const a = mkAsset(`bicep:${file.path}`, 'bicep', basename(file.path).replace(/\.bicep$/i, ''), '', file.path, 1)
  lines.forEach((raw, i) => {
    const line = raw.replace(/\/\/.*$/, '')
    let m = /^\s*resource\s+\w+\s+'([^'@]+)(?:@[^']*)?'/.exec(line)
    if (m) {
      resources++
      types.set(m[1], (types.get(m[1]) ?? 0) + 1)
      if (!first) first = i + 1
      return
    }
    m = /^\s*module\s+(\w+)\s+'([^']+)'/.exec(line)
    if (m) {
      modules++
      const src = m[2]
      if (/^(?:br|ts)[/:]/.test(src)) addDetail(a, `module ${m[1]} from registry ${src.replace(/^(?:br|ts)[/:]/, '')}`)
      else {
        const target = resolvePath(dir, src)
        if (target !== null && cx.byPath.has(target)) {
          addRef(a, 'deploys', target, `module ${m[1]}`, i + 1)
          addNeed(a, `bicep:${target}`, `module ${m[1]}`)
        }
      }
      return
    }
    if (/^\s*(?:@[\w.]+(?:\([^)]*\))?\s+)*param\s+\w+/.test(line)) params++
    else if (/^\s*output\s+\w+/.test(line)) outputs++
    else if ((m = /^\s*targetScope\s*=\s*'(\w+)'/.exec(line))) scope = m[1]
  })
  if (first) a.line = first
  a.subtitle = `Bicep · ${resources} resource${resources === 1 ? '' : 's'}${modules > 0 ? ` · ${modules} module${modules === 1 ? '' : 's'}` : ''}`
  if (resources > 0) addDetail(a, `${resources} resources: ${topCounts(types, 4)}`)
  if (modules > 0) addDetail(a, `${modules} module${modules === 1 ? '' : 's'}`)
  if (params > 0) addDetail(a, `${params} param${params === 1 ? '' : 's'}`)
  if (outputs > 0) addDetail(a, `${outputs} output${outputs === 1 ? '' : 's'}`)
  if (scope) addDetail(a, `targetScope ${scope}`)
  publish(cx, a)
}

// --- CI/CD ---------------------------------------------------------------------------------------------------------

/** Joins `\`-continued lines; `idx` is the physical line offset inside the script where the command starts. */
function logicalLines(script: string): Array<{ text: string; idx: number }> {
  const out: Array<{ text: string; idx: number }> = []
  const lines = script.split('\n')
  for (let i = 0; i < lines.length && out.length < 400; i++) {
    const start = i
    let text = lines[i].replace(/\r$/, '')
    while (/\\\s*$/.test(text) && i + 1 < lines.length) text = text.replace(/\\\s*$/, ' ') + lines[++i].replace(/\r$/, '')
    if (text.trim() !== '') out.push({ text, idx: start })
  }
  return out
}

/** The command words with wrappers (`sudo`, `npx`, `env X=1`) stripped. */
function bareCommand(words: string[]): string[] {
  let i = 0
  while (i < words.length && (/^(?:sudo|npx|time|exec|nohup)$/.test(words[i]) || /^[A-Za-z_]\w*=/.test(words[i]) || words[i] === '-y' || words[i] === '--yes')) i++
  return words.slice(i)
}

const DEPLOY_COMMANDS: Array<[RegExp, (m: RegExpExecArray) => string]> = [
  [/^azd (up|deploy|provision)\b/, (m) => `azd ${m[1]}`],
  [/^az (?:\S+ )*?(?:deploy|deployment|up)\b/, (m) => m[0]],
  [/^kubectl (apply|rollout|replace)\b/, (m) => `kubectl ${m[1]}`],
  [/^terraform (?:-chdir=\S+ )?apply\b/, () => 'terraform apply'],
  [/^(?:flyctl|fly) deploy\b/, () => 'flyctl deploy'],
  [/^vercel(?: deploy| --prod| -p|$)/, () => 'vercel'],
  [/^netlify deploy\b/, () => 'netlify deploy'],
  [/^gh release\b/, () => 'gh release'],
  [/^helm (?:upgrade|install)\b/, (m) => m[0]],
  [/^(?:serverless|sls) deploy\b/, () => 'serverless deploy'],
  [/^sam deploy\b/, () => 'sam deploy'],
  [/^firebase deploy\b/, () => 'firebase deploy'],
  [/^wrangler (?:deploy|publish)\b/, () => 'wrangler deploy'],
  [/^cdk deploy\b/, () => 'cdk deploy'],
  [/^pulumi up\b/, () => 'pulumi up']
]

const FLAG_VALUE_OPTIONS = new Set([
  ...['-t', '--tag', '--build-arg', '--target', '--platform', '--label', '--secret'],
  ...['--cache-from', '--cache-to', '-o', '--output', '--network', '--progress', '--add-host', '--ssh']
])

interface Where {
  cx: Ctx
  a: InfraAsset
  line: number
  via: string
}

/** Records a path a command works on (only when it exists in the repository). */
function hit(w: Where, kind: InfraRef['kind'], base: string, rel: string | undefined, why: string): string | null {
  if (!rel) return null
  const p = existingPath(w.cx, base, rel.split('::')[0])
  if (p === null) return null
  if (p !== '') addRef(w.a, kind, p, `${why} (${w.via})`, w.line)
  return p
}

function dockerBuild(w: Where, words: string[], base: string): void {
  let file: string | undefined
  let ctx: string | undefined
  for (let i = 0; i < words.length; i++) {
    const t = words[i]
    if (t === '-f' || t === '--file') file = words[++i]
    else if (t.startsWith('--file=')) file = t.slice(7)
    else if (FLAG_VALUE_OPTIONS.has(t)) i++
    else if (!t.startsWith('-')) ctx = t
  }
  const ctxDir = ctx !== undefined ? existingPath(w.cx, base, ctx) : null
  if (ctxDir === null) return
  if (ctxDir !== '') addRef(w.a, 'builds', ctxDir, `docker build context (${w.via})`, w.line)
  const dockerfile = resolvePath(file !== undefined ? base : ctxDir, file ?? 'Dockerfile')
  if (dockerfile !== null && w.cx.byPath.has(dockerfile)) {
    addRef(w.a, 'builds', dockerfile, `docker build -f ${file ?? 'Dockerfile'} (${w.via})`, w.line)
    addNeed(w.a, `docker:${dockerfile}`, `builds ${basename(dockerfile)}`)
    if (!w.cx.contexts.has(dockerfile)) w.cx.contexts.set(dockerfile, { dir: ctxDir, by: w.via })
  }
}

/** Reads one command; returns the directory later commands of the same script run in (null when unknown). */
function scriptCommand(w: Where, raw: string[], cwd: string | null): string | null {
  const words = bareCommand(raw)
  if (words.length === 0) return cwd
  const cmd = words[0]
  const rest = words.slice(1)
  const flag = (...names: string[]): string | undefined => {
    for (let i = 0; i < rest.length; i++) {
      for (const n of names) {
        if (rest[i] === n) return rest[i + 1]
        if (rest[i].startsWith(`${n}=`)) return rest[i].slice(n.length + 1)
      }
    }
    return undefined
  }
  const positional = rest.filter((t) => !t.startsWith('-'))

  if (cmd === 'cd' || cmd === 'pushd') {
    const target = positional[0]
    const dir = target !== undefined && cwd !== null ? resolvePath(cwd, target) : null
    if (dir === null || !exists(w.cx, dir)) return null
    if (dir !== '') addRef(w.a, 'builds', dir, `cd ${target} (${w.via})`, w.line)
    return dir
  }
  if (cwd === null) return cwd

  const joined = words.join(' ')
  for (const [re, label] of DEPLOY_COMMANDS) {
    const m = re.exec(joined)
    if (!m) continue
    addDetail(w.a, `deploys with ${scrub(label(m))}`)
    const chdir = /-chdir=(\S+)/.exec(joined)?.[1]
    const target = chdir ? resolvePath(cwd, chdir) : cwd
    if (target !== null && target !== '' && exists(w.cx, target)) addRef(w.a, 'deploys', target, `${label(m)} (${w.via})`, w.line)
    break
  }

  if (cmd === 'npm' || cmd === 'yarn' || cmd === 'pnpm' || cmd === 'bun') {
    hit(w, 'builds', cwd, flag('--prefix', '--cwd', '-C', '--dir', '--workspace-root'), `${cmd} project`)
  } else if (cmd === 'make' || cmd === 'gmake') {
    hit(w, 'builds', cwd, flag('-C', '--directory'), 'make -C')
  } else if (cmd === 'dotnet' && /^(?:build|test|publish|restore|run|pack|msbuild)$/.test(rest[0] ?? '')) {
    const target = [flag('--project', '-p'), ...positional.slice(1)].find((t) => t !== undefined && existingPath(w.cx, cwd, t) !== null)
    hit(w, 'builds', cwd, target, `dotnet ${rest[0]}`)
  } else if (cmd === 'pytest' || (/^python3?$/.test(cmd) && rest[0] === '-m' && rest[1] === 'pytest')) {
    const target = positional.slice(cmd === 'pytest' ? 0 : 2).find((t) => existingPath(w.cx, cwd, t.split('::')[0]) !== null)
    hit(w, 'builds', cwd, target, 'pytest')
  } else if (cmd === 'go' && /^(?:build|test|run|vet|install)$/.test(rest[0] ?? '')) {
    const target = flag('-C') ?? positional.slice(1).find((t) => /^\.\/./.test(t) && !t.startsWith('./...'))
    hit(w, 'builds', cwd, target, `go ${rest[0]}`)
  } else if (cmd === 'cargo') {
    const manifest = flag('--manifest-path')
    if (manifest) hit(w, 'builds', cwd, dirOf(toPosix(manifest)) || undefined, 'cargo --manifest-path')
  } else if (cmd === 'mvn' || cmd === './mvnw' || cmd === 'mvnw') {
    const f = flag('-f', '--file')
    if (f) hit(w, 'builds', cwd, /\.xml$/i.test(f) ? dirOf(toPosix(f)) || undefined : f, 'maven -f')
  } else if (cmd === 'gradle' || cmd === './gradlew' || cmd === 'gradlew') {
    hit(w, 'builds', cwd, flag('-p', '--project-dir'), 'gradle -p')
  } else if (cmd === 'docker' || cmd === 'docker-compose' || cmd === 'podman') {
    const isCompose = cmd === 'docker-compose' || rest[0] === 'compose'
    if (isCompose) hit(w, 'runs', cwd, flag('-f', '--file'), 'docker compose -f')
    else if (rest[0] === 'build' || (rest[0] === 'buildx' && rest[1] === 'build')) dockerBuild(w, rest.slice(rest[0] === 'build' ? 1 : 2), cwd)
  } else if (cmd === 'kubectl') {
    hit(w, 'deploys', cwd, flag('-f', '--filename', '-k', '--kustomize'), 'kubectl manifests')
  } else if (cmd === 'helm' && /^(?:upgrade|install)$/.test(rest[0] ?? '')) {
    const chart = positional.slice(2).find((t) => existingPath(w.cx, cwd, t) !== null)
    hit(w, 'deploys', cwd, chart, 'helm chart')
  } else if (cmd === 'az') {
    hit(w, 'deploys', cwd, flag('--template-file', '-f'), 'az template')
  } else if (cmd === 'terraform') {
    const chdir = /^-chdir=(.+)$/.exec(rest[0] ?? '')?.[1]
    if (chdir) hit(w, 'deploys', cwd, chdir, 'terraform -chdir')
  }
  return cwd
}

/** Reads the commands of a shell script. `block` = the script is a multi-line block scalar (its text starts below the key line). */
function analyzeScript(w: Where, script: string, base: string | null, keyLine: number, block: boolean): void {
  let cwd = base
  const text = script.replace(/\$\{\{[^}]*\}\}/g, '$X')
  for (const l of logicalLines(text)) {
    const here: Where = { ...w, line: block ? keyLine + 1 + l.idx : keyLine + l.idx }
    for (const words of shellCommands(l.text)) cwd = scriptCommand(here, words, cwd)
  }
}

/** Repo path for a `working-directory`-like key: relative to the repo root, kept even when it is not among the inputs. */
function workingDir(rel: string | undefined): string | null | undefined {
  return rel === undefined ? undefined : resolvePath('', rel)
}

const DEPLOY_ACTION = new RegExp(
  '^(?:azure/(?:webapps-deploy|functions-action|functions-container-action|container-apps-deploy-action|static-web-apps-deploy|k8s-deploy|arm-deploy|spring-apps-deploy)' +
    '|aws-actions/(?!configure-aws-credentials|amazon-ecr-login)[\\w-]+|google-github-actions/deploy-[\\w-]+|helm/[\\w-]+' +
    '|cloudflare/wrangler-action|superfly/flyctl-actions|amondnet/vercel-action|nwtgck/actions-netlify|pulumi/actions|actions/deploy-pages' +
    '|softprops/action-gh-release|peaceiris/actions-gh-pages|jamesives/github-pages-deploy-action)$'
)
const DEPLOY_INPUTS = [
  ...['package', 'app-location', 'app_location', 'app-source-path', 'appsourcepath', 'source', 'directory'],
  ...['chart', 'template', 'working-directory', 'workingdirectory', 'project', 'path', 'manifests', 'folder']
]

function triggerNames(on: YamlValue | undefined): string[] {
  if (typeof on === 'string') return [on]
  if (Array.isArray(on)) return strList(on)
  return keysOf(on)
}

function triggerPaths(a: InfraAsset, parsed: Parsed, on: YamlValue | undefined): void {
  if (!isMap(on)) return
  for (const ev of ['push', 'pull_request', 'pull_request_target']) {
    const filter = on[ev]
    if (!isMap(filter)) continue
    list(filter.paths).forEach((g, gi) => {
      const glob = str(g)
      if (!glob || glob.startsWith('!')) return
      const p = resolvePath('', staticPrefix(glob) || '.')
      if (p) addRef(a, 'triggers-on', p, `${ev} paths ${glob}`, parsed.lineOf(0, ['on', ev, 'paths', gi]))
    })
  }
}

function workflowFile(cx: Ctx, file: InputFile): void {
  const parsed = yamlOf(cx, file)
  const doc = parsed?.docs[0]
  if (!parsed || !isMap(doc)) return
  const a = mkAsset(`workflow:${file.path}`, 'workflow', str(doc.name) ?? basename(file.path), '', file.path, 1)
  const on = doc.on
  const triggers = triggerNames(on)
  const onLine = parsed.lineOf(0, ['on'])
  for (const t of triggers) {
    if (t === 'schedule' && isMap(on)) {
      list(on.schedule).forEach((s, si) => {
        const cron = str(dig(s, 'cron'))
        addEntry(a, 'schedule', parsed.lineOf(0, ['on', 'schedule', si]), cron ? `cron ${cron}` : 'scheduled run')
      })
      if (!a.entries.some((e) => e.label === 'schedule')) addEntry(a, 'schedule', onLine, 'scheduled run')
    } else {
      addEntry(a, t, isMap(on) ? parsed.lineOf(0, ['on', t]) : onLine, 'workflow trigger')
    }
  }
  a.subtitle = `GitHub Actions${triggers.length > 0 ? ` · on ${triggers.slice(0, 4).join(', ')}${triggers.length > 4 ? ', …' : ''}` : ''}`
  triggerPaths(a, parsed, on)

  const jobs = isMap(doc.jobs) ? doc.jobs : {}
  const jobNames = Object.keys(jobs)
  const runners = new Set<string>()
  const environments = new Set<string>()
  const defaultWd = str(dig(doc, 'defaults', 'run', 'working-directory'))

  for (const job of jobNames.slice(0, 60)) {
    const j = jobs[job]
    if (!isMap(j)) continue
    const jAt = (...p: Path): number => parsed.lineOf(0, ['jobs', job, ...p])
    const ro = j['runs-on']
    for (const r of typeof ro === 'string' ? [ro] : Array.isArray(ro) ? strList(ro) : isMap(ro) ? [str(ro.group) ?? str(ro.labels) ?? ''] : []) {
      if (r && !r.includes('${{')) runners.add(r)
    }
    const env = isMap(j.environment) ? str(j.environment.name) : str(j.environment)
    if (env && !env.includes('${{')) environments.add(env)

    const reusable = str(j.uses)
    if (reusable?.startsWith('./')) {
      const p = resolvePath('', reusable.split('@')[0])
      if (p !== null && cx.byPath.has(p)) {
        addNeed(a, `workflow:${p}`, `calls reusable workflow in job ${job}`)
        addRef(a, 'runs', p, `reusable workflow called by job ${job}`, jAt('uses'))
      }
    }

    const jobWd = str(dig(j, 'defaults', 'run', 'working-directory')) ?? defaultWd
    const jobBase = workingDir(jobWd)
    if (jobBase) addRef(a, 'builds', jobBase, `working-directory of job ${job}`, jAt('defaults', 'run', 'working-directory') || jAt())

    list(j.steps).forEach((step, si) => {
      if (!isMap(step)) return
      const sAt = (...p: Path): number => jAt('steps', si, ...p)
      const w: Where = { cx, a, line: sAt(), via: `job ${job}` }
      const stepWd = workingDir(str(step['working-directory']))
      if (stepWd) addRef(a, 'builds', stepWd, `working-directory of a step in job ${job}`, sAt('working-directory'))
      const base = stepWd !== undefined ? stepWd : jobBase !== undefined ? jobBase : ''

      const run = typeof step.run === 'string' ? step.run : undefined
      if (run !== undefined) analyzeScript({ ...w, line: sAt('run') }, run, base, sAt('run'), run.includes('\n'))

      const uses = str(step.uses)
      if (!uses) return
      const action = uses.split('@')[0]
      const lower = action.toLowerCase()
      const withs = isMap(step.with) ? step.with : {}
      if (action.startsWith('./')) {
        const p = resolvePath('', action)
        if (p !== null && exists(cx, p)) addRef(a, 'runs', p, `local action used by job ${job}`, sAt('uses'))
      } else if (lower === 'docker/build-push-action') {
        addDetail(a, 'builds with docker/build-push-action')
        const ctxRaw = str(withs.context) ?? '.'
        const ctxDir = /^[a-z][a-z0-9+.-]*:/i.test(ctxRaw) ? null : resolvePath('', ctxRaw)
        const fileRaw = str(withs.file)
        if (ctxDir !== null && exists(cx, ctxDir)) {
          if (ctxDir !== '') addRef(a, 'builds', ctxDir, `docker build context (job ${job})`, sAt('with', 'context') || sAt())
          const df = resolvePath(fileRaw !== undefined ? '' : ctxDir, fileRaw ?? 'Dockerfile')
          if (df !== null && cx.byPath.has(df)) {
            addRef(a, 'builds', df, `docker/build-push-action file (job ${job})`, sAt('with') || sAt())
            addNeed(a, `docker:${df}`, `builds ${basename(df)}`)
            if (!cx.contexts.has(df)) cx.contexts.set(df, { dir: ctxDir, by: `workflow ${basename(file.path)}` })
          }
        }
      } else if (DEPLOY_ACTION.test(lower)) {
        addDetail(a, `deploys with ${action}`)
        for (const k of Object.keys(withs)) {
          if (!DEPLOY_INPUTS.includes(k.toLowerCase())) continue
          for (const v of (str(withs[k]) ?? '').split('\n').slice(0, 5)) {
            const p = existingPath(cx, '', v.trim())
            if (p) addRef(a, 'deploys', p, `${action} ${k} (job ${job})`, sAt('with', k))
          }
        }
      }
    })
  }

  if (jobNames.length > 0) addDetail(a, `jobs: ${jobNames.slice(0, 6).join(', ')}${jobNames.length > 6 ? ', …' : ''}`)
  if (runners.size > 0) addDetail(a, `runs on ${[...runners].slice(0, 3).join(', ')}`)
  if (environments.size > 0) addDetail(a, `environments: ${[...environments].slice(0, 4).join(', ')}`)
  a.line = parsed.lineOf(0, ['name']) || 1
  publish(cx, a)
}

/** Every `steps:` list below `v` (Azure Pipelines nests them under stages, jobs and deployment strategies). */
function collectSteps(
  v: YamlValue | undefined,
  path: Path,
  out: Array<{ step: Dict; path: Path }>,
  budget: { n: number },
  depth = 0
): void {
  if (depth > 12 || budget.n-- <= 0) return
  if (Array.isArray(v)) {
    v.forEach((x, i) => collectSteps(x, [...path, i], out, budget, depth + 1))
  } else if (isMap(v)) {
    for (const k of Object.keys(v)) {
      const child = v[k]
      if (k === 'steps' && Array.isArray(child)) child.forEach((s, i) => isMap(s) && out.push({ step: s, path: [...path, k, i] }))
      else collectSteps(child, [...path, k], out, budget, depth + 1)
    }
  }
}

const AZURE_DEPLOY_TASK = new RegExp(
  '^(?:AzureWebApp|AzureFunctionApp|AzureRmWebAppDeployment|AzureWebAppContainer|AzureContainerApps|AzureStaticWebApp' +
    '|AzureSpringCloud|KubernetesManifest|HelmDeploy|AzureResourceManagerTemplateDeployment)(?:@|$)'
)

function azurePipeline(cx: Ctx, file: InputFile): void {
  const parsed = yamlOf(cx, file)
  const doc = parsed?.docs[0]
  if (!parsed || !isMap(doc)) return
  const a = mkAsset(`pipeline:${file.path}`, 'pipeline', basename(file.path).replace(/\.ya?ml$/i, ''), '', file.path, 1)
  const triggerOf = (key: 'trigger' | 'pr'): void => {
    const t = doc[key]
    if (t === undefined || t === 'none' || t === false) return
    const branches = Array.isArray(t) ? strList(t) : strList(dig(t, 'branches', 'include'))
    const branchText = branches.length > 0 ? `${key} branches: ${branches.slice(0, 4).join(', ')}` : `${key} trigger`
    addEntry(a, key === 'pr' ? 'pull_request' : 'push', parsed.lineOf(0, [key]), branchText)
    list(dig(t, 'paths', 'include')).forEach((g, gi) => {
      const p = resolvePath('', staticPrefix(str(g) ?? '') || '.')
      if (p) addRef(a, 'triggers-on', p, `${key} paths ${str(g)}`, parsed.lineOf(0, [key, 'paths', 'include', gi]))
    })
  }
  triggerOf('trigger')
  triggerOf('pr')
  list(doc.schedules).forEach((s, si) => addEntry(a, 'schedule', parsed.lineOf(0, ['schedules', si]), `cron ${str(dig(s, 'cron')) ?? ''}`.trim()))
  const triggers = [...new Set(a.entries.map((e) => e.label))]
  a.subtitle = `Azure Pipelines${triggers.length > 0 ? ` · on ${triggers.join(', ')}` : ''}`

  const steps: Array<{ step: Dict; path: Path }> = []
  collectSteps(doc, [], steps, { n: 5000 })
  const vm = str(dig(doc, 'pool', 'vmImage'))
  if (vm) addDetail(a, `pool ${vm}`)
  const stages = list(doc.stages).map((s) => str(dig(s, 'stage'))).filter((s): s is string => !!s)
  if (stages.length > 0) addDetail(a, `stages: ${stages.slice(0, 6).join(', ')}`)
  for (const { step, path } of steps) {
    const line = parsed.lineOf(0, path)
    const w: Where = { cx, a, line, via: 'pipeline step' }
    const wd = workingDir(str(step.workingDirectory))
    if (wd) addRef(a, 'builds', wd, 'workingDirectory of a step', parsed.lineOf(0, [...path, 'workingDirectory']))
    for (const key of ['script', 'bash', 'pwsh', 'powershell']) {
      const s = step[key]
      if (typeof s === 'string') {
        const at = parsed.lineOf(0, [...path, key])
        analyzeScript({ ...w, line: at }, s, wd === undefined ? '' : wd, at, s.includes('\n'))
      }
    }
    const task = str(step.task)
    if (!task) continue
    const inputs = isMap(step.inputs) ? step.inputs : {}
    if (AZURE_DEPLOY_TASK.test(task)) {
      addDetail(a, `deploys with ${task}`)
      for (const k of ['package', 'appSourcePath', 'app_location', 'workingDirectory', 'manifests', 'location', 'csmFile', 'chartPath', 'templateLocation']) {
        const p = existingPath(cx, '', (str(inputs[k]) ?? '').split('\n')[0].trim())
        if (p) addRef(a, 'deploys', p, `${task} ${k}`, parsed.lineOf(0, [...path, 'inputs', k]))
      }
    } else if (/^Docker@/.test(task) && /build/i.test(str(inputs.command) ?? 'buildAndPush')) {
      addDetail(a, 'builds with Docker task')
      dockerBuild({ ...w, line: parsed.lineOf(0, [...path, 'inputs']) }, ['-f', str(inputs.Dockerfile) ?? str(inputs.dockerfile) ?? '**/Dockerfile', str(inputs.buildContext) ?? '.'], '')
    } else if (/^(?:DotNetCoreCLI|VSBuild|MSBuild|Maven|Gradle|Npm)@/.test(task)) {
      const p = existingPath(cx, '', (str(inputs.projects) ?? str(inputs.solution) ?? str(inputs.mavenPOMFile) ?? str(inputs.workingDir) ?? '').split('\n')[0].trim())
      if (p) addRef(a, 'builds', p, `${task} input`, parsed.lineOf(0, [...path, 'inputs']))
    }
  }
  publish(cx, a)
}

const GITLAB_RESERVED = new Set(['stages', 'variables', 'default', 'include', 'workflow', 'image', 'services', 'before_script', 'after_script', 'cache'])

function gitlabCi(cx: Ctx, file: InputFile): void {
  const parsed = yamlOf(cx, file)
  const doc = parsed?.docs[0]
  if (!parsed || !isMap(doc)) return
  const a = mkAsset(`pipeline:${file.path}`, 'pipeline', 'GitLab CI', 'GitLab CI', file.path, 1)
  const jobs = Object.keys(doc).filter((k) => !GITLAB_RESERVED.has(k) && !k.startsWith('.') && isMap(doc[k]))
  const stages = strList(doc.stages)
  const imageOf = (v: YamlValue | undefined): string | undefined => (typeof v === 'string' ? v : str(dig(v, 'name')))
  addImage(a, imageOf(doc.image) ?? imageOf(dig(doc, 'default', 'image')))
  for (const s of [...list(doc.services), ...list(dig(doc, 'default', 'services'))]) addImage(a, imageOf(s))

  const sources = (ruleText: string, line: number): void => {
    for (const m of ruleText.matchAll(/CI_PIPELINE_SOURCE\s*==\s*["']?(\w+)["']?/g)) addEntry(a, m[1], line, 'pipeline source rule')
  }
  list(dig(doc, 'workflow', 'rules')).forEach((r, ri) => sources(str(dig(r, 'if')) ?? '', parsed.lineOf(0, ['workflow', 'rules', ri])))

  for (const name of jobs.slice(0, 80)) {
    const job = doc[name] as Dict
    const jAt = (...p: Path): number => parsed.lineOf(0, [name, ...p])
    addImage(a, imageOf(job.image))
    for (const s of list(job.services)) addImage(a, imageOf(s))
    const env = isMap(job.environment) ? str(job.environment.name) : str(job.environment)
    if (env && !env.includes('$')) addDetail(a, `environment ${env}`)
    list(job.rules).forEach((r, ri) => {
      sources(str(dig(r, 'if')) ?? '', jAt('rules', ri))
      const changes = Array.isArray(dig(r, 'changes')) ? list(dig(r, 'changes')) : list(dig(r, 'changes', 'paths'))
      for (const g of changes) {
        const p = resolvePath('', staticPrefix(str(g) ?? '') || '.')
        if (p) addRef(a, 'triggers-on', p, `job ${name} rules:changes ${str(g)}`, jAt('rules', ri))
      }
    })
    for (const v of Array.isArray(job.only) ? strList(job.only) : strList(dig(job.only, 'refs'))) {
      if (v === 'schedules' || v === 'merge_requests' || v === 'tags') {
        addEntry(a, v === 'merge_requests' ? 'merge_request_event' : v === 'schedules' ? 'schedule' : 'tags', jAt('only'), `job ${name} only: ${v}`)
      }
    }
    for (const key of ['before_script', 'script', 'after_script']) {
      const s = job[key]
      const items = typeof s === 'string' ? [s] : strList(s)
      const w: Where = { cx, a, line: jAt(key), via: `job ${name}` }
      // each list item is its own shell line, so the working directory carries across them
      items.forEach((cmd, i) => analyzeScript({ ...w, line: jAt(key, i) }, cmd, '', jAt(key, i), false))
    }
  }
  if (stages.length > 0) addDetail(a, `stages: ${stages.slice(0, 6).join(', ')}`)
  if (jobs.length > 0) addDetail(a, `jobs: ${jobs.slice(0, 6).join(', ')}${jobs.length > 6 ? ', …' : ''}`)
  const triggers = [...new Set(a.entries.map((e) => e.label))]
  a.subtitle = `GitLab CI${triggers.length > 0 ? ` · ${triggers.slice(0, 4).join(', ')}` : ''}${jobs.length > 0 ? ` · ${jobs.length} jobs` : ''}`
  publish(cx, a)
}

function circleCi(cx: Ctx, file: InputFile): void {
  const parsed = yamlOf(cx, file)
  const doc = parsed?.docs[0]
  if (!parsed || !isMap(doc)) return
  const a = mkAsset(`pipeline:${file.path}`, 'pipeline', 'CircleCI', 'CircleCI', file.path, 1)
  const jobs = isMap(doc.jobs) ? doc.jobs : {}
  const jobNames = Object.keys(jobs)
  for (const name of jobNames.slice(0, 60)) {
    const job = jobs[name]
    if (!isMap(job)) continue
    for (const d of list(job.docker)) addImage(a, str(dig(d, 'image')))
    list(job.steps).forEach((step, si) => {
      const run = isMap(step) ? step.run : undefined
      const at = parsed.lineOf(0, ['jobs', name, 'steps', si])
      const command = typeof run === 'string' ? run : str(dig(run, 'command'))
      const wd = workingDir(str(job.working_directory) ?? str(dig(run, 'working_directory')))
      if (wd) addRef(a, 'builds', wd, `working_directory in job ${name}`, at)
      if (command !== undefined) analyzeScript({ cx, a, line: at, via: `job ${name}` }, command, wd === undefined ? '' : wd, at, command.includes('\n'))
    })
  }
  const workflows = isMap(doc.workflows) ? doc.workflows : {}
  for (const wf of Object.keys(workflows)) {
    const def = workflows[wf]
    if (!isMap(def)) continue
    list(def.triggers).forEach((t, ti) => {
      const cron = str(dig(t, 'schedule', 'cron'))
      if (cron) addEntry(a, 'schedule', parsed.lineOf(0, ['workflows', wf, 'triggers', ti]), `workflow ${wf}: cron ${cron}`)
    })
    if (wf !== 'version') addDetail(a, `workflow ${wf}: ${list(def.jobs).length} jobs`)
  }
  addDetail(a, jobNames.length > 0 && `jobs: ${jobNames.slice(0, 6).join(', ')}${jobNames.length > 6 ? ', …' : ''}`)
  a.subtitle = `CircleCI${jobNames.length > 0 ? ` · ${jobNames.length} jobs` : ''}`
  publish(cx, a)
}

// --- hosting platforms ---------------------------------------------------------------------------------------------

interface TomlSection {
  name: string
  array: boolean
  line: number
  values: Map<string, string>
}

/** Minimal TOML reader for the few keys platform descriptors use: sections, `[[tables]]`, scalars and (multi-line) arrays. */
function parseToml(text: string): TomlSection[] {
  const sections: TomlSection[] = [{ name: '', array: false, line: 1, values: new Map() }]
  const lines = text.split('\n')
  let cur = sections[0]
  const cut = (s: string): string => {
    let quote = ''
    for (let i = 0; i < s.length; i++) {
      const c = s[i]
      if (quote) {
        if (c === '\\' && quote === '"') i++
        else if (c === quote) quote = ''
      } else if (c === '"' || c === "'") quote = c
      else if (c === '#') return s.slice(0, i)
    }
    return s
  }
  for (let i = 0; i < lines.length && sections.length < 500; i++) {
    const l = cut(lines[i]).trim()
    if (l === '') continue
    let m = /^\[\[\s*([^\]]+?)\s*\]\]$/.exec(l)
    if (m) {
      cur = { name: m[1], array: true, line: i + 1, values: new Map() }
      sections.push(cur)
      continue
    }
    m = /^\[\s*([^\]]+?)\s*\]$/.exec(l)
    if (m) {
      cur = { name: m[1], array: false, line: i + 1, values: new Map() }
      sections.push(cur)
      continue
    }
    m = /^("[^"]*"|'[^']*'|[\w.-]+)\s*=\s*(.*)$/.exec(l)
    if (!m) continue
    const key = m[1].replace(/^["']|["']$/g, '')
    let raw = m[2]
    if (raw.startsWith('"""') || raw.startsWith("'''")) {
      const q = raw.slice(0, 3)
      if (!raw.slice(3).includes(q)) while (i + 1 < lines.length && !lines[++i].includes(q)) continue
      raw = '""'
    } else if (raw.startsWith('[')) {
      for (let n = 0; n < 50 && !raw.includes(']') && i + 1 < lines.length; n++) raw += ' ' + cut(lines[++i]).trim()
    }
    if (!cur.values.has(key)) cur.values.set(key, raw.trim())
  }
  return sections
}

function tomlStr(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const m = /^"((?:[^"\\]|\\.)*)"/.exec(raw) ?? /^'([^']*)'/.exec(raw)
  return m ? m[1].replace(/\\(["\\])/g, '$1') : raw.startsWith('[') ? undefined : raw
}

const tomlStrings = (raw: string | undefined): string[] => [...(raw ?? '').matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map((m) => m[1] ?? m[2])

const tomlSection = (s: TomlSection[], name: string): TomlSection | undefined => s.find((x) => x.name === name)

/** A platform descriptor deploys the folder it sits in, unless that is the repository root. */
function deploysOwnFolder(a: InfraAsset, path: string, what: string): void {
  const d = dirOf(path)
  if (d) addRef(a, 'deploys', d, `${what} sits in this folder`, 1)
}

function azureYaml(cx: Ctx, file: InputFile): void {
  const parsed = yamlOf(cx, file)
  const doc = parsed?.docs[0]
  if (!parsed || !isMap(doc)) return
  const dir = dirOf(file.path)
  const services = isMap(doc.services) ? doc.services : {}
  const names = Object.keys(services)
  if (names.length === 0) {
    const a = mkAsset(`platform:${file.path}`, 'platform', str(doc.name) ?? 'azd project', 'Azure Developer CLI project', file.path, 1)
    publish(cx, a)
    return
  }
  for (const name of names.slice(0, 40)) {
    const svc = services[name]
    if (!isMap(svc)) continue
    const at = (...p: Path): number => parsed.lineOf(0, ['services', name, ...p])
    const host = str(svc.host)
    const language = str(svc.language)
    const a = mkAsset(`platform:${file.path}#${name}`, 'platform', name, ['Azure Developer CLI service', host && `host ${host}`, language].filter(Boolean).join(' · '), file.path, at())
    const project = str(svc.project)
    const projectDir = project ? resolvePath(dir, project) : null
    if (project && projectDir !== null) {
      addRef(a, 'deploys', projectDir, `azure.yaml services.${name}.project`, at('project'))
      if (!exists(cx, projectDir)) addFinding(cx, `azd service "${name}" points at project "${project}", which is not in the repository`, file.path, at('project'))
    }
    if (host) addDetail(a, `host: ${host}`)
    if (language) addDetail(a, `language: ${language}`)
    const dockerPath = str(dig(svc, 'docker', 'path'))
    if (dockerPath && projectDir !== null) {
      const df = resolvePath(projectDir, dockerPath)
      if (df !== null && cx.byPath.has(df)) {
        addRef(a, 'builds', df, `azure.yaml services.${name}.docker.path`, at('docker'))
        addNeed(a, `docker:${df}`, `builds ${basename(df)}`)
        if (!cx.contexts.has(df)) cx.contexts.set(df, { dir: projectDir, by: `azure.yaml service ${name}` })
      }
    }
    if (typeof svc.image === 'string') addImage(a, svc.image)
    publish(cx, a)
  }
}

/** Resolves a serverless handler like `src/handlers/hello.main` to its file, trying the usual extensions. */
function handlerPath(cx: Ctx, dir: string, handler: string): string | null {
  const stem = resolvePath(dir, handler.replace(/\.[^./]+$/, ''))
  if (stem === null) return null
  for (const ext of ['', '.ts', '.js', '.mjs', '.cjs', '.py', '.rb', '.go', '.java', '.cs']) if (cx.byPath.has(stem + ext)) return stem + ext
  return stem
}

function serverlessYml(cx: Ctx, file: InputFile): void {
  const parsed = yamlOf(cx, file)
  const doc = parsed?.docs[0]
  if (!parsed || !isMap(doc)) return
  const dir = dirOf(file.path)
  const service = typeof doc.service === 'string' ? doc.service : str(dig(doc, 'service', 'name'))
  const provider = isMap(doc.provider) ? doc.provider : {}
  const runtime = str(provider.runtime)
  const a = mkAsset(`serverless:${file.path}`, 'serverless', service ?? (basename(dir) || 'serverless'), '', file.path, parsed.lineOf(0, ['service']))
  const fns = isMap(doc.functions) ? doc.functions : {}
  const fnNames = Object.keys(fns)
  a.subtitle = ['Serverless Framework', str(provider.name), runtime].filter(Boolean).join(' · ')
  addDetail(a, `${fnNames.length} function${fnNames.length === 1 ? '' : 's'}${fnNames.length > 0 ? `: ${fnNames.slice(0, 5).join(', ')}${fnNames.length > 5 ? ', …' : ''}` : ''}`)
  addDetail(a, str(provider.region) && `region ${str(provider.region)}`)
  for (const fn of fnNames.slice(0, 60)) {
    const def = fns[fn]
    if (!isMap(def)) continue
    const at = parsed.lineOf(0, ['functions', fn])
    const handler = str(def.handler)
    if (handler) {
      const p = handlerPath(cx, dir, handler)
      if (p !== null) addRef(a, 'runs', p, `handler of function ${fn}`, parsed.lineOf(0, ['functions', fn, 'handler']))
    }
    for (const ev of list(def.events)) {
      const kind = keysOf(ev)[0]
      if (!kind) continue
      const cfg = dig(ev, kind)
      const detail = isMap(cfg) ? [str(cfg.method)?.toUpperCase(), str(cfg.path), str(cfg.rate)].filter(Boolean).join(' ') : str(cfg) ?? ''
      addEntry(a, `${fn}: ${kind}${detail ? ` ${detail}` : ''}`, at, 'function event')
    }
  }
  publish(cx, a)
}

const SAM_FUNCTION = /^AWS::(?:Serverless|Lambda)::Function$/

function samTemplate(cx: Ctx, file: InputFile): void {
  const parsed = yamlOf(cx, file)
  const doc = parsed?.docs[0]
  if (!parsed || !isMap(doc) || !isMap(doc.Resources)) return
  const dir = dirOf(file.path)
  const sam = /AWS::Serverless/.test(JSON.stringify(doc.Transform ?? ''))
  const resources = doc.Resources
  const names = Object.keys(resources)
  const types = new Map<string, number>()
  const a = mkAsset(`serverless:${file.path}`, 'serverless', basename(dir) || 'AWS SAM', '', file.path, 1)
  const globalRuntime = str(dig(doc, 'Globals', 'Function', 'Runtime'))
  for (const n of names.slice(0, 500)) {
    const r = resources[n]
    const type = str(dig(r, 'Type'))
    if (!type) continue
    types.set(type, (types.get(type) ?? 0) + 1)
    if (!SAM_FUNCTION.test(type)) continue
    const props = dig(r, 'Properties')
    const codeUri = str(dig(props, 'CodeUri'))
    if (codeUri) {
      const p = resolvePath(dir, codeUri)
      if (p !== null) addRef(a, 'runs', p, `CodeUri of function ${n}`, parsed.lineOf(0, ['Resources', n, 'Properties', 'CodeUri']))
    }
    const handler = str(dig(props, 'Handler'))
    const runtime = str(dig(props, 'Runtime')) ?? globalRuntime
    if (handler) addDetail(a, `${n}: ${handler}${runtime ? ` (${runtime})` : ''}`)
    const events = dig(props, 'Events')
    for (const en of keysOf(events).slice(0, 10)) {
      const ev = dig(events, en)
      const type2 = str(dig(ev, 'Type'))
      const method = str(dig(ev, 'Properties', 'Method'))
      const route = str(dig(ev, 'Properties', 'Path'))
      addEntry(a, `${n}: ${type2 ?? en}${method || route ? ` ${[method?.toUpperCase(), route].filter(Boolean).join(' ')}` : ''}`, parsed.lineOf(0, ['Resources', n, 'Properties', 'Events', en]), 'function event')
    }
  }
  a.subtitle = `${sam ? 'AWS SAM' : 'AWS CloudFormation'} template · ${names.length} resource${names.length === 1 ? '' : 's'}`
  addDetail(a, `${names.length} resources: ${topCounts(types, 4)}`)
  publish(cx, a)
}

function vercelJson(cx: Ctx, file: InputFile): void {
  const doc = parseJson(file.text ?? '')
  if (!isMap(doc)) return
  const dir = dirOf(file.path)
  const a = mkAsset(`platform:${file.path}`, 'platform', basename(dir) || 'vercel', 'Vercel project', file.path, 1)
  addDetail(a, str(doc.framework) && `framework ${str(doc.framework)}`)
  addDetail(a, str(doc.buildCommand) && `build: ${scrub(str(doc.buildCommand) ?? '')}`)
  addDetail(a, str(doc.outputDirectory) && `output ${str(doc.outputDirectory)}`)
  const rewrites = list(doc.rewrites).length + list(doc.redirects).length
  if (rewrites > 0) addDetail(a, `${rewrites} rewrites/redirects`)
  if (isMap(doc.functions)) addDetail(a, `${keysOf(doc.functions).length} function config${keysOf(doc.functions).length === 1 ? '' : 's'}`)
  for (const c of list(doc.crons)) {
    if (isMap(c)) addEntry(a, `cron ${str(c.schedule) ?? ''}`.trim(), 1, `Vercel cron calling ${str(c.path) ?? '?'}`)
  }
  deploysOwnFolder(a, file.path, 'vercel.json')
  publish(cx, a)
}

function netlifyToml(cx: Ctx, file: InputFile): void {
  const t = parseToml(file.text ?? '')
  const dir = dirOf(file.path)
  const build = tomlSection(t, 'build')
  const a = mkAsset(`platform:${file.path}`, 'platform', basename(dir) || 'netlify', 'Netlify site', file.path, build?.line ?? 1)
  const base = tomlStr(build?.values.get('base'))
  const publishDir = tomlStr(build?.values.get('publish'))
  const command = tomlStr(build?.values.get('command'))
  const root = base ? resolvePath(dir, base) : dir
  if (base && root !== null) addRef(a, 'deploys', root, `[build] base = ${base}`, build?.line ?? 1)
  else deploysOwnFolder(a, file.path, 'netlify.toml')
  const fnDir = tomlStr(tomlSection(t, 'functions')?.values.get('directory'))
  const fnPath = fnDir ? resolvePath(dir, fnDir) : null
  if (fnPath) addRef(a, 'deploys', fnPath, `[functions] directory = ${fnDir}`, tomlSection(t, 'functions')?.line ?? 1)
  addDetail(a, command && `build: ${scrub(command)}`)
  addDetail(a, publishDir && `publishes ${publishDir}`)
  const redirects = t.filter((s) => s.array && s.name === 'redirects').length
  if (redirects > 0) addDetail(a, `${redirects} redirects`)
  publish(cx, a)
}

function flyToml(cx: Ctx, file: InputFile): void {
  const t = parseToml(file.text ?? '')
  const dir = dirOf(file.path)
  const app = tomlStr(t[0].values.get('app'))
  const a = mkAsset(`platform:${file.path}`, 'platform', app ?? (basename(dir) || 'fly'), 'Fly.io app', file.path, 1)
  addDetail(a, tomlStr(t[0].values.get('primary_region')) && `region ${tomlStr(t[0].values.get('primary_region'))}`)
  const build = tomlSection(t, 'build')
  const dockerfile = tomlStr(build?.values.get('dockerfile'))
  const sibling = resolvePath(dir, 'Dockerfile')
  const df = dockerfile ? resolvePath(dir, dockerfile) : !build ? sibling : null
  if (df !== null && cx.byPath.has(df)) {
    addRef(a, 'builds', df, dockerfile ? `[build] dockerfile = ${dockerfile}` : 'Dockerfile next to fly.toml', build?.line ?? 1)
    addNeed(a, `docker:${df}`, `builds ${basename(df)}`)
    if (!cx.contexts.has(df)) cx.contexts.set(df, { dir, by: 'fly.toml' })
  }
  addImage(a, tomlStr(build?.values.get('image')))
  for (const s of t) {
    if (s.name === 'http_service' || (s.array && s.name === 'services')) addPort(a, tomlStr(s.values.get('internal_port')))
  }
  const procs = tomlSection(t, 'processes')
  if (procs) for (const [name, cmd] of procs.values) addEntry(a, name, procs.line, `process: ${scrub(tomlStr(cmd) ?? '')}`)
  addEntry(a, tomlStr(tomlSection(t, 'deploy')?.values.get('release_command')) ?? '', tomlSection(t, 'deploy')?.line ?? 1, 'release command')
  deploysOwnFolder(a, file.path, 'fly.toml')
  publish(cx, a)
}

function wranglerToml(cx: Ctx, file: InputFile): void {
  const t = parseToml(file.text ?? '')
  const dir = dirOf(file.path)
  const name = tomlStr(t[0].values.get('name'))
  const a = mkAsset(`serverless:${file.path}`, 'serverless', name ?? (basename(dir) || 'worker'), 'Cloudflare Worker', file.path, 1)
  const main = tomlStr(t[0].values.get('main'))
  const mainPath = main ? resolvePath(dir, main) : null
  if (mainPath !== null) addRef(a, 'runs', mainPath, `main = ${main}`, 1)
  else deploysOwnFolder(a, file.path, 'wrangler.toml')
  addDetail(a, tomlStr(t[0].values.get('compatibility_date')) && `compatibility_date ${tomlStr(t[0].values.get('compatibility_date'))}`)
  const bindings = new Map<string, number>()
  for (const s of t) if (s.array && /^(?:kv_namespaces|d1_databases|r2_buckets|queues\.\w+|services|durable_objects\.bindings)$/.test(s.name)) bindings.set(s.name, (bindings.get(s.name) ?? 0) + 1)
  if (bindings.size > 0) addDetail(a, `bindings: ${topCounts(bindings, 5)}`)
  const crons = tomlStrings(tomlSection(t, 'triggers')?.values.get('crons'))
  for (const c of crons) addEntry(a, 'schedule', tomlSection(t, 'triggers')?.line ?? 1, `cron ${c}`)
  const assets = tomlStr(tomlSection(t, 'assets')?.values.get('directory'))
  const assetsPath = assets ? resolvePath(dir, assets) : null
  if (assetsPath) addRef(a, 'deploys', assetsPath, `[assets] directory = ${assets}`, tomlSection(t, 'assets')?.line ?? 1)
  publish(cx, a)
}

function renderYaml(cx: Ctx, file: InputFile): void {
  const parsed = yamlOf(cx, file)
  const doc = parsed?.docs[0]
  if (!parsed || !isMap(doc) || !Array.isArray(doc.services)) return
  const dir = dirOf(file.path)
  const a = mkAsset(`platform:${file.path}`, 'platform', basename(dir) || 'render', 'Render blueprint', file.path, 1)
  const svcs = list(doc.services).filter(isMap)
  addDetail(a, `${svcs.length} service${svcs.length === 1 ? '' : 's'}: ${svcs.slice(0, 5).map((s) => `${str(s.name) ?? '?'} (${str(s.type) ?? '?'})`).join(', ')}${svcs.length > 5 ? ', …' : ''}`)
  const dbs = list(doc.databases).length
  if (dbs > 0) addDetail(a, `${dbs} database${dbs === 1 ? '' : 's'}`)
  list(doc.services).forEach((s, i) => {
    if (!isMap(s)) return
    const at = parsed.lineOf(0, ['services', i])
    const name = str(s.name) ?? `service ${i + 1}`
    const root = resolvePath(dir, str(s.rootDir) ?? '.')
    if (str(s.rootDir) && root !== null && root !== '') addRef(a, 'deploys', root, `rootDir of ${name}`, parsed.lineOf(0, ['services', i, 'rootDir']))
    const df = str(s.dockerfilePath) ? resolvePath(dir, str(s.dockerfilePath) ?? '') : null
    if (df !== null && cx.byPath.has(df)) {
      addRef(a, 'builds', df, `dockerfilePath of ${name}`, at)
      addNeed(a, `docker:${df}`, `builds ${basename(df)}`)
    }
    if (typeof s.startCommand === 'string') addEntry(a, `${name}: ${s.startCommand}`, parsed.lineOf(0, ['services', i, 'startCommand']), 'Render start command')
    addImage(a, str(dig(s, 'image', 'url')))
  })
  publish(cx, a)
}

function appYaml(cx: Ctx, file: InputFile): void {
  const parsed = yamlOf(cx, file)
  const doc = parsed?.docs[0]
  if (!parsed || !isMap(doc) || (doc.runtime === undefined && doc.handlers === undefined && doc.entrypoint === undefined)) return
  const dir = dirOf(file.path)
  const runtime = str(doc.runtime)
  const a = mkAsset(`platform:${file.path}`, 'platform', str(doc.service) ?? (basename(dir) || 'app'), ['Google App Engine', runtime].filter(Boolean).join(' · '), file.path, 1)
  addDetail(a, str(doc.env) && `environment ${str(doc.env)}`)
  if (typeof doc.entrypoint === 'string') addEntry(a, doc.entrypoint, parsed.lineOf(0, ['entrypoint']), 'app.yaml entrypoint')
  const handlers = list(doc.handlers).length
  if (handlers > 0) addDetail(a, `${handlers} handlers`)
  deploysOwnFolder(a, file.path, 'app.yaml')
  publish(cx, a)
}

const INTERPRETERS = /^(?:node|nodejs|python3?|ruby|php|deno|bun|sh|bash|java)$/

function procfile(cx: Ctx, file: InputFile): void {
  const dir = dirOf(file.path)
  const a = mkAsset(`platform:${file.path}`, 'platform', basename(dir) || 'Procfile', 'Procfile', file.path, 1)
  const types: string[] = []
  ;(file.text ?? '').split('\n').forEach((raw, i) => {
    const m = /^\s*([A-Za-z][\w-]*)\s*:\s+(\S.*?)\s*$/.exec(raw)
    if (!m || m[1].startsWith('#') || types.length >= MAX_ENTRIES) return
    types.push(m[1])
    addEntry(a, m[1], i + 1, `Procfile process: ${scrub(m[2])}`)
    const w: Where = { cx, a, line: i + 1, via: `Procfile ${m[1]}` }
    analyzeScript(w, m[2], dir, i + 1, false)
    const words = bareCommand(shellCommands(m[2])[0] ?? [])
    if (INTERPRETERS.test(words[0] ?? '')) {
      const script = words.slice(1).find((t) => !t.startsWith('-') && existingPath(cx, dir, t) !== null)
      const p = script ? existingPath(cx, dir, script) : null
      if (p) addRef(a, 'runs', p, `${m[1]} process runs ${script} (Procfile)`, i + 1)
    }
  })
  if (types.length === 0) return
  a.subtitle = `Procfile · ${types.slice(0, 4).join(', ')}`
  deploysOwnFolder(a, file.path, 'Procfile')
  publish(cx, a)
}

function hostJson(cx: Ctx, file: InputFile): void {
  const doc = parseJson(file.text ?? '')
  if (!isMap(doc)) return
  const dir = dirOf(file.path)
  const a = mkAsset(`serverless:${file.path}`, 'serverless', basename(dir) || 'Azure Functions', 'Azure Functions host', file.path, 1)
  addDetail(a, str(doc.version) && `host version ${str(doc.version)}`)
  addDetail(a, str(dig(doc, 'extensionBundle', 'id')) && `extension bundle ${str(dig(doc, 'extensionBundle', 'id'))} ${str(dig(doc, 'extensionBundle', 'version')) ?? ''}`.trim())
  const prefix = dir ? `${dir}/` : ''
  const fns: string[] = []
  for (const p of [...cx.byPath.keys()].sort()) {
    if (!p.startsWith(prefix) || !/\/function\.json$/.test(p) || p.slice(prefix.length).split('/').length !== 2 || fns.length >= MAX_ENTRIES) continue
    const fn = p.slice(prefix.length).split('/')[0]
    fns.push(fn)
    const cfg = parseJson(cx.byPath.get(p)?.text ?? '')
    const triggers = list(dig(cfg, 'bindings')).map((b) => str(dig(b, 'type'))).filter((t): t is string => !!t && /trigger$/i.test(t))
    addEntry(a, `${fn}: ${triggers[0] ?? 'function'}`, 1, `trigger in ${p}`)
    addRef(a, 'runs', `${prefix}${fn}`, `function ${fn}`, 1)
  }
  if (fns.length > 0) addDetail(a, `${fns.length} function${fns.length === 1 ? '' : 's'}: ${fns.slice(0, 5).join(', ')}${fns.length > 5 ? ', …' : ''}`)
  deploysOwnFolder(a, file.path, 'host.json')
  publish(cx, a)
}

// --- entry point ---------------------------------------------------------------------------------------------------

type Family =
  | 'compose' | 'workflow' | 'azurePipeline' | 'gitlab' | 'circle' | 'docker' | 'k8s' | 'helm' | 'terraform' | 'bicep'
  | 'azd' | 'serverless' | 'sam' | 'vercel' | 'netlify' | 'fly' | 'wrangler' | 'render' | 'appYaml' | 'procfile' | 'host'

function familyOf(file: InputFile): Family | null {
  const p = file.path
  const base = basename(p).toLowerCase()
  const text = file.text ?? ''
  if (/(?:^|\/)\.github\/workflows\/[^/]+\.ya?ml$/i.test(p)) return 'workflow'
  if (/(?:^|\/)\.circleci\/config\.ya?ml$/i.test(p)) return 'circle'
  if (/^\.gitlab-ci\.ya?ml$/.test(base)) return 'gitlab'
  if (/^azure-pipelines[^/]*\.ya?ml$/.test(base)) return 'azurePipeline'
  if (/^(?:docker-compose[^/]*|compose(?:\.[a-z0-9-]+)?)\.ya?ml$/.test(base)) return 'compose'
  if ((/^dockerfile(?:\.[^/]*)?$/.test(base) || base.endsWith('.dockerfile')) && !base.endsWith('.dockerignore')) return 'docker'
  if (base === 'chart.yaml') return 'helm'
  if (base.endsWith('.tf') && !/(?:^|\/)\.terraform\//.test(p)) return 'terraform'
  if (base.endsWith('.bicep')) return 'bicep'
  if (base === 'azure.yaml') return 'azd'
  if (/^serverless\.ya?ml$/.test(base)) return 'serverless'
  if (base === 'vercel.json') return 'vercel'
  if (base === 'netlify.toml') return 'netlify'
  if (base === 'fly.toml') return 'fly'
  if (base === 'wrangler.toml') return 'wrangler'
  if (base === 'render.yaml') return 'render'
  if (base === 'app.yaml') return 'appYaml'
  if (base === 'procfile') return 'procfile'
  if (base === 'host.json') return 'host'
  if (/\.(?:ya?ml|json)$/.test(base)) {
    if (looksLikeKubernetes(file)) return 'k8s'
    if (/AWSTemplateFormatVersion|Transform"?:\s*['"]?AWS::Serverless/.test(text)) return 'sam'
  }
  return null
}

/**
 * Finds the infrastructure and delivery assets described by `files`. Compose files and pipelines are read first because they
 * tell which folder a Dockerfile is built from.
 */
export function detectInfra(files: readonly InputFile[]): { assets: InfraAsset[]; findings: InfraFinding[] } {
  const normalized = files
    .filter((f) => f.text !== null && f.size <= LIMITS.maxFileBytes && f.text.length <= LIMITS.maxFileBytes * 2)
    .map((f) => (toPosix(f.path) === f.path ? f : { ...f, path: toPosix(f.path) }))
    .sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0))
  const cx = makeCtx(files.map((f) => ({ ...f, path: toPosix(f.path) })))

  const groups = new Map<Family, InputFile[]>()
  for (const f of normalized) {
    let fam: Family | null = null
    try {
      fam = familyOf(f)
    } catch {
      fam = null
    }
    if (!fam) continue
    const g = groups.get(fam)
    if (g) g.push(f)
    else groups.set(fam, [f])
  }

  const run = (fam: Family, fn: (cx: Ctx, f: InputFile) => void): void => {
    for (const f of groups.get(fam) ?? []) {
      try {
        fn(cx, f)
      } catch {
        // a file that cannot be read contributes nothing
      }
    }
  }
  run('compose', composeFile)
  run('workflow', workflowFile)
  run('azurePipeline', azurePipeline)
  run('gitlab', gitlabCi)
  run('circle', circleCi)
  run('azd', azureYaml)
  run('fly', flyToml)
  run('docker', dockerfileAsset)
  run('k8s', kubernetesFile)
  run('helm', helmChart)
  try {
    terraform(cx, groups.get('terraform') ?? [])
  } catch {
    // keep the other families
  }
  run('bicep', bicepFile)
  run('serverless', serverlessYml)
  run('sam', samTemplate)
  run('vercel', vercelJson)
  run('netlify', netlifyToml)
  run('wrangler', wranglerToml)
  run('render', renderYaml)
  run('appYaml', appYaml)
  run('procfile', procfile)
  run('host', hostJson)
  try {
    linkKubernetes(cx)
  } catch {
    // links are optional
  }

  if (cx.dropped.count > 0) {
    addFinding(cx, `${cx.dropped.count} more infrastructure assets were not listed (limit ${MAX_ASSETS})`, cx.dropped.first, 1)
  }
  for (const a of cx.assets) {
    const seen = new Set<string>()
    a.needs = a.needs.filter((n) => n.id !== a.id && cx.ids.has(n.id) && !seen.has(n.id) && !!seen.add(n.id))
  }
  const assets = [...cx.assets].sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : x.line - y.line || (x.id < y.id ? -1 : 1)))
  return { assets, findings: cx.findings }
}
