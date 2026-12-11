// Read-only Git access for the "Final changes" view. Main process only.
//
// Safety model: git never runs through a shell; only the subcommands in GitSubcommand are used; every value
// placed in an argument list is a literal, a validated ref, or a path taken from our own parsed git output;
// and the environment and config are stripped of anything that could run a program or redirect git to
// another repository (see SAFE_GIT_ARGS and gitEnvironment).
//
// Content filters need per-repository care. Git runs a configured clean/process filter whenever it compares
// the working tree with the index, and no flag disables that, so every driver the configuration defines (from
// any scope) is switched off with `-c filter.<name>.*=` overrides (see FilterGuard). If that cannot be done
// safely, commands that could reach a filter are refused instead.
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { lstat, open, realpath, stat } from 'node:fs/promises'
import { devNull } from 'node:os'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { isIgnoredPath } from '../core/arch/inventory'
import { planReads, type ReadCandidate } from '../core/arch/readPlan'
import { LIMITS, type AnalyzeInput, type InputFile } from '../core/arch/types'
import { countLines, parseUnifiedDiff, synthesizeAddedDiff } from '../core/gitDiff'
import type { ChangedFile, ChangeSet, ChangeStatus, FileContent, FileDiff, RefInfo, RepoInfo } from '../core/gitTypes'
import { WORKTREE_HEAD } from '../core/gitTypes'

export type GitErrorCode =
  | 'git-missing'
  | 'not-a-repo'
  | 'bad-ref'
  | 'no-merge-base'
  | 'unknown-token'
  | 'unknown-file'
  | 'timeout'
  | 'failed'

export class GitError extends Error {
  readonly code: GitErrorCode

  constructor(code: GitErrorCode, message: string) {
    super(message)
    this.name = 'GitError'
    this.code = code
  }
}

export interface GitServiceOptions {
  /** Executable to run. Defaults to `git` from PATH. */
  gitBinary?: string
  /** Most files listed per comparison. Default 2000. */
  maxFiles?: number
  /** Most bytes of diff output parsed per file. Default 400_000. */
  maxDiffBytes?: number
  /** Most bytes of file content returned per side. Default 400_000. */
  maxFileBytes?: number
  /** Time limit for each git invocation. Default 15_000. */
  timeoutMs?: number
}

const DEFAULT_MAX_FILES = 2000
const DEFAULT_MAX_DIFF_BYTES = 400_000
const DEFAULT_MAX_FILE_BYTES = 400_000
const DEFAULT_TIMEOUT_MS = 15_000

const MAX_REFS = 300
const MAX_UNTRACKED_FILES = 500
const MAX_REMEMBERED_COMPARES = 20
const MAX_REMEMBERED_REPOS = 50
const MAX_PATH_CHARS = 4096

const SMALL_OUTPUT_BYTES = 1024 * 1024
const UNTRACKED_LIST_BYTES = 8 * 1024 * 1024
const MIN_DIFF_OUTPUT_BYTES = 16 * 1024 * 1024
const LARGE_OUTPUT_BYTES = 64 * 1024 * 1024
const BINARY_SNIFF_BYTES = 8000
const UNTRACKED_READ_CONCURRENCY = 12
const FILTER_SCAN_BYTES = 256 * 1024
const MAX_FILTER_DRIVERS = 32

// Reading a whole repository for the architecture map.
const SNAPSHOT_LIST_BYTES = 24 * 1024 * 1024
const SNAPSHOT_TIMEOUT_MS = 60_000
const SNAPSHOT_BATCH = 96
const MAX_SNAPSHOT_PATHS = 60_000

const REF_PATTERN = /^[A-Za-z0-9._/@+~^:-]{1,200}$/
const SHA_PATTERN = /^[0-9a-f]{40,64}$/
/** One `git ls-tree -r -l -z` record: mode, type, object id, size (padded, `-` for a submodule), a tab, then the path. */
const TREE_ENTRY = /^(\d{6}) (\w+) ([0-9a-f]{40,64}) +(\d+|-)\t([\s\S]+)$/
const REF_FORMAT = '%(refname)%00%(objectname)%00%(objecttype)%00%(*objectname)%00%(*objecttype)'

// Driver names reach git as `-c filter.<name>.<variable>=`. Git splits that at the first `=` and accepts
// keys it cannot represent without complaint, so only plain names are overridden and anything else is refused.
const FILTER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/
const FILTER_CONFIG_REGEXP = '^filter\\..*\\.(clean|smudge|process|required)$'
const FILTER_KEY_PATTERN = /^filter\.([\s\S]*)\.(?:clean|smudge|process|required)$/i

/** The only subcommands this service may run. All of them are read-only. */
type GitSubcommand =
  | 'rev-parse'
  | 'symbolic-ref'
  | 'for-each-ref'
  | 'status'
  | 'merge-base'
  | 'diff'
  | 'ls-files'
  | 'ls-tree'
  | 'cat-file'
  | 'config'

/**
 * Prefix of every invocation: no pager, no index rewrites, no program execution driven by repository config,
 * and pathspecs are literal (so `[x].txt` cannot match `x.txt`).
 * `diff.external` is emptied on purpose: an empty value is not a runnable program, so a `git diff` that forgets
 * `--no-ext-diff` fails loudly instead of launching a configured tool. Use DIFF_FLAGS for every diff.
 */
const SAFE_GIT_ARGS: readonly string[] = [
  '--no-pager',
  '--no-optional-locks',
  '-c',
  'core.fsmonitor=false',
  '-c',
  `core.hooksPath=${devNull}`,
  '-c',
  'protocol.ext.allow=never',
  '-c',
  'diff.external=',
  '-c',
  'core.quotepath=false',
  '--literal-pathspecs'
]

/**
 * Flags of every diff. A submodule's own configuration (its fsmonitor, filters and external diff) would run if git
 * looked inside it, so `dirty` stops git from inspecting its working tree and `short` from diffing its history;
 * a changed submodule commit is still listed. Global `-c` overrides do not help here: they cover this
 * repository's filter drivers, not those a nested repository defines for itself.
 */
const DIFF_FLAGS: readonly string[] = [
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--ignore-submodules=dirty',
  '--submodule=short',
  '-M'
]

