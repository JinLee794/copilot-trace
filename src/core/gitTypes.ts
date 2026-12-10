// Types shared by the read-only Git service (main process) and the "Final changes" view (renderer).

export interface RefInfo {
  name: string
  kind: 'branch' | 'remote' | 'tag'
  sha: string
}

export interface RepoInfo {
  /** Opaque handle. The renderer never sees or supplies filesystem paths. */
  token: string
  /** Basename of the repository root. */
  name: string
  /** Current branch name, or `HEAD` when detached. */
  headRef: string
  headSha: string
  /** Best guess for the integration branch (`origin/HEAD`, `main`, `master`), or null. */
  defaultBase: string | null
  refs: RefInfo[]
  /** True when tracked files or untracked files differ from HEAD. */
  dirty: boolean
  /** Path from the repository root to the session working directory, when the session is inside it. */
  sessionPrefix?: string | null
}

export type ChangeStatus = 'A' | 'M' | 'D' | 'R' | 'C' | 'T' | 'U'

export interface ChangedFile {
  /** Repository-relative path using `/` separators. */
  path: string
  /** Previous path for renames and copies. */
  oldPath?: string
  status: ChangeStatus
  /** Null for binary files. */
  additions: number | null
  deletions: number | null
  binary: boolean
  /** True for files that are not tracked yet (only possible when comparing against the working tree). */
  untracked?: boolean
}

/** `WORKTREE` as the head means tracked changes plus untracked files in the working tree. */
export const WORKTREE_HEAD = 'WORKTREE'

export interface ChangeSet {
  /** Opaque handle for later diff requests. */
  compareId: string
  repoName: string
  base: string
  head: string
  baseSha: string
  /** Diffs are taken against the merge base, like a pull request. */
  mergeBaseSha: string
  headSha: string | null
  files: ChangedFile[]
  /** True when the file list was capped. */
  truncated: boolean
  totals: { files: number; additions: number; deletions: number }
  generatedAt: string
}

export interface DiffLine {
  type: 'context' | 'add' | 'del'
  text: string
  oldNo?: number
  newNo?: number
}

export interface DiffHunk {
  header: string
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: DiffLine[]
}

export interface FileDiff {
  path: string
  oldPath?: string
  binary: boolean
  /** True when the diff text was cut at the size limit. */
  truncated: boolean
  hunks: DiffHunk[]
  /** Size in bytes of the full diff text before truncation. */
  byteLength: number
  /** Free-form note, e.g. "Mode change only" or "File too large to diff". */
  note?: string
}

export interface FileContent {
  path: string
  side: 'base' | 'head'
  exists: boolean
  binary: boolean
  truncated: boolean
  text: string
}
