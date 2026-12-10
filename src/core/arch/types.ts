// Data model of the architecture map. Everything here is plain JSON so it can cross the worker and IPC boundaries.
//
// Provenance follows the rest of TRACE: a fact read straight from repository files with a fixed rule is `derived`
// (an import that resolves to a file, a route declared in code); a reading of what those facts probably mean is a
// `heuristic` (which tier a folder belongs to, whether a file looks unused). Nothing here is `recorded`: that word is
// reserved for what a Copilot session log says.
import type { Provenance } from '../types'

export type { Provenance }

/** One file handed to the analyzer. `text` is null when the file was not read (too large, binary, or not interesting). */
export interface InputFile {
  /** Repository-relative path with `/` separators. */
  path: string
  size: number
  text: string | null
}

export interface AnalyzeInput {
  repoName: string
  /** A ref name, or `WORKTREE` for the working tree. */
  ref: string
  files: InputFile[]
  /** Notes about what could not be listed or read, shown next to the map. */
  notes?: string[]
}

// --- tiers ---------------------------------------------------------------------------------------------------------

/**
 * Horizontal slabs of the 2.5D scene, from the front (nearest the viewer) to the back. Requests travel from the people
 * at the front into the infrastructure at the back. `quality` (tests, docs and tooling) is drawn in front of the stage
 * and is hidden unless asked for.
 */
export type Tier = 'quality' | 'interface' | 'bridge' | 'services' | 'shared' | 'data' | 'infra'

export const TIER_ORDER: readonly Tier[] = ['quality', 'interface', 'bridge', 'services', 'shared', 'data', 'infra']

export const TIER_INFO: Record<Tier, { label: string; blurb: string }> = {
  quality: { label: 'Tests & tooling', blurb: 'Tests, scripts, docs and build tooling.' },
  interface: { label: 'Interface', blurb: 'What people touch: screens, pages, command-line tools.' },
  bridge: { label: 'Bridge', blurb: 'Where parts talk to each other: API routes, IPC, preload scripts, gateways.' },
  services: { label: 'Services', blurb: 'Backend logic, workers and application processes.' },
  shared: { label: 'Shared core', blurb: 'Libraries, types and helpers other parts build on.' },
  data: { label: 'Data & external', blurb: 'Databases, queues, caches and third-party services.' },
  infra: { label: 'Infrastructure & delivery', blurb: 'Containers, cloud resources and CI/CD pipelines.' }
}

export const tierIndex = (tier: Tier): number => TIER_ORDER.indexOf(tier)

// --- evidence ------------------------------------------------------------------------------------------------------

/** A place in the repository that backs a claim. `text` is the trimmed, redacted source line. */
export interface Evidence {
  path: string
  /** 1-based; 0 when the claim is about the whole file. */
  line: number
  text: string
  /** What the line is: `import`, `handler`, `caller`, `route`, `expose`, `entry`, ... */
  role?: string
}

// --- nodes ---------------------------------------------------------------------------------------------------------

export type NodeKind = 'component' | 'infra' | 'external'

export type InfraKind = 'dockerfile' | 'compose' | 'kubernetes' | 'terraform' | 'bicep' | 'workflow' | 'pipeline' | 'platform' | 'helm' | 'serverless'

export type ExternalCategory = 'database' | 'cache' | 'queue' | 'storage' | 'api' | 'ai' | 'auth' | 'observability' | 'search'

export type Runtime = 'browser' | 'node' | 'mixed'

export interface ArchNode {
  /** Stable within one map: `c:<dir>`, `i:<asset id>` or `x:<tech key>`. */
  id: string
  kind: NodeKind
  name: string
  /** One short line under the name. */
  subtitle: string
  tier: Tier
  /** How sure the tier is. Low-confidence tiers are never used to call something a violation. */
  tierConfidence: 'high' | 'medium' | 'low'
  /** Plain-language reasons for the tier. Always a heuristic. */
  tierWhy: string[]

  /** Component directory (repo-relative, `''` for the repository root). Infra: the file that declares it. External: unset. */
  dir?: string
  /** Set on a district only: how many parts it stands for. See `districts.ts`. */
  parts?: number
  infraKind?: InfraKind
  externalCategory?: ExternalCategory

  files: number
  loc: number
  /** Up to three language ids by lines of code. */
  langs: string[]
  /** Indices into `CodebaseMap.files`, largest first, capped. */
  fileIds: number[]
  /** Most used packages the component imports from outside the repository. */
  packages: Array<{ name: string; files: number }>
  runtime?: Runtime
  /** Short facts for infra and external nodes: image, ports, triggers, resource types. */
  detail: string[]
  /** Indices into `CodebaseMap.entries`. */
  entryIds: number[]
  /** Distinct components that import this one / are imported by it (import edges only). */
  fanIn: number
  fanOut: number
  /** Test files that import something in this component. `null` when the repository has no tests at all. */
  testFiles: number | null
}

export type EdgeKind =
  | 'import'
  | 'ipc'
  | 'http'
  | 'expose'
  | 'socket'
  | 'data'
  | 'builds'
  | 'runs'
  | 'deploys'
  | 'needs'
  | 'tests'