const STATUS_FLAGS: readonly string[] = [
  '--porcelain=v1',
  '-z',
  '--untracked-files=normal',
  '--ignore-submodules=dirty'
]

/** Variables that can redirect git to another repository/config or make it execute a program. */
const BLOCKED_ENV =
  /^(?:GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|PREFIX|EXTERNAL_DIFF|DIFF_OPTS|ASKPASS|PROXY_COMMAND|CONFIG\w*|SSH\w*|TRACE\w*)|SSH_ASKPASS)$/i

const execFileAsync = promisify(execFile)

interface ExecFailure extends Error {
  code?: number | string | null
  killed?: boolean
  stdout?: Buffer | string
  stderr?: Buffer | string
}

interface RunOptions {
  cwd: string
  /** Non-zero exit codes the caller interprets itself instead of getting a GitError. */
  okExit?: readonly number[]
  maxBuffer?: number
  /** Return the output read so far (flagged `truncated`) instead of failing when it exceeds maxBuffer. */
  allowTruncate?: boolean
}

interface GuardedRunOptions extends RunOptions {
  guard: FilterGuard
  /** The command compares committed objects only, which no content filter can reach. */
  treeOnly?: boolean
}

interface RunResult {
  code: number
  stdout: Buffer
  stderr: string
  truncated: boolean
}

/** Either `-c` overrides that switch off every content filter the configuration defines, or why that is unsafe. */
type FilterGuard = { ok: true; args: readonly string[] } | { ok: false; reason: string }

interface RepoRecord {
  root: string
  /** Replaced whenever the repository's filter configuration is read again. */
  filters: FilterGuard
}

/** A repository directory and the filter guard in force for one operation. */
interface RepoScope {
  cwd: string
  guard: FilterGuard
}

interface CompareRecord {
  repo: RepoRecord
  mergeBaseSha: string
  /** Null when the head side is the working tree. */
  headSha: string | null
  files: Map<string, ChangedFile>
}

interface NameStatusEntry {
  status: ChangeStatus
  path: string
  oldPath?: string
}

interface LineCounts {
  additions: number | null
  deletions: number | null
}

type WorktreeFile =
  | { kind: 'missing' }
  | { kind: 'symlink' }
  | { kind: 'other' }
  | { kind: 'file'; bytes: Buffer; size: number }

interface SnapshotEntry {
  path: string
  /** Bytes, when the listing says (a commit does; the working tree does not). */
  size: number | null
  /** Object id of the blob, for a commit. */
  blob: string | null
}

interface SnapshotListing {
  entries: SnapshotEntry[]
  truncated: boolean
}

interface SnapshotRead {
  /** Null when the file is binary, too large or not a regular file. */
  text: string | null
  size: number
  /** Listed by the index but gone from disk. */
  missing?: boolean
}

export class GitService {
  private readonly gitBinary: string
  private readonly maxFiles: number
  private readonly maxDiffBytes: number
  private readonly maxFileBytes: number
  private readonly timeoutMs: number
  private readonly repos = new Map<string, RepoRecord>()
  private readonly compares = new Map<string, CompareRecord>()

  constructor(options: GitServiceOptions = {}) {
    this.gitBinary = options.gitBinary || 'git'
    this.maxFiles = positiveInt(options.maxFiles, DEFAULT_MAX_FILES)
    this.maxDiffBytes = positiveInt(options.maxDiffBytes, DEFAULT_MAX_DIFF_BYTES)
    this.maxFileBytes = positiveInt(options.maxFileBytes, DEFAULT_MAX_FILE_BYTES)
    this.timeoutMs = positiveInt(options.timeoutMs, DEFAULT_TIMEOUT_MS)
  }

  /**
   * `dir` must come from a native folder dialog or a session's recorded cwd, never from renderer input.
   * The returned token is the only handle later calls accept.
   */
  async openRepo(dir: string, sessionCwd?: string | null): Promise<RepoInfo> {
    if (typeof dir !== 'string' || dir === '' || dir.includes('\0')) {
      throw new GitError('not-a-repo', 'No folder was given')
    }
    const start = resolve(dir)
    if (!(await isDirectory(start))) throw new GitError('not-a-repo', `Folder not found: ${start}`)

    const top = await this.runUnguarded('rev-parse', ['--show-toplevel'], { cwd: start, okExit: [128] })
    if (top.code !== 0) throw new GitError('not-a-repo', firstLine(top.stderr) || 'Not a Git repository')
    const root = resolve(stripFinalNewline(top.stdout.toString('utf8')))

    const repo: RepoRecord = { root, filters: await this.scanFilters(root) }
    const scope: RepoScope = { cwd: root, guard: repo.filters }

    const [head, branch, originHead, refList, status] = await Promise.all([
      this.run('rev-parse', ['--verify', '--quiet', 'HEAD^{commit}'], { ...scope, okExit: [1] }),
      this.run('symbolic-ref', ['--quiet', 'HEAD'], { ...scope, okExit: [1] }),
      this.run('symbolic-ref', ['--quiet', 'refs/remotes/origin/HEAD'], { ...scope, okExit: [1] }),
      this.run(
        'for-each-ref',
        ['--sort=refname', '--sort=-creatordate', `--format=${REF_FORMAT}`, 'refs/heads', 'refs/remotes', 'refs/tags'],
        { ...scope, maxBuffer: LARGE_OUTPUT_BYTES }
      ),
      // `status` compares the working tree with the index, which is when git runs content filters.
      scope.guard.ok
        ? this.run('status', STATUS_FLAGS, { ...scope, maxBuffer: SMALL_OUTPUT_BYTES, allowTruncate: true })
        : Promise.resolve(null)
    ])

    const headSha = head.stdout.toString('utf8').trim()
    if (head.code !== 0 || !SHA_PATTERN.test(headSha)) {
      throw new GitError('failed', 'This repository has no commits yet')
    }

    const headRef = branch.code === 0 ? stripPrefix(branch.stdout.toString('utf8').trim(), 'refs/heads/') : 'HEAD'
    const allRefs = parseRefs(refList.stdout.toString('utf8'))
    const defaultBase = chooseDefaultBase(originRemoteName(originHead), allRefs)
    const info: RepoInfo = {
      token: randomUUID(),
      name: basename(root) || root,
      headRef,
      headSha,
      defaultBase,
      refs: limitRefs(allRefs, headRef, defaultBase),
      // Unknown counts as dirty, so the working-tree view explains why it is unavailable instead of looking empty.
      dirty: status === null || status.stdout.length > 0 || status.truncated
    }
    if (typeof sessionCwd === 'string' && sessionCwd !== '') {
      info.sessionPrefix = await sessionPrefixFor(root, sessionCwd)
    }

    remember(this.repos, info.token, repo, MAX_REMEMBERED_REPOS)
    return info
  }

