// The whole surface the renderer can reach. Nothing here takes a file-system path: the renderer only ever holds
// opaque handles that the main process issued, so a compromised page cannot ask for arbitrary files.
import type { CodebaseMap } from './arch/types'
import type { ChangeSet, FileContent, FileDiff, RepoInfo } from './gitTypes'
import type { PrDetail, PrDetailKind, PrFeedbackPage, PrOpened, PrRevisionCheck, PrStream } from './pr'
import type { ParsedSession, RawEvidence, RawRef, SessionSummary } from './types'

export interface ApiError {
  code: string
  message: string
}

export type ApiResult<T> = { ok: true; value: T } | { ok: false; error: ApiError }

export interface SessionList {
  /** `~`-redacted location that was scanned. */
  rootLabel: string
  /** Sessions with an events.jsonl in that location. */
  total: number
  sessions: SessionSummary[]
}

export interface LoadedSession {
  /** Opaque handle for evidence and Git lookups. Release it when the session is closed. */
  handle: string
  session: ParsedSession
  /** True when a working directory is known, so a repository can be offered without asking. */
  repoHint: boolean
}

export interface LoadProgress {
  bytes: number
  total: number
  records: number
}

export interface TraceApi {
  platform: string
  listSessions(): Promise<ApiResult<SessionList>>
  loadSession(id: string): Promise<ApiResult<LoadedSession>>
  /**
   * Opens the native file dialog. Resolves to null when the user cancels. Absent where there is no native dialog (the
   * Copilot canvas), which offers only discovered sessions and logs that Copilot opens for it.
   */
  pickEventsFile?(): Promise<ApiResult<LoadedSession | null>>
  releaseSession(handle: string): Promise<void>
  getEvidence(handle: string, refs: RawRef[]): Promise<ApiResult<RawEvidence[]>>
  onLoadProgress(listener: (progress: LoadProgress) => void): () => void

  /** Repository containing the session's recorded working directory, if there is one. */
  repoForSession(handle: string): Promise<ApiResult<RepoInfo | null>>
  /**
   * Lets the person choose a repository: the native folder dialog in the desktop app, an in-page list of known
   * repositories in the Copilot canvas. Resolves to null when the user cancels.
   */
  pickRepo(handle: string | null): Promise<ApiResult<RepoInfo | null>>
  compare(repoToken: string, base: string, head: string): Promise<ApiResult<ChangeSet>>
  fileDiff(compareId: string, path: string): Promise<ApiResult<FileDiff>>
  fileContent(compareId: string, path: string, side: 'base' | 'head'): Promise<ApiResult<FileContent>>
  /**
   * Reads the repository behind `repoToken` (read-only) and maps its structure. `source` is a ref name from
   * `RepoInfo.refs`, or WORKTREE_HEAD for the working tree.
   */
  analyzeCodebase(repoToken: string, source: string): Promise<ApiResult<CodebaseMap>>

  /**
   * Pull-request review. Everything here only reads from GitHub (through the GitHub CLI the person already signed in
   * with): nothing is posted, replied to, resolved or approved, and no remote state changes.
   *
   * `openPullRequest` pins one base/head revision of a pull request and returns it with its changed-file inventory as
   * a `ChangeSet` the Final changes and Architecture views already understand. `localRepoToken` optionally names a
   * clone (from `pickRepo`) that is used, when it holds the pinned commits, instead of fetching file text from GitHub.
   */
  openPullRequest(reference: string, localRepoToken: string | null): Promise<ApiResult<PrOpened>>
  /** Asks GitHub whether the pinned revision is still the pull request's current one. Never changes the pin. */
  checkPullRequest(snapshotId: string): Promise<ApiResult<PrRevisionCheck>>
  /** Pins the pull request's current revision as a new snapshot, then releases the old one. A failure keeps the old. */
  repinPullRequest(snapshotId: string): Promise<ApiResult<PrOpened>>
  /** One page of review feedback of a stream. `cursor` is null for the first page, else the previous page's `next`. */
  loadPrFeedback(snapshotId: string, stream: PrStream, cursor: string | null): Promise<ApiResult<PrFeedbackPage>>
  /** The full discussion of one listed thread or comment (its reply chain), read on demand. */
  getPrDetail(snapshotId: string, kind: PrDetailKind, id: string): Promise<ApiResult<PrDetail>>
  closePullRequest(snapshotId: string): Promise<void>
}

declare global {
  interface Window {
    trace?: TraceApi
  }
}

export const CHANNELS = {
  listSessions: 'trace:sessions:list',
  loadSession: 'trace:sessions:load',
  pickEventsFile: 'trace:sessions:pick',
  releaseSession: 'trace:sessions:release',
  getEvidence: 'trace:sessions:evidence',
  loadProgress: 'trace:sessions:progress',
  repoForSession: 'trace:git:for-session',
  pickRepo: 'trace:git:pick',
  compare: 'trace:git:compare',
  fileDiff: 'trace:git:diff',
  fileContent: 'trace:git:content',
  analyzeCodebase: 'trace:arch:analyze',
  openPullRequest: 'trace:pr:open',
  checkPullRequest: 'trace:pr:check',
  repinPullRequest: 'trace:pr:repin',
  loadPrFeedback: 'trace:pr:feedback',
  getPrDetail: 'trace:pr:detail',
  closePullRequest: 'trace:pr:close'
} as const
