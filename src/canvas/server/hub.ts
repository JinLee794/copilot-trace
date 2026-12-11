// The process-wide half of the canvas server: one per extension process, used by every panel it serves. Session
// discovery, workspace info and the Git service live here. Parsing, the parsed-session cache and the permit to analyze
// belong to the pool, which is shared by every TRACE canvas process of the OS user (see coordinator.ts), so a log open
// in two conversations is parsed once and kept once. Everything is read-only, as in the desktop app.
import { realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { LoadProgress, SessionList } from '../../core/api'
import type { CodebaseMap } from '../../core/arch/types'
import type { PrOpened } from '../../core/pr'
import { discoverSessions, eventsPathFor, readWorkspaceInfo, SESSION_ID, type WorkspaceInfo } from '../../main/discovery'
import type { EvidenceSource } from '../../main/evidenceReader'
import { GitService } from '../../main/git'
import { GhCliTransport } from '../../main/github'
import type { SessionDigest } from '../../main/importFile'
import { PrService } from '../../main/pr'
import { friendlyError, ServiceError } from '../../main/sessions'
import type { Coordinator, CoordinationStats } from './coordinator'
import { JobAbortedError, JobQueue, type QueueStats } from './jobs'
import type { AnalyzeFn } from './workers'

/** A session id under the session root, or an absolute path that Copilot (never the page) supplied. */
export type SourceSpec = { kind: 'id'; id: string } | { kind: 'path'; path: string }

export interface LoadedJson {
  json: Uint8Array
  digest: SessionDigest
  source: EvidenceSource
  info: WorkspaceInfo
  cached: boolean
}

export interface HubStats {
  /** The shared pool: parses, cache, analyses and live scenes of every TRACE canvas process of this user. */
  pool: CoordinationStats
  /** Analyses this process is running or waiting to run. */
  localAnalyses: QueueStats
}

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
  pool: Coordinator
  analyze: AnalyzeFn
  root?: () => string
  git?: () => GitService
  /** Builds the pull-request service for a Git service. Tests supply one over a fake GitHub transport. */
  pullRequests?: (git: GitService) => PrService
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
  /** Joins identical analysis requests from this process; the pool's permit then runs one analysis at a time overall. */
  readonly analyses = new JobQueue<CodebaseMap>(1, 2)
  /**
   * Pull requests being read from GitHub: two at a time, two more waiting, identical requests joined. Each read also
   * passes through the transport's own cap on `gh` processes, so a large pull request never starts a flood of them.
   */
  readonly pullRequestReads = new JobQueue<PrOpened>(2, 2)
  git: GitService
  pr: PrService
  private listing: { at: number; promise: Promise<SessionList> } | null = null
  private known: { at: number; promise: Promise<string[]> } | null = null

  constructor(private readonly options: HubOptions) {
    this.git = options.git?.() ?? new GitService()
    this.pr = this.newPullRequests()
  }

  private newPullRequests(): PrService {
    return this.options.pullRequests?.(this.git) ?? new PrService({ transport: new GhCliTransport(), git: this.git })
  }

  get pool(): Coordinator {
    return this.options.pool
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
   * The session as the JSON the page receives, from the shared pool: served from its cache when the file is unchanged,
   * otherwise parsed once, however many panels in however many conversations ask at the same time.
   */
  async load(spec: SourceSpec, options: { signal?: AbortSignal; onProgress?: (progress: LoadProgress) => void } = {}): Promise<LoadedJson> {
    const { path } = await this.locate(spec)
    const info = await readWorkspaceInfo(dirname(path))
    const label = `${basename(dirname(path))}/${basename(path)}`
    try {
      const loaded = await this.options.pool.load({ path, label, cwd: info.cwd }, options)
      return { json: loaded.json, digest: loaded.digest, source: { path, size: loaded.size, mtimeMs: loaded.mtimeMs }, info, cached: loaded.cached }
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

  /**
   * Reads and maps a repository snapshot in the analysis worker, holding the pool's analysis permit while it does. If
   * the process that granted the permit goes away mid-analysis, the analysis stops and waits for a new permit. A pull
   * request is mapped from its local clone at the pinned head commit, named after the GitHub repository.
   */
  analyze(token: string, source: string, signal?: AbortSignal): Promise<CodebaseMap> {
    return this.analyses.run(
      `${token}\0${source}`,
      async (jobSignal) => {
        for (let attempt = 0; ; attempt++) {
          const permit = await this.options.pool.acquire('analysis', jobSignal)
          try {
            const input = this.pr.ownsRepo(token) ? await this.pr.snapshotInput(token, source) : await this.git.snapshot(token, source)
            if (jobSignal.aborted) throw new JobAbortedError()
            return await this.options.analyze(input, AbortSignal.any([jobSignal, permit.lost]))
          } catch (error) {
            if (permit.lost.aborted && !jobSignal.aborted && attempt < 2) continue
            throw error
          } finally {
            permit.release()
          }
        }
      },
      { signal }
    )
  }

  /**
   * Pins a pull request's current revision for one panel (`scope`). The same panel asking twice at once reads it once;
   * two panels each get a snapshot of their own, so closing one never takes the other's away.
   */
  openPullRequest(scope: string, reference: string, localRepoToken: string | null, signal?: AbortSignal): Promise<PrOpened> {
    const pr = this.pr
    return this.pullRequestReads.run(`open\0${scope}\0${reference}\0${localRepoToken ?? ''}`, (jobSignal) => pr.open(reference, localRepoToken, jobSignal), { signal })
  }

  /** Pins the pull request's current revision again; the old snapshot is released once the new one exists. */
  repinPullRequest(snapshotId: string, signal?: AbortSignal): Promise<PrOpened> {
    const pr = this.pr
    return this.pullRequestReads.run(`repin\0${snapshotId}`, (jobSignal) => pr.repin(snapshotId, jobSignal), { signal })
  }

  async stats(): Promise<HubStats> {
    return { pool: await this.options.pool.stats(), localAnalyses: this.analyses.stats() }
  }

  /** Stops this process's work and forgets its sessions, repositories, comparisons and pull requests. The pool is left to its owner. */
  reset(): void {
    this.analyses.cancelAll()
    this.pullRequestReads.cancelAll()
    this.pr.closeAll()
    this.listing = null
    this.known = null
    this.git = this.options.git?.() ?? new GitService()
    this.pr = this.newPullRequests()
  }
}