  /**
   * Lists what `head` changed relative to the merge base of `base` and `head`, like a pull request.
   * `head` may be WORKTREE_HEAD to include uncommitted and untracked changes.
   */
  async compare(repoToken: string, base: string, head: string): Promise<ChangeSet> {
    const repo = typeof repoToken === 'string' ? this.repos.get(repoToken) : undefined
    if (repo === undefined) throw new GitError('unknown-token', 'Unknown repository handle')

    const worktree = head === WORKTREE_HEAD
    // Reject both refs before any process is spawned, so a bad head never costs a git call.
    assertValidRef(base, 'base')
    if (!worktree) assertValidRef(head, 'head')

    // Read again so a driver added since the repository was opened is switched off too.
    const scope: RepoScope = { cwd: repo.root, guard: await this.refreshFilters(repo) }
    if (worktree && !scope.guard.ok) throw new GitError('failed', scope.guard.reason)

    const baseSha = await this.resolveCommit(scope, base, 'base')
    const headSha = await this.resolveCommit(scope, worktree ? 'HEAD' : head, 'head')
    const mergeBaseSha = await this.mergeBase(scope, baseSha, headSha)

    const range = worktree ? [mergeBaseSha] : [mergeBaseSha, headSha]
    const listOptions = { ...scope, treeOnly: !worktree, maxBuffer: LARGE_OUTPUT_BYTES }
    const [nameStatus, numstat, untrackedList] = await Promise.all([
      this.run('diff', [...DIFF_FLAGS, '--name-status', '-z', ...range, '--'], listOptions),
      this.run('diff', [...DIFF_FLAGS, '--numstat', '-z', ...range, '--'], listOptions),
      worktree ? this.listUntracked(scope) : Promise.resolve({ paths: [], truncated: false })
    ])

    const tracked = toChangedFiles(
      parseNameStatus(nameStatus.stdout.toString('utf8')),
      parseNumstat(numstat.stdout.toString('utf8'))
    )
    const trackedPaths = new Set(tracked.map((file) => file.path))
    const untracked = await this.describeUntracked(
      repo.root,
      untrackedList.paths.filter((path) => !trackedPaths.has(path))
    )

    const everything = [...tracked, ...untracked].sort(byPath)
    const capped = everything.length > this.maxFiles
    const files = capped ? everything.slice(0, this.maxFiles) : everything
    const compareId = randomUUID()
    const recordedHeadSha = worktree ? null : headSha

    remember(
      this.compares,
      compareId,
      {
        repo,
        mergeBaseSha,
        headSha: recordedHeadSha,
        files: new Map(files.map((file) => [file.path, { ...file }]))
      },
      MAX_REMEMBERED_COMPARES
    )

    return {
      compareId,
      repoName: basename(repo.root) || repo.root,
      base,
      head,
      baseSha,
      mergeBaseSha,
      headSha: recordedHeadSha,
      files,
      truncated: capped || untrackedList.truncated,
      totals: files.reduce(
        (sum, file) => ({
          files: sum.files + 1,
          additions: sum.additions + (file.additions ?? 0),
          deletions: sum.deletions + (file.deletions ?? 0)
        }),
        { files: 0, additions: 0, deletions: 0 }
      ),
      generatedAt: new Date().toISOString()
    }
  }

  /** Diff of one file of a comparison. `path` must be one of that comparison's files. */
  async diff(compareId: string, path: string): Promise<FileDiff> {
    const compare = this.requireCompare(compareId)
    const file = lookupFile(compare, path)
    const result: FileDiff = { path: file.path, binary: false, truncated: false, hunks: [], byteLength: 0 }
    if (file.oldPath !== undefined) result.oldPath = file.oldPath

    if (file.binary) return { ...result, binary: true }
    if (file.untracked) return this.untrackedDiff(compare, file, result)

    const args = [...DIFF_FLAGS, '-U3', compare.mergeBaseSha]
    if (compare.headSha !== null) args.push(compare.headSha)
    args.push('--', ...(file.oldPath !== undefined ? [file.oldPath, file.path] : [file.path]))
    const worktree = compare.headSha === null
    const output = await this.run('diff', args, {
      cwd: compare.repo.root,
      guard: worktree ? await this.refreshFilters(compare.repo) : compare.repo.filters,
      treeOnly: !worktree,
      maxBuffer: Math.max(this.maxDiffBytes * 8, MIN_DIFF_OUTPUT_BYTES),
      allowTruncate: true
    })

    let shown = output.stdout
    let truncated = output.truncated
    if (shown.length > this.maxDiffBytes) {
      shown = shown.subarray(0, this.maxDiffBytes)
      truncated = true
    }
    if (truncated) shown = cutAtLineBoundary(shown)

    const parsed = parseUnifiedDiff(decodeUtf8(shown, truncated))
    const note = parsed.note ?? (parsed.hunks.length === 0 && !parsed.binary ? emptyDiffNote(file) : undefined)
    return {
      ...result,
      binary: parsed.binary,
      truncated,
      hunks: parsed.hunks,
      byteLength: output.stdout.length,
      ...(note === undefined ? {} : { note })
    }
  }

  /** Full text of one side of a file, limited to maxFileBytes. */
  async content(compareId: string, path: string, side: 'base' | 'head'): Promise<FileContent> {
    if (side !== 'base' && side !== 'head') throw new GitError('failed', 'Side must be "base" or "head"')
    const compare = this.requireCompare(compareId)
    const file = lookupFile(compare, path)
    const missing: FileContent = { path: file.path, side, exists: false, binary: false, truncated: false, text: '' }
    const present: FileContent = { ...missing, exists: true }

    const scope: RepoScope = { cwd: compare.repo.root, guard: compare.repo.filters }
    if (side === 'base') {
      if (file.status === 'A') return missing
      return this.blobContent(scope, `${compare.mergeBaseSha}:${file.oldPath ?? file.path}`, present)
    }
    if (file.status === 'D') return missing
    if (compare.headSha !== null) {
      return this.blobContent(scope, `${compare.headSha}:${file.path}`, present)
    }

    const read = await readWorktreeFile(compare.repo.root, file.path, this.maxFileBytes)
    if (read.kind === 'missing') return missing
    if (read.kind !== 'file') return present
    return describeContent(present, read.bytes, read.size > read.bytes.length)
  }