export interface ArchEdge {
  id: string
  /** Indices into `CodebaseMap.nodes`. */
  from: number
  to: number
  kind: EdgeKind
  /** How many underlying links (imports, calls, channels) this edge stands for. */
  weight: number
  /** Short names of what travels along it: channels, routes, packages. Capped. */
  labels: string[]
  provenance: Provenance
  /** A handful of samples; not every link. */
  evidence: Evidence[]
  /** Indices into `CodebaseMap.findings` that call this edge out. */
  findings: number[]
  /** True when every link is a type-only import, which ships no code. */
  typeOnly?: boolean
}

// --- files ---------------------------------------------------------------------------------------------------------

export type FileRole = 'source' | 'test' | 'config' | 'doc' | 'infra'

export interface ArchFile {
  path: string
  /** Language id from the inventory table, e.g. `ts`, `py`, `cs`. */
  lang: string
  role: FileRole
  loc: number
  bytes: number
  /** Index into `CodebaseMap.nodes`, or -1 when no component owns it (config, docs). */
  node: number
  /** Resolved imports inside the repository, as indices into `CodebaseMap.files`. Capped per file. */
  imports: number[]
  /** Files that import this one. */
  fanIn: number
  /** Relative imports that point at nothing. */
  unresolved: number
}

// --- entries, interfaces ------------------------------------------------------------------------------------------

export type EntryKind = 'app' | 'html' | 'cli' | 'server' | 'worker' | 'script' | 'container' | 'workflow' | 'function'

export interface EntryPoint {
  id: string
  kind: EntryKind
  /** Short name, e.g. `main`, `npm run dev`, `GET /api/users`. */
  label: string
  path: string
  line: number
  /** Index into `CodebaseMap.nodes` of the component or infra asset that holds it, or -1. */
  node: number
  provenance: Provenance
  /** Why this counts as an entry point. */
  why: string
}

export type InterfaceKind = 'ipc' | 'http' | 'expose' | 'socket'

/** A named seam between two parts: an IPC channel, an HTTP route, an object exposed to the page. */
export interface ArchInterface {
  id: string
  kind: InterfaceKind
  /** `trace:sessions:list`, `GET /api/users/{}`, `window.trace`. */
  name: string
  providers: Evidence[]
  consumers: Evidence[]
  /** Node indices on each side. */
  providerNodes: number[]
  consumerNodes: number[]
  /** `matched` when both sides were found in this repository. */
  status: 'matched' | 'no-provider' | 'no-consumer'
}

// --- findings ------------------------------------------------------------------------------------------------------

export type FindingKind =
  | 'cycle'
  | 'layer'
  | 'runtime'
  | 'unresolved'
  | 'hotspot'
  | 'untested'
  | 'unreferenced'
  | 'no-provider'
  | 'no-consumer'
  | 'infra-ref'

export interface Finding {
  id: string
  kind: FindingKind
  /** `warn` is a structural inconsistency worth checking; `info` is context. Neither is a score of quality or risk. */
  level: 'warn' | 'info'
  title: string
  detail: string
  provenance: Provenance
  nodes: number[]
  edges: number[]
  files: number[]
  evidence: Evidence[]
}

// --- the map -------------------------------------------------------------------------------------------------------

export interface LangStat {
  lang: string
  files: number
  loc: number
}

export interface MapStats {
  /** Paths that remain after dependencies, build output, lock files and generated code are left out. */
  listed: number
  /** Files whose text was read and analyzed. */
  analyzed: number
  loc: number
  langs: LangStat[]
  /** Files the analyzer saw but could not look inside: too large, binary, unsupported. */
  unread: number
  /** Files in languages whose imports are not analyzed (still counted in lines of code). */
  noImportAnalysis: number
  elapsedMs: number
}

export interface CodebaseMap {
  version: 1
  repoName: string
  ref: string
  generatedAt: string
  stats: MapStats
  /** Anything the reader should know before trusting the picture: caps hit, languages not analyzed. */
  notes: string[]
  nodes: ArchNode[]
  edges: ArchEdge[]
  files: ArchFile[]
  entries: EntryPoint[]
  interfaces: ArchInterface[]
  findings: Finding[]
  /** Tiers that have at least one node, front to back. */
  tiers: Tier[]
}

// --- limits shared by the reader and the analyzer ------------------------------------------------------------------

export const LIMITS = {
  /** Source files whose text is read. */
  maxReadFiles: 6000,
  /** Bytes of text read in total. */
  maxReadBytes: 48 * 1024 * 1024,
  /** Largest single file that is read. */
  maxFileBytes: 512 * 1024,
  /** Components shown; smaller siblings are merged beyond this. */
  maxComponents: 28,
  /** Resolved imports kept per file. */
  maxImportsPerFile: 64,
  /** Files listed per node. */
  maxFilesPerNode: 400,
  /** Evidence lines per edge or finding. */
  maxEvidence: 6,
  /** Characters kept of an evidence line. */
  maxEvidenceChars: 160
} as const
