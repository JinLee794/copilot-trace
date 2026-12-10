// The shared half of the canvas server: one per extension process, used by every panel. Session discovery, parsing,
// the parsed-session cache, the Git service and the analysis queue live here, so a second panel on the same log costs
// no second parse and no second worker. Everything is read-only, as in the desktop app.
import { realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { LoadProgress, SessionList } from '../../core/api'
import type { CodebaseMap } from '../../core/arch/types'
import { discoverSessions, eventsPathFor, readWorkspaceInfo, SESSION_ID, type WorkspaceInfo } from '../../main/discovery'
import type { EvidenceSource } from '../../main/evidenceReader'
import { GitService } from '../../main/git'
import type { SessionDigest } from '../../main/importFile'
import { friendlyError, ServiceError } from '../../main/sessions'
import { ByteBudgetCache, type CacheStats } from './cache'
import { JobAbortedError, JobQueue, type QueueStats } from './jobs'
import type { AnalyzeFn, EncodedSession, ParseJsonFn } from './workers'

/** A session id under the session root, or an absolute path that Copilot (never the page) supplied. */
export type SourceSpec = { kind: 'id'; id: string } | { kind: 'path'; path: string }

export interface LoadedJson {
  json: Uint8Array
  digest: SessionDigest
  source: EvidenceSource
  info: WorkspaceInfo
  cached: boolean
}

interface CachedMeta {
  digest: SessionDigest
  size: number
  mtimeMs: number
}

export interface HubStats {
  cache: CacheStats
  parses: QueueStats
  analyses: QueueStats
}

export const DEFAULT_CACHE_BYTES = 192 * 1024 * 1024
const LIST_TTL_MS = 3_000
const CANDIDATE_TTL_MS = 30_000
const CANDIDATE_SESSIONS = 80
const MAX_KNOWN_REPOSITORIES = 40

/** Where Copilot keeps session logs: `$COPILOT_HOME/session-state`, `~/.copilot/session-state` by default. */
export function canvasSessionRoot(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.TRACE_SESSION_ROOT
  if (override && override.trim() !== '') return override
  const home = env.COPILOT_HOME && env.COPILOT_HOME.trim() !== '' ? env.COPILOT_HOME : join(homedir(), '.copilot')
  return join(home, 'session-state')
}

export interface HubOptions {
  parse: ParseJsonFn
  analyze: AnalyzeFn
  root?: () => string
  cacheBytes?: number
  /** Maximum logs waiting to be parsed behind the one being parsed. */
  maxQueuedParses?: number
  git?: () => GitService
}

async function mapLimit<T, R>(items: readonly T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++
      results[index] = await task(items[index])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

export async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

export class TraceHub {
  readonly cache: ByteBudgetCache<CachedMeta>
  readonly parses: JobQueue<EncodedSession, LoadProgress>
  readonly analyses = new JobQueue<CodebaseMap>(1, 2)
  git: GitService
  private listing: { at: number; promise: Promise<SessionList> } | null = null
  private known: { at: number; promise: Promise<string[]> } | null = null

  constructor(private readonly options: HubOptions) {
    this.cache = new ByteBudgetCache<CachedMeta>(options.cacheBytes ?? DEFAULT_CACHE_BYTES)
    this.parses = new JobQueue<EncodedSession, LoadProgress>(1, options.maxQueuedParses ?? 3)
    this.git = options.git?.() ?? new GitService()
  }

  root(): string {
    return this.options.root?.() ?? canvasSessionRoot()
  }

  /** Discovered sessions. Panels opening together share one directory scan. */
  list(): Promise<SessionList> {
    const now = Date.now()
    if (this.listing && now - this.listing.at < LIST_TTL_MS) return this.listing.promise
    const promise = discoverSessions(this.root())
    this.listing = { at: now, promise }
    promise.catch(() => {
      if (this.listing?.promise === promise) this.listing = null
    })
    return promise
  }

  eventsPath(spec: SourceSpec): string {
    if (spec.kind === 'path') return spec.path
    const path = typeof spec.id === 'string' && SESSION_ID.test(spec.id) ? eventsPathFor(this.root(), spec.id) : null
    if (path === null) throw new ServiceError('bad-id', 'That is not a valid session id.')
    return path
  }

  /** Checks that a source names a readable regular file, and returns its resolved path. */
  async locate(spec: SourceSpec): Promise<{ path: string; size: number; mtimeMs: number }> {
    try {
      const path = await realpath(this.eventsPath(spec))
      const info = await stat(path)
      if (!info.isFile()) throw new ServiceError('not-a-file', 'That is not a file.')
      return { path, size: info.size, mtimeMs: info.mtimeMs }
    } catch (error) {
      throw friendlyError(error)
    }
  }

  /**
   * The session as the JSON the page receives. Served from the cache when the file is unchanged; otherwise parsed in a
   * worker, once, however many panels ask at the same time.
   */
  async load(spec: SourceSpec, options: { signal?: AbortSignal; onProgress?: (progress: LoadProgress) => void } = {}): Promise<LoadedJson> {
    const { path, size, mtimeMs } = await this.locate(spec)
    const info = await readWorkspaceInfo(dirname(path))
    const fingerprint = `${size}:${mtimeMs}`
    const hit = this.cache.get(path, fingerprint)
    if (hit) {
      return { json: hit.value, digest: hit.meta.digest, source: { path, size: hit.meta.size, mtimeMs: hit.meta.mtimeMs }, info, cached: true }
    }
    const label = `${basename(dirname(path))}/${basename(path)}`
    try {
      const encoded = await this.parses.run(`${path}\0${fingerprint}`, (signal, progress) => this.options.parse({ path, label, cwd: info.cwd }, signal, progress), options)
      this.cache.set(path, fingerprint, encoded.json, { digest: encoded.digest, size: encoded.size, mtimeMs: encoded.mtimeMs })
      return { json: encoded.json, digest: encoded.digest, source: { path, size: encoded.size, mtimeMs: encoded.mtimeMs }, info, cached: false }
    } catch (error) {
      throw friendlyError(error)
    }
  }

  /** Repositories recent sessions worked in, newest first. Only folders that still exist are offered. */
  knownRepositories(): Promise<string[]> {
    const now = Date.now()
    if (this.known && now - this.known.at < CANDIDATE_TTL_MS) return this.known.promise
    const promise = (async () => {
      const root = this.root()
      const recent = (await this.list()).sessions.slice(0, CANDIDATE_SESSIONS)
      const infos = await mapLimit(recent, 16, (s) => readWorkspaceInfo(join(root, s.id)))
      const seen = new Set<string>()
      const dirs: string[] = []
      for (const info of infos) {
        const dir = info.gitRoot ?? info.cwd
        if (dir && !seen.has(dir)) {
          seen.add(dir)
          dirs.push(dir)
        }
      }
      const exists = await mapLimit(dirs, 16, isDirectory)
      return dirs.filter((_, i) => exists[i]).slice(0, MAX_KNOWN_REPOSITORIES)
    })()
    this.known = { at: now, promise }
    promise.catch(() => {
      if (this.known?.promise === promise) this.known = null
    })
    return promise
  }

  /** Reads and maps a repository snapshot in the analysis worker. The same map asked for twice at once is computed once. */
  analyze(token: string, source: string, signal?: AbortSignal): Promise<CodebaseMap> {
    return this.analyses.run(
      `${token}\0${source}`,
      async (jobSignal) => {
        const input = await this.git.snapshot(token, source)
        if (jobSignal.aborted) throw new JobAbortedError()
        return this.options.analyze(input, jobSignal)
      },
      { signal }
    )
  }

  stats(): HubStats {
    return { cache: this.cache.stats(), parses: this.parses.stats(), analyses: this.analyses.stats() }
  }

  /** Stops all work and forgets everything: parsed sessions, open repositories and comparisons. */
  reset(): void {
    this.parses.cancelAll()
    this.analyses.cancelAll()
    this.cache.clear()
    this.listing = null
    this.known = null
    this.git = this.options.git?.() ?? new GitService()
  }
}