  /**
   * Whether a repository already holds a commit. Reads the object database only: nothing is fetched, so a commit that
   * lives only on a remote is reported as absent.
   */
  async hasCommit(repoToken: string, sha: string): Promise<boolean> {
    const repo = typeof repoToken === 'string' ? this.repos.get(repoToken) : undefined
    if (repo === undefined) throw new GitError('unknown-token', 'Unknown repository handle')
    if (typeof sha !== 'string' || !SHA_PATTERN.test(sha)) return false
    const scope: RepoScope = { cwd: repo.root, guard: await this.refreshFilters(repo) }
    const result = await this.run('rev-parse', ['--verify', '--quiet', `${sha}^{commit}`], { ...scope, okExit: [1, 128] })
    return result.code === 0 && result.stdout.toString('utf8').trim() === sha
  }

  /**
   * Everything the architecture map needs from one repository: the list of files and the text of those worth reading.
   * `source` is WORKTREE_HEAD for the working tree (tracked files plus untracked files that are not ignored) or a ref.
   * Nothing is written and no program can run: committed files come from `cat-file --batch`, which applies no content
   * filter, and working-tree files from `readWorktreeFile`, which refuses links and anything outside the repository.
   */
  async snapshot(repoToken: string, source: string): Promise<AnalyzeInput> {
    const repo = typeof repoToken === 'string' ? this.repos.get(repoToken) : undefined
    if (repo === undefined) throw new GitError('unknown-token', 'Unknown repository handle')
    const worktree = source === WORKTREE_HEAD
    if (!worktree) assertValidRef(source, 'head')

    // Neither listing command compares the working tree with the index, so a filter that could not be switched off
    // does not stop this read the way it stops a diff.
    const scope: RepoScope = { cwd: repo.root, guard: await this.refreshFilters(repo) }
    const sha = await this.resolveCommit(scope, worktree ? 'HEAD' : source, 'head')
    const listed = worktree ? await this.listWorktree(scope) : await this.listTree(scope, sha)

    const notes: string[] = []
    if (listed.truncated) notes.push('The file list was cut short, so the map covers only part of the repository.')
    let ignored = 0
    let entries = listed.entries.filter((entry) => {
      if (!isSafeRepoPath(entry.path)) return false
      if (isIgnoredPath(entry.path)) {
        ignored++
        return false
      }
      return true
    })
    if (ignored > 0) notes.push(`${count(ignored, 'file')} in dependency, build-output or generated folders ${ignored === 1 ? 'was' : 'were'} skipped.`)
    entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    if (entries.length > MAX_SNAPSHOT_PATHS) {
      notes.push(`Only the first ${MAX_SNAPSHOT_PATHS.toLocaleString('en-US')} of ${entries.length.toLocaleString('en-US')} paths were analyzed.`)
      entries = entries.slice(0, MAX_SNAPSHOT_PATHS)
    }

    const plan = planReads(entries.map((entry) => ({ path: entry.path, size: entry.size })))
    const byPath = new Map(entries.map((entry) => [entry.path, entry]))
    const texts = worktree
      ? await this.readWorktreeTexts(repo.root, plan.read)
      : await this.readBlobTexts(scope, plan.read, byPath)

    let overLimit = plan.overLimit
    for (const c of plan.read) if (!texts.has(c.path)) overLimit++
    if (plan.tooLarge > 0) notes.push(`${count(plan.tooLarge, 'source file')} over ${LIMITS.maxFileBytes / 1024} KB ${plan.tooLarge === 1 ? 'was' : 'were'} not read.`)
    if (overLimit > 0) notes.push(`Read limits were reached: ${count(overLimit, 'file')} ${overLimit === 1 ? 'was' : 'were'} listed but not read, the deepest folders first.`)

    const files: InputFile[] = []
    for (const entry of entries) {
      const read = texts.get(entry.path)
      if (read?.missing) continue
      files.push({ path: entry.path, size: read?.size ?? entry.size ?? 0, text: read?.text ?? null })
    }
    return { repoName: basename(repo.root) || repo.root, ref: worktree ? WORKTREE_HEAD : source, files, notes }
  }

  private async listWorktree(scope: RepoScope): Promise<SnapshotListing> {
    const result = await this.run('ls-files', ['-z', '--cached', '--others', '--exclude-standard'], {
      ...scope,
      maxBuffer: SNAPSHOT_LIST_BYTES,
      allowTruncate: true
    })
    const records = result.stdout.toString('utf8').split('\0')
    records.pop()
    const seen = new Set<string>()
    const entries: SnapshotEntry[] = []
    for (const path of records) {
      // Entries ending in "/" are nested repositories, which have no files here.
      if (path === '' || path.endsWith('/') || seen.has(path)) continue
      seen.add(path)
      entries.push({ path, size: null, blob: null })
    }
    return { entries, truncated: result.truncated }
  }

  private async listTree(scope: RepoScope, sha: string): Promise<SnapshotListing> {
    const result = await this.run('ls-tree', ['-r', '-l', '-z', sha], {
      ...scope,
      treeOnly: true,
      maxBuffer: SNAPSHOT_LIST_BYTES,
      allowTruncate: true
    })
    const records = result.stdout.toString('utf8').split('\0')
    records.pop()
    const entries: SnapshotEntry[] = []
    for (const record of records) {
      const match = TREE_ENTRY.exec(record)
      // Symbolic links (120000) and submodules (160000) hold no file text.
      if (match === null || match[2] !== 'blob' || match[1] === '120000') continue
      entries.push({ path: match[5], size: Number(match[4]), blob: match[3] })
    }
    return { entries, truncated: result.truncated }
  }

