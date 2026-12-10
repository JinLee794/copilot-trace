// Which files of a repository are worth reading for the architecture map, and in what order. Pure, so the limits and the
// priorities are testable without a repository. The reader (in the main process) only executes the plan.
import { isIgnoredPath, isInfraPath, langOf, fileRole } from './inventory'
import { basename, toPosix } from '../paths'
import { LIMITS } from './types'

export type ReadKind = 'source' | 'manifest' | 'infra'

export interface ReadCandidate {
  path: string
  kind: ReadKind
  /** Most bytes read of this file. */
  limit: number
}

/** Settings files are small; a bigger one is not a manifest anyone wrote by hand. */
export const SETTINGS_MAX_BYTES = 128 * 1024
const MAX_SETTINGS_FILES = 400
const MAX_PLAIN_YAML = 200

const MANIFEST =
  /^(?:package\.json|tsconfig(?:\.[\w.-]+)?\.json|jsconfig\.json|go\.mod|pyproject\.toml|cargo\.toml|pom\.xml|build\.gradle(?:\.kts)?|composer\.json|gemfile|setup\.py|deno\.jsonc?|pnpm-workspace\.yaml|host\.json|[^/]+\.(?:csproj|fsproj))$/i

/** Folders where a plain `.yaml` is likely to be a Kubernetes, Helm or deployment manifest. */
const YAML_FOLDER = /(?:^|\/)(?:k8s|kube|kubernetes|deploy|deployment|deployments|manifests?|charts?|helm|infra|infrastructure|stacks?|swarm|argocd|flux|overlays|base|environments)(?:\/|$)/i

/** Classes of file whose text is read, or null when the file is only counted. */
export function classifyRead(path: string): ReadCandidate | null {
  const p = toPosix(path)
  if (isIgnoredPath(p)) return null
  const name = basename(p)
  const lang = langOf(p)
  if (isInfraPath(p)) return { path: p, kind: 'infra', limit: SETTINGS_MAX_BYTES }
  if (MANIFEST.test(name)) return { path: p, kind: 'manifest', limit: SETTINGS_MAX_BYTES }
  if (lang === 'yaml' && YAML_FOLDER.test(p)) return { path: p, kind: 'infra', limit: SETTINGS_MAX_BYTES }
  const role = fileRole(p, lang)
  if (role === 'source' || role === 'test') return { path: p, kind: 'source', limit: LIMITS.maxFileBytes }
  return null
}

export interface ReadPlan {
  /** Files to read, settings first, then source files from the top of the tree down. */
  read: ReadCandidate[]
  /** Source files left out because they exceed the per-file limit. */
  tooLarge: number
  /** Files left out because a count or byte limit was reached. */
  overLimit: number
  /** Candidates of any kind. */
  candidates: number
}

export interface PlanLimits {
  maxFiles: number
  maxBytes: number
}

const depth = (path: string): number => path.split('/').length

/**
 * `size` is null when the listing does not say (the working tree is measured as it is read); the reader then enforces
 * the byte limit itself.
 */
export function planReads(
  entries: ReadonlyArray<{ path: string; size: number | null }>,
  limits: PlanLimits = { maxFiles: LIMITS.maxReadFiles, maxBytes: LIMITS.maxReadBytes }
): ReadPlan {
  const settings: ReadCandidate[] = []
  const source: Array<ReadCandidate & { size: number | null }> = []
  let plainYaml = 0
  let candidates = 0
  let tooLarge = 0
  let overLimit = 0
  for (const entry of entries) {
    const c = classifyRead(entry.path)
    if (c === null) continue
    candidates++
    if (entry.size !== null && entry.size > c.limit) {
      if (c.kind === 'source') tooLarge++
      continue
    }
    if (c.kind === 'source') {
      source.push({ ...c, size: entry.size })
      continue
    }
    const isPlainYaml = langOf(c.path) === 'yaml' && !isInfraPath(c.path)
    if (isPlainYaml && ++plainYaml > MAX_PLAIN_YAML) {
      overLimit++
      continue
    }
    if (settings.length >= MAX_SETTINGS_FILES) {
      overLimit++
      continue
    }
    settings.push(c)
  }

  // Shallow files describe the structure best, so they are read first if the limits bite.
  source.sort((a, b) => depth(a.path) - depth(b.path) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  settings.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))

  const read: ReadCandidate[] = [...settings]
  let bytes = 0
  let count = settings.length
  for (const file of source) {
    const size = file.size ?? 0
    if (count >= limits.maxFiles || bytes + size > limits.maxBytes) {
      overLimit++
      continue
    }
    count++
    bytes += size
    read.push({ path: file.path, kind: file.kind, limit: file.limit })
  }
  return { read, tooLarge, overLimit, candidates }
}