  private async readWorktreeTexts(root: string, wanted: readonly ReadCandidate[]): Promise<Map<string, SnapshotRead>> {
    const out = new Map<string, SnapshotRead>()
    let bytes = 0
    for (let start = 0; start < wanted.length && bytes < LIMITS.maxReadBytes; start += SNAPSHOT_BATCH) {
      const batch = wanted.slice(start, start + SNAPSHOT_BATCH)
      const reads = await mapWithLimit(batch, UNTRACKED_READ_CONCURRENCY, (c) => readWorktreeFile(root, c.path, c.limit))
      batch.forEach((c, i) => {
        const read = reads[i]
        if (read.kind === 'missing') out.set(c.path, { text: null, size: 0, missing: true })
        else if (read.kind !== 'file') out.set(c.path, { text: null, size: 0 })
        else {
          bytes += read.bytes.length
          const usable = read.size <= c.limit && !looksBinary(read.bytes)
          out.set(c.path, { text: usable ? decodeUtf8(read.bytes, false) : null, size: read.size })
        }
      })
    }
    return out
  }

  private async readBlobTexts(
    scope: RepoScope,
    wanted: readonly ReadCandidate[],
    entries: ReadonlyMap<string, SnapshotEntry>
  ): Promise<Map<string, SnapshotRead>> {
    const ids = [...new Set(wanted.map((c) => entries.get(c.path)?.blob).filter((id): id is string => typeof id === 'string'))]
    const blobs = await this.readBlobs(scope, ids)
    const out = new Map<string, SnapshotRead>()
    for (const c of wanted) {
      const entry = entries.get(c.path)
      const bytes = entry?.blob ? blobs.get(entry.blob) : undefined
      if (bytes === undefined) continue
      out.set(c.path, { text: bytes === null || looksBinary(bytes) ? null : decodeUtf8(bytes, false), size: entry?.size ?? 0 })
    }
    return out
  }

  /**
   * Reads many blobs with one `cat-file --batch` process. Requests and replies are in the same order, and a reply that
   * does not match its request ends the parse, so a desynchronised stream cannot attach content to the wrong file.
   */
  private readBlobs(scope: RepoScope, ids: readonly string[]): Promise<Map<string, Buffer | null>> {
    const out = new Map<string, Buffer | null>()
    if (ids.length === 0) return Promise.resolve(out)
    const args = [...SAFE_GIT_ARGS, ...(scope.guard.ok ? scope.guard.args : []), 'cat-file', '--batch']
    return new Promise((resolvePromise, reject) => {
      const child = spawn(this.gitBinary, args, { cwd: scope.cwd, env: gitEnvironment(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
      const chunks: Buffer[] = []
      let received = 0
      let stderr = ''
      let settled = false
      const finish = (error: Error | null): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (error) reject(error)
        else resolvePromise(out)
      }
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        finish(new GitError('timeout', `git cat-file timed out after ${SNAPSHOT_TIMEOUT_MS} ms`))
      }, SNAPSHOT_TIMEOUT_MS)

      child.stdout.on('data', (chunk: Buffer) => {
        received += chunk.length
        if (received > LIMITS.maxReadBytes + SNAPSHOT_LIST_BYTES) {
          child.kill('SIGKILL')
          finish(new GitError('failed', 'git cat-file produced too much output'))
          return
        }
        chunks.push(chunk)
      })
      child.stderr.on('data', (chunk: Buffer) => {
        if (stderr.length < 2000) stderr += chunk.toString('utf8')
      })
      child.stdin.on('error', () => undefined)
      child.on('error', (error: NodeJS.ErrnoException) => {
        finish(error.code === 'ENOENT' ? new GitError('git-missing', `Git executable not found (${this.gitBinary})`) : new GitError('failed', `git cat-file could not run: ${firstLine(error.message)}`))
      })
      child.on('close', (code) => {
        if (settled) return
        if (code !== 0) return finish(new GitError('failed', firstLine(stderr) || `git cat-file exited with code ${code}`))
        const buffer = Buffer.concat(chunks)
        let offset = 0
        for (const id of ids) {
          const end = buffer.indexOf(0x0a, offset)
          if (end === -1) break
          const header = buffer.toString('latin1', offset, end).split(' ')
          offset = end + 1
          if (header[0] !== id) break
          if (header[1] === 'missing') {
            out.set(id, null)
            continue
          }
          const size = Number(header[2])
          if (header[1] !== 'blob' || !Number.isSafeInteger(size) || offset + size > buffer.length) break
          out.set(id, buffer.subarray(offset, offset + size))
          offset += size + 1
        }
        finish(null)
      })
      child.stdin.end(ids.join('\n') + '\n')
    })
  }

  /**
   * Runs a command that may read the working tree. Every content filter the configuration defines is switched off
   * first; when that is not possible, the commands that could reach a filter are refused instead. `treeOnly`
   * marks a diff between two commits, which reads objects only.
   */
  private async run(command: GitSubcommand, args: readonly string[], options: GuardedRunOptions): Promise<RunResult> {
    const { guard, treeOnly, ...runOptions } = options
    const readsWorkingTree = command === 'status' || (command === 'diff' && treeOnly !== true)
    if (!guard.ok && readsWorkingTree) throw new GitError('failed', guard.reason)
    return this.exec(command, guard.ok ? guard.args : [], args, runOptions)
  }

  /** For the calls that must run before a repository's filters are known. Neither of them can reach a filter. */
  private runUnguarded(
    command: 'rev-parse' | 'config',
    args: readonly string[],
    options: RunOptions
  ): Promise<RunResult> {
    return this.exec(command, [], args, options)
  }

  private async exec(
    command: GitSubcommand,
    overrides: readonly string[],
    args: readonly string[],
    options: RunOptions
  ): Promise<RunResult> {
    try {
      const { stdout, stderr } = await execFileAsync(
        this.gitBinary,
        [...SAFE_GIT_ARGS, ...overrides, command, ...args],
        {
          cwd: options.cwd,
          env: gitEnvironment(),
          timeout: this.timeoutMs,
          maxBuffer: options.maxBuffer ?? SMALL_OUTPUT_BYTES,
          windowsHide: true,
          encoding: 'buffer'
        }
      )
      return { code: 0, stdout, stderr: stderr.toString('utf8'), truncated: false }
    } catch (error) {
      return this.interpretFailure(error instanceof Error ? error : new Error(String(error)), command, options)
    }
  }

  private async refreshFilters(repo: RepoRecord): Promise<FilterGuard> {
    repo.filters = await this.scanFilters(repo.root)
    return repo.filters
  }

  /** Reads every `filter.<name>.*` setting, from the repository and from the user and system configuration. */
  private async scanFilters(root: string): Promise<FilterGuard> {
    const result = await this.runUnguarded('config', ['--null', '--get-regexp', FILTER_CONFIG_REGEXP], {
      cwd: root,
      okExit: [1],
      maxBuffer: FILTER_SCAN_BYTES,
      allowTruncate: true
    })
    return guardFromConfig(result)
  }

  private async interpretFailure(failure: ExecFailure, command: GitSubcommand, options: RunOptions): Promise<RunResult> {
    const stdout = toBuffer(failure.stdout)
    const stderr = toBuffer(failure.stderr).toString('utf8')

    if (failure.code === 'ENOENT') {
      // Node reports a missing executable and a missing working directory identically.
      if (await isDirectory(options.cwd)) {
        throw new GitError('git-missing', `Git executable not found (${this.gitBinary})`)
      }
      throw new GitError('not-a-repo', `Folder not found: ${options.cwd}`)
    }
    if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      if (options.allowTruncate) return { code: 0, stdout, stderr: '', truncated: true }
      throw new GitError('failed', `git ${command} produced too much output`)
    }
    if (failure.killed) throw new GitError('timeout', `git ${command} timed out after ${this.timeoutMs} ms`)
    if (typeof failure.code === 'number') {
      if (options.okExit?.includes(failure.code)) {
        return { code: failure.code, stdout, stderr, truncated: false }
      }
      const detail = firstLine(stderr)
      throw new GitError(
        'failed',
        detail ? `git ${command} failed: ${detail}` : `git ${command} exited with code ${failure.code}`
      )
    }
    throw new GitError('failed', `git ${command} could not run: ${firstLine(failure.message)}`)
  }

  private async resolveCommit(scope: RepoScope, ref: unknown, label: 'base' | 'head'): Promise<string> {
    assertValidRef(ref, label)
    const result = await this.run('rev-parse', ['--verify', '--quiet', `${ref}^{commit}`], {
      ...scope,
      okExit: [1, 128]
    })
    const sha = result.stdout.toString('utf8').trim()
    if (result.code !== 0 || !SHA_PATTERN.test(sha)) {
      throw new GitError('bad-ref', firstLine(result.stderr) || `Unknown ${label} reference: ${ref}`)
    }
    return sha
  }

  private async mergeBase(scope: RepoScope, baseSha: string, headSha: string): Promise<string> {
    const result = await this.run('merge-base', [baseSha, headSha], { ...scope, okExit: [1] })
    const sha = result.stdout.toString('utf8').trim()
    if (result.code !== 0 || !SHA_PATTERN.test(sha)) {
      throw new GitError('no-merge-base', 'These references share no common history')
    }
    return sha
  }

  private async listUntracked(scope: RepoScope): Promise<{ paths: string[]; truncated: boolean }> {
    const result = await this.run('ls-files', ['--others', '--exclude-standard', '-z'], {
      ...scope,
      maxBuffer: UNTRACKED_LIST_BYTES,
      allowTruncate: true
    })
    const entries = result.stdout.toString('utf8').split('\0')
    // The last piece is empty after the final NUL, or a partial record when the output was cut short.
    entries.pop()
    // Entries ending in "/" are nested repositories, which have no file content to show.
    const paths = entries.filter((entry) => entry !== '' && !entry.endsWith('/'))
    return {
      paths: paths.slice(0, MAX_UNTRACKED_FILES),
      truncated: result.truncated || paths.length > MAX_UNTRACKED_FILES
    }
  }

  private describeUntracked(root: string, paths: readonly string[]): Promise<ChangedFile[]> {
    return mapWithLimit(paths, UNTRACKED_READ_CONCURRENCY, async (path) => {
      const entry: ChangedFile = {
        path,
        status: 'A',
        additions: null,
        deletions: null,
        binary: false,
        untracked: true
      }
      const read = await readWorktreeFile(root, path, this.maxFileBytes)
      if (read.kind !== 'file') return entry
      if (looksBinary(read.bytes)) return { ...entry, binary: true }
      if (read.size > this.maxFileBytes) return entry
      return { ...entry, additions: countLines(decodeUtf8(read.bytes, false)), deletions: 0 }
    })
  }

  private async untrackedDiff(compare: CompareRecord, file: ChangedFile, result: FileDiff): Promise<FileDiff> {
    const read = await readWorktreeFile(compare.repo.root, file.path, this.maxFileBytes)
    if (read.kind === 'missing') return { ...result, note: 'File no longer exists' }
    if (read.kind === 'symlink') return { ...result, note: 'Symbolic link' }
    if (read.kind === 'other') return { ...result, note: 'Not a regular file' }
    if (looksBinary(read.bytes)) return { ...result, binary: true, byteLength: read.size }
    if (read.size > this.maxFileBytes) return { ...result, byteLength: read.size, note: 'File too large to diff' }
    return { ...synthesizeAddedDiff(file.path, decodeUtf8(read.bytes, false)), byteLength: read.size }
  }

  private async blobContent(scope: RepoScope, objectSpec: string, present: FileContent): Promise<FileContent> {
    const output = await this.run('cat-file', ['blob', objectSpec], {
      ...scope,
      maxBuffer: this.maxFileBytes + 1,
      allowTruncate: true
    })
    const truncated = output.stdout.length > this.maxFileBytes
    return describeContent(present, truncated ? output.stdout.subarray(0, this.maxFileBytes) : output.stdout, truncated)
  }

  private requireCompare(compareId: unknown): CompareRecord {
    const record = typeof compareId === 'string' ? this.compares.get(compareId) : undefined
    if (record === undefined) throw new GitError('unknown-token', 'Unknown or expired comparison')
    return record
  }
}

function positiveInt(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback
}

const count = (n: number, one: string): string => `${n.toLocaleString('en-US')} ${n === 1 ? one : `${one}s`}`

/** A listed path is used to open files, so only plain relative paths without `..` segments are accepted. */
function isSafeRepoPath(path: string): boolean {
  if (path === '' || path.length > MAX_PATH_CHARS || path.includes('\0') || path.startsWith('/') || /^[A-Za-z]:/.test(path)) return false
  return !path.split('/').some((segment) => segment === '' || segment === '..')
}

function gitEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !BLOCKED_ENV.test(key)) env[key] = value
  }
  env.GIT_TERMINAL_PROMPT = '0'
  // A partial clone must never fetch a missing object over the network (and so never run a credential helper or ssh command).
  env.GIT_NO_LAZY_FETCH = '1'
  env.GIT_OPTIONAL_LOCKS = '0'
  env.GIT_PAGER = 'cat'
  env.LC_ALL = 'C'
  return env
}

function isValidRef(ref: unknown): ref is string {
  return typeof ref === 'string' && REF_PATTERN.test(ref) && !ref.startsWith('-') && !ref.includes('..')
}

function assertValidRef(ref: unknown, label: 'base' | 'head'): asserts ref is string {
  if (!isValidRef(ref)) throw new GitError('bad-ref', `Invalid ${label} reference`)
}

/**
 * Turns the output of `git config --null --get-regexp` into overrides that blank every filter driver found.
 * Records look like `filter.<name>.<variable>\n<value>\0`; the name may itself contain dots, so the variable is
 * the last segment. Anything that cannot be overridden reliably makes the guard refuse rather than guess.
 */
function guardFromConfig(scan: RunResult): FilterGuard {
  if (scan.truncated) return refuseWorkingTree('its Git filter settings are too large to inspect')

  const names = new Set<string>()
  for (const record of scan.stdout.toString('utf8').split('\0')) {
    if (record === '') continue
    const key = record.split('\n', 1)[0]
    const name = FILTER_KEY_PATTERN.exec(key)?.[1]
    if (name === undefined || !FILTER_NAME_PATTERN.test(name)) {
      const shown = quoteForMessage(name ?? key)
      return refuseWorkingTree(`it defines a Git filter named ${shown} that Trace cannot switch off safely`)
    }
    names.add(name)
  }
  if (names.size > MAX_FILTER_DRIVERS) {
    const limit = `Trace can switch off at most ${MAX_FILTER_DRIVERS}`
    return refuseWorkingTree(`it defines ${names.size} Git filters and ${limit}`)
  }

  const args = [...names].sort().flatMap((name) => [
    '-c', `filter.${name}.clean=`,
    '-c', `filter.${name}.smudge=`,
    '-c', `filter.${name}.process=`,
    // A required filter that is not applied makes git give up instead of carrying on.
    '-c', `filter.${name}.required=false`
  ])
  return { ok: true, args }
}

function refuseWorkingTree(why: string): FilterGuard {
  const advice = 'Compare committed branches or tags instead.'
  return { ok: false, reason: `Uncommitted changes are unavailable because ${why}. ${advice}` }
}

function quoteForMessage(text: string): string {
  return JSON.stringify(text.length > 40 ? `${text.slice(0, 40)}...` : text)
}

/** Renderer-supplied paths are only ever compared with the comparison's own file list, never used directly. */
function lookupFile(compare: CompareRecord, path: unknown): ChangedFile {
  if (typeof path === 'string' && isPlausibleRelativePath(path)) {
    const file = compare.files.get(path) ?? compare.files.get(path.replace(/\\/g, '/'))
    if (file !== undefined) return file
  }
  throw new GitError('unknown-file', 'That file is not part of this comparison')
}

function isPlausibleRelativePath(path: string): boolean {
  if (path === '' || path.length > MAX_PATH_CHARS || path.includes('\0')) return false
  const normalized = path.replace(/\\/g, '/')
  return !normalized.startsWith('/') && !normalized.split('/').includes('..')
}

function emptyDiffNote(file: ChangedFile): string {
  return file.status === 'U' ? 'Unmerged path' : 'No changes to show'
}

function byPath(a: ChangedFile, b: ChangedFile): number {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0
}

/** Remembers `value`, forgetting the oldest entries beyond `limit`. */
function remember<V>(map: Map<string, V>, key: string, value: V, limit: number): void {
  map.set(key, value)
  for (const oldest of map.keys()) {
    if (map.size <= limit) break
    map.delete(oldest)
  }
}

async function mapWithLimit<T, R>(items: readonly T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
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

function toBuffer(value: Buffer | string | undefined): Buffer {
  if (value === undefined) return Buffer.alloc(0)
  return typeof value === 'string' ? Buffer.from(value) : value
}

function firstLine(text: string): string {
  const line = text.split(/\r?\n/).find((candidate) => candidate.trim() !== '') ?? ''
  return line.replace(/\p{Cc}/gu, ' ').trim().slice(0, 300)
}

function stripFinalNewline(text: string): string {
  return text.replace(/\r?\n$/, '')
}

function stripPrefix(text: string, prefix: string): string {
  return text.startsWith(prefix) ? text.slice(prefix.length) : text
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

function looksBinary(bytes: Uint8Array): boolean {
  return bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)
}

/** UTF-8 decode that keeps a BOM and, for cut-off input, leaves out an incomplete trailing character. */
function decodeUtf8(bytes: Uint8Array, partial: boolean): string {
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes, { stream: partial })
}

function cutAtLineBoundary(bytes: Buffer): Buffer {
  const end = bytes.lastIndexOf(0x0a)
  return end === -1 ? bytes : bytes.subarray(0, end + 1)
}

function describeContent(present: FileContent, bytes: Uint8Array, truncated: boolean): FileContent {
  if (looksBinary(bytes)) return { ...present, binary: true }
  return { ...present, truncated, text: decodeUtf8(bytes, truncated) }
}

function toStatus(letter: string): ChangeStatus {
  switch (letter) {
    case 'A':
    case 'M':
    case 'D':
    case 'R':
    case 'C':
    case 'T':
      return letter
    default:
      return 'U'
  }
}

/** Parses `git diff --name-status -z`: `STATUS\0path\0`, or `Rnnn\0old\0new\0` for renames and copies. */
function parseNameStatus(text: string): NameStatusEntry[] {
  const parts = text.split('\0')
  parts.pop()
  const entries: NameStatusEntry[] = []
  for (let i = 0; i < parts.length; ) {
    const status = toStatus(parts[i++].charAt(0))
    if (status === 'R' || status === 'C') {
      const oldPath = parts[i++]
      const path = parts[i++]
      if (oldPath === undefined || path === undefined) break
      entries.push({ status, path, oldPath })
    } else {
      const path = parts[i++]
      if (path === undefined) break
      entries.push({ status, path })
    }
  }
  return entries
}

/** Parses `git diff --numstat -z`, keyed by the new path. Binary files report `-` for both counts. */
function parseNumstat(text: string): Map<string, LineCounts> {
  const counts = new Map<string, LineCounts>()
  const parts = text.split('\0')
  parts.pop()
  for (let i = 0; i < parts.length; ) {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(parts[i++])
    if (!match) continue
    let path = match[3]
    if (path === '') {
      // Renames: `add\tdel\t\0old\0new\0`.
      i++
      path = parts[i++] ?? ''
    }
    counts.set(path, {
      additions: match[1] === '-' ? null : Number(match[1]),
      deletions: match[2] === '-' ? null : Number(match[2])
    })
  }
  return counts
}

function toChangedFiles(entries: readonly NameStatusEntry[], counts: ReadonlyMap<string, LineCounts>): ChangedFile[] {
  return entries.map((entry) => {
    const lineCounts = counts.get(entry.path)
    const file: ChangedFile = {
      path: entry.path,
      status: entry.status,
      additions: lineCounts ? lineCounts.additions : null,
      deletions: lineCounts ? lineCounts.deletions : null,
      binary: lineCounts ? lineCounts.additions === null : false
    }
    if (entry.oldPath !== undefined) file.oldPath = entry.oldPath
    return file
  })
}

/** Parses `for-each-ref` output; annotated tags are reported with the commit they point at. */
function parseRefs(text: string): RefInfo[] {
  const refs: RefInfo[] = []
  for (const line of text.split('\n')) {
    if (line === '') continue
    const [refname, objectName, objectType, peeledName, peeledType] = line.split('\0')

    let kind: RefInfo['kind']
    let name: string
    if (refname.startsWith('refs/heads/')) {
      kind = 'branch'
      name = refname.slice('refs/heads/'.length)
    } else if (refname.startsWith('refs/remotes/')) {
      kind = 'remote'
      name = refname.slice('refs/remotes/'.length)
      if (name.endsWith('/HEAD')) continue
    } else if (refname.startsWith('refs/tags/')) {
      kind = 'tag'
      name = refname.slice('refs/tags/'.length)
    } else {
      continue
    }

    const sha = objectType === 'commit' ? objectName : objectType === 'tag' && peeledType === 'commit' ? peeledName : ''
    if (SHA_PATTERN.test(sha)) refs.push({ name, kind, sha })
  }
  return refs
}

function originRemoteName(originHead: RunResult): string | null {
  if (originHead.code !== 0) return null
  const target = originHead.stdout.toString('utf8').trim()
  return target.startsWith('refs/remotes/') ? target.slice('refs/remotes/'.length) : null
}

function chooseDefaultBase(originHead: string | null, refs: readonly RefInfo[]): string | null {
  const has = (kind: RefInfo['kind'], name: string): boolean => refs.some((ref) => ref.kind === kind && ref.name === name)
  if (originHead !== null && has('remote', originHead)) return originHead
  return ['main', 'master'].find((name) => has('branch', name)) ?? null
}

/** Branches first, then remote branches, then tags; the current branch and the default base survive the cap. */
function limitRefs(refs: readonly RefInfo[], headRef: string, defaultBase: string | null): RefInfo[] {
  const group = (kind: RefInfo['kind'], pinned: ReadonlyArray<string | null>): RefInfo[] => {
    const members = refs.filter((ref) => ref.kind === kind)
    const front: RefInfo[] = []
    for (const name of pinned) {
      const match = members.find((ref) => ref.name === name)
      if (match && !front.includes(match)) front.push(match)
    }
    return [...front, ...members.filter((ref) => !front.includes(ref))]
  }
  return [...group('branch', [headRef, defaultBase]), ...group('remote', [defaultBase]), ...group('tag', [])].slice(
    0,
    MAX_REFS
  )
}

async function realpathOrResolve(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch {
    return resolve(path)
  }
}

/** Path from the repository root to `sessionCwd` with `/` separators, or null when it is outside the repository. */
async function sessionPrefixFor(root: string, sessionCwd: string): Promise<string | null> {
  const [realRoot, realCwd] = await Promise.all([realpathOrResolve(root), realpathOrResolve(sessionCwd)])
  const rel = relative(realRoot, realCwd)
  if (rel === '') return ''
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null
  return rel.split(sep).join('/')
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : undefined
}

/**
 * Reads at most `limit` bytes of a regular file inside the repository. Symbolic links, special files and
 * anything that resolves outside the repository are refused, so a hostile repository cannot make this read
 * arbitrary files.
 */
async function readWorktreeFile(root: string, relPath: string, limit: number): Promise<WorktreeFile> {
  const absolute = join(root, ...relPath.split('/'))
  try {
    const info = await lstat(absolute)
    if (info.isSymbolicLink()) return { kind: 'symlink' }
    if (!info.isFile()) return { kind: 'other' }

    const [realRoot, realFile] = await Promise.all([realpath(root), realpath(absolute)])
    if (!isInside(realRoot, realFile)) return { kind: 'other' }

    // O_NOFOLLOW and O_NONBLOCK close the window between the checks above and the open (symlink or FIFO swaps).
    const handle = await open(absolute, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0))
    try {
      const opened = await handle.stat()
      if (!opened.isFile()) return { kind: 'other' }
      const wanted = Math.min(opened.size, limit)
      const bytes = Buffer.alloc(wanted)
      let filled = 0
      while (filled < wanted) {
        const { bytesRead } = await handle.read(bytes, filled, wanted - filled, filled)
        if (bytesRead === 0) break
        filled += bytesRead
      }
      return { kind: 'file', bytes: bytes.subarray(0, filled), size: opened.size }
    } finally {
      await handle.close()
    }
  } catch (error) {
    const code = errorCode(error)
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'missing' }
    return { kind: code === 'ELOOP' ? 'symlink' : 'other' }
  }
}
