// Pull-request review. Main process only (the canvas server runs it too).
//
// `open` pins one revision of a pull request: its head and base commits, with the changed-file list read between two
// checks of those commits, so a pull request that moves mid-read is retried or refused and never half-bound. Everything
// asked for afterwards (file diffs and contents, review feedback pages and details) is answered for that snapshot only,
// by immutable commit ids. Nothing here writes to GitHub: GitHubTransport lists everything that can be sent.
import { createHash, randomUUID } from 'node:crypto'
import type { AnalyzeInput } from '../core/arch/types'
import { makeFileDiff } from '../core/diff'
import type { ChangedFile, ChangeSet, ChangeStatus, FileContent, FileDiff, RepoInfo } from '../core/gitTypes'
import { redactHome } from '../core/paths'
import {
  PR_LIMITS,
  PrError,
  parsePrReference,
  prKey,
  prWebUrl,
  shortSha,
  type PrActor,
  type PrDetail,
  type PrDetailKind,
  type PrFeedbackPage,
  type PrOpened,
  type PrRef,
  type PrRevisionCheck,
  type PrSnapshot,
  type PrState,
  type PrStream
} from '../core/pr'
import {
  classifyActor,
  cleanText,
  isNodeId,
  nodePullRequestId,
  parseNoteDetail,
  parseNotesPage,
  parseThreadDetail,
  parseThreadsPage,
  pullRequestIdOf,
  safeUrl,
  type AnchorContext
} from '../core/prFeedback'
import { buildMentionContext, type MentionContext } from '../core/prMentions'
import { GitError, type GitService } from './git'
import { abortError, isAbortError, isAllowedHost, type GhFileEntry, type GitHubTransport } from './github'

export interface PrServiceOptions {
  transport: GitHubTransport
  git: GitService
  /** Where TRACE_GITHUB_HOSTS is read from. Defaults to the process environment. */
  env?: NodeJS.ProcessEnv
  now?: () => Date
}

const SHA = /^[0-9a-f]{40,64}$/
const CURSOR = /^[A-Za-z0-9+/=_-]{1,300}$/
const BINARY_SNIFF_BYTES = 8000

const STATUS: Readonly<Record<string, ChangeStatus>> = {
  added: 'A',
  removed: 'D',
  modified: 'M',
  renamed: 'R',
  copied: 'C',
  changed: 'T',
  unchanged: 'M'
}

type Rec = Record<string, unknown>
const isRec = (value: unknown): value is Rec => typeof value === 'object' && value !== null && !Array.isArray(value)
const get = (value: unknown, ...keys: string[]): unknown => keys.reduce<unknown>((at, key) => (isRec(at) ? at[key] : undefined), value)
const asCount = (value: unknown): number => (typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0)
const asSha = (value: unknown): string | null => {
  const text = typeof value === 'string' ? value.toLowerCase() : ''
  return SHA.test(text) ? text : null
}

// --- What GitHub says about the pull request ---------------------------------------------------------------------

interface PrMeta {
  /** The reference as GitHub spells it (owner and repository case, host as asked). */
  ref: PrRef
  nodeId: string
  url: string
  title: string
  state: PrState
  draft: boolean
  author: PrActor | null
  baseRef: string
  headRef: string
  headRepository: string | null
  baseSha: string
  headSha: string
  description: { text: string; truncated: boolean }
  counts: { files: number; additions: number; deletions: number }
  feedback: { threads: number; discussion: number; reviews: number }
}

const NOT_FOUND = 'GitHub could not find that pull request, or this account cannot see it.'
const UNREADABLE = 'GitHub sent a pull request TRACE could not read.'

const stateOf = (state: unknown, merged: unknown): PrState => (merged === true || state === 'MERGED' ? 'merged' : state === 'CLOSED' ? 'closed' : 'open')

function parseMeta(data: unknown, requested: PrRef): PrMeta {
  const pr = get(data, 'repository', 'pullRequest')
  if (!isRec(pr)) throw new PrError('not-found', NOT_FOUND)
  const nodeId = pr.id
  const headSha = asSha(pr.headRefOid)
  const baseSha = asSha(pr.baseRefOid)
  const url = safeUrl(pr.url)
  if (!isNodeId(nodeId) || !headSha || !baseSha || !url) throw new PrError('bad-response', UNREADABLE)
  const canonical = parsePrReference(url, requested.host)
  if (!canonical || canonical.host !== requested.host || canonical.number !== requested.number) throw new PrError('bad-response', UNREADABLE)
  const headRepository = get(pr, 'headRepository', 'nameWithOwner')
  return {
    ref: canonical,
    nodeId,
    url,
    title: cleanText(pr.title, 300).text,
    state: stateOf(pr.state, pr.merged),
    draft: pr.isDraft === true,
    author: classifyActor(pr.author),
    baseRef: cleanText(pr.baseRefName, 200).text,
    headRef: cleanText(pr.headRefName, 200).text,
    headRepository: typeof headRepository === 'string' && headRepository.length > 0 ? headRepository.slice(0, 200) : null,
    baseSha,
    headSha,
    description: cleanText(pr.body, PR_LIMITS.descriptionChars),
    counts: { files: asCount(pr.changedFiles), additions: asCount(pr.additions), deletions: asCount(pr.deletions) },
    feedback: {
      threads: asCount(get(pr, 'reviewThreads', 'totalCount')),
      discussion: asCount(get(pr, 'comments', 'totalCount')),
      reviews: asCount(get(pr, 'reviews', 'totalCount'))
    }
  }
}

interface PrHead {
  state: PrState
  headSha: string
  baseSha: string
}

function parseHead(data: unknown): PrHead {
  const pr = get(data, 'repository', 'pullRequest')
  if (!isRec(pr)) throw new PrError('not-found', NOT_FOUND)
  const headSha = asSha(pr.headRefOid)
  const baseSha = asSha(pr.baseRefOid)
  if (!headSha || !baseSha) throw new PrError('bad-response', UNREADABLE)
  return { state: stateOf(pr.state, false), headSha, baseSha }
}

const variables = (ref: PrRef): { owner: string; name: string; number: number } => ({ owner: ref.owner, name: ref.repo, number: ref.number })

function toChangedFile(entry: GhFileEntry): ChangedFile {
  const status = STATUS[entry.status] ?? 'U'
  // No patch and zero counts is GitHub saying nothing (binary, empty, or past its diff limits), not "nothing changed".
  const unreported = !entry.patched && entry.additions === 0 && entry.deletions === 0
  const file: ChangedFile = { path: entry.path, status, additions: unreported ? null : entry.additions, deletions: unreported ? null : entry.deletions, binary: false }
  if (entry.previousPath !== null && (status === 'R' || status === 'C')) file.oldPath = entry.previousPath
  return file
}

// --- File versions -------------------------------------------------------------------------------------------------

type SideRead =
  | { kind: 'missing' }
  /** A folder, a link or a submodule: no text to compare. */
  | { kind: 'other' }
  | { kind: 'binary' }
  | { kind: 'large'; size: number }
  | { kind: 'text'; text: string }

const looksBinary = (bytes: Uint8Array): boolean => bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)

function withSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(abortError())
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abortError())
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

const anySignal = (own: AbortSignal, other?: AbortSignal): AbortSignal => (other ? AbortSignal.any([own, other]) : own)

// --- Snapshots -----------------------------------------------------------------------------------------------------

interface CloneLink {
  /** A comparison of the clone, verified to start at GitHub's merge base. */
  compareId: string
  files: Map<string, ChangedFile>
}

interface PrRecord {
  id: string
  ref: PrRef
  nodeId: string
  snapshot: PrSnapshot
  repo: RepoInfo
  changes: ChangeSet
  files: Map<string, ChangedFile>
  anchor: AnchorContext
  /** What file links in pull-request-level comments are matched against; built from the file list when first needed. */
  mentions: MentionContext | null
  /** What the renderer was sent. Later detail requests must name one of these. */
  listed: Record<PrStream, Set<string>>
  cloneToken: string | null
  clone: CloneLink | null
  sides: Map<string, Promise<SideRead>>
  controller: AbortController
}

interface Revision {
  meta: PrMeta
  entries: GhFileEntry[]
  capped: boolean
  mergeBaseSha: string | null
}

interface CloneState {
  architecture: PrSnapshot['architecture']
  content: PrSnapshot['content']
  link: CloneLink | null
}

export class PrService {
  private readonly records = new Map<string, PrRecord>()
  private readonly compares = new Map<string, string>()
  private readonly repos = new Map<string, string>()
  private readonly transport: GitHubTransport
  private readonly git: GitService
  private readonly env: NodeJS.ProcessEnv
  private readonly now: () => Date

  constructor(options: PrServiceOptions) {
    this.transport = options.transport
    this.git = options.git
    this.env = options.env ?? process.env
    this.now = options.now ?? ((): Date => new Date())
  }

  /**
   * Pins the pull request's current head and base. `localRepoToken` (a repository the Git service opened) is optional:
   * a clone that holds the pinned commits enables the architecture map and local diffs.
   */
  async open(reference: string, localRepoToken: string | null = null, signal?: AbortSignal): Promise<PrOpened> {
    const requested = typeof reference === 'string' ? parsePrReference(reference) : null
    if (!requested) throw new PrError('bad-reference', 'Enter a GitHub pull request URL such as https://github.com/owner/repo/pull/123, or owner/repo#123.')
    if (!isAllowedHost(requested.host, this.env)) {
      throw new PrError('host-not-allowed', `${requested.host} is not a GitHub host TRACE reads. List a GitHub Enterprise Server host in TRACE_GITHUB_HOSTS to allow it.`)
    }
    const revision = await this.readRevision(requested, signal)
    const { meta, entries, capped, mergeBaseSha } = revision
    const clone = await this.inspectClone(typeof localRepoToken === 'string' ? localRepoToken : null, meta, mergeBaseSha, signal)

    const seen = new Set<string>()
    const files: ChangedFile[] = []
    for (const entry of entries) {
      if (seen.has(entry.path)) continue
      seen.add(entry.path)
      files.push(toChangedFile(entry))
    }
    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))

    const ref = meta.ref
    const id = `prs-${randomUUID()}`
    const repoToken = `prr-${randomUUID()}`
    const compareId = `prc-${randomUUID()}`
    const pinnedAt = this.now().toISOString()
    const truncated = capped || files.length < meta.counts.files
    const notes = [
      clone.content.note,
      mergeBaseSha === null ? 'GitHub did not report a merge base, so diffs compare against the base branch commit and may include base-branch changes.' : null
    ].filter((note): note is string => note !== null)

    const snapshot: PrSnapshot = {
      id,
      ref,
      key: prKey(ref),
      url: meta.url,
      title: meta.title,
      state: meta.state,
      draft: meta.draft,
      author: meta.author,
      baseRef: meta.baseRef,
      headRef: meta.headRef,
      headRepository: meta.headRepository,
      baseSha: meta.baseSha,
      mergeBaseSha,
      headSha: meta.headSha,
      pinnedAt,
      description: meta.description,
      counts: meta.counts,
      listed: { files: files.length, truncated },
      content: { source: clone.link ? 'local-clone' : 'github-api', note: notes.length > 0 ? notes.join(' ') : null },
      architecture: clone.architecture,
      feedback: meta.feedback
    }
    const repoName = `${ref.owner}/${ref.repo}`
    const repo: RepoInfo = { token: repoToken, name: repoName, headRef: `PR #${ref.number}`, headSha: meta.headSha, defaultBase: null, refs: [], dirty: false }
    const changes: ChangeSet = {
      compareId,
      repoName,
      base: meta.baseSha,
      head: meta.headSha,
      baseSha: meta.baseSha,
      mergeBaseSha: mergeBaseSha ?? meta.baseSha,
      headSha: meta.headSha,
      files,
      truncated,
      totals: files.reduce((sum, file) => ({ files: sum.files + 1, additions: sum.additions + (file.additions ?? 0), deletions: sum.deletions + (file.deletions ?? 0) }), { files: 0, additions: 0, deletions: 0 }),
      generatedAt: pinnedAt
    }

    this.register({
      id,
      ref,
      nodeId: meta.nodeId,
      snapshot,
      repo,
      changes,
      files: new Map(files.map((file) => [file.path, file])),
      anchor: { headSha: meta.headSha, repoUrl: `https://${ref.host}/${ref.owner}/${ref.repo}` },
      mentions: null,
      listed: { threads: new Set(), discussion: new Set(), reviews: new Set() },
      cloneToken: clone.architecture.available || clone.link ? (typeof localRepoToken === 'string' ? localRepoToken : null) : null,
      clone: clone.link,
      sides: new Map(),
      controller: new AbortController()
    })
    return { snapshot, repo, changes }
  }

  /** Reads the pull request's live head and base without changing the snapshot. */
  async check(snapshotId: unknown, signal?: AbortSignal): Promise<PrRevisionCheck> {
    const record = this.use(typeof snapshotId === 'string' ? snapshotId : undefined)
    const live = parseHead(await this.transport.graphql(record.ref.host, 'head', variables(record.ref), anySignal(record.controller.signal, signal)))
    const pinned = record.snapshot
    return {
      snapshotId: record.id,
      pinnedHeadSha: pinned.headSha,
      pinnedBaseSha: pinned.baseSha,
      liveHeadSha: live.headSha,
      liveBaseSha: live.baseSha,
      state: live.state,
      headMoved: live.headSha !== pinned.headSha,
      baseMoved: live.baseSha !== pinned.baseSha,
      checkedAt: this.now().toISOString()
    }
  }

  /** Pins the pull request's current revision as a new snapshot and releases the old one once the new one exists. */
  async repin(snapshotId: unknown, signal?: AbortSignal): Promise<PrOpened> {
    const old = this.use(typeof snapshotId === 'string' ? snapshotId : undefined)
    const opened = await this.open(prWebUrl(old.ref), old.cloneToken, signal)
    this.close(old.id)
    return opened
  }

  /** One page of review feedback, 30 items at most. `cursor` is the `nextCursor` of the previous page. */
  async feedback(snapshotId: unknown, stream: unknown, cursor: unknown, signal?: AbortSignal): Promise<PrFeedbackPage> {
    const record = this.use(typeof snapshotId === 'string' ? snapshotId : undefined)
    if (stream !== 'threads' && stream !== 'discussion' && stream !== 'reviews') throw new PrError('bad-response', 'Unknown kind of review feedback.')
    if (cursor !== null && cursor !== undefined && (typeof cursor !== 'string' || !CURSOR.test(cursor))) throw new PrError('bad-response', 'Invalid page position.')
    const data = await this.transport.graphql(
      record.ref.host,
      stream,
      { ...variables(record.ref), first: stream === 'threads' ? PR_LIMITS.threadsPage : PR_LIMITS.notesPage, after: typeof cursor === 'string' ? cursor : null },
      anySignal(record.controller.signal, signal)
    )
    const found = pullRequestIdOf(data)
    if (found === null) throw new PrError('not-found', NOT_FOUND)
    if (found !== record.nodeId) throw new PrError('bad-response', 'GitHub answered for a different pull request.')
    const fetchedAt = this.now().toISOString()
    const page = stream === 'threads' ? parseThreadsPage(data, record.anchor, fetchedAt) : parseNotesPage(stream, data, fetchedAt, this.mentionContext(record))
    this.remember(record, stream, page.items.map((item) => item.id))
    return page
  }

  /** The full text of one listed item: a thread with its replies, a discussion comment or a review. */
  async detail(snapshotId: unknown, kind: unknown, id: unknown, signal?: AbortSignal): Promise<PrDetail> {
    const record = this.use(typeof snapshotId === 'string' ? snapshotId : undefined)
    if (kind !== 'thread' && kind !== 'discussion' && kind !== 'review') throw new PrError('unknown-item', 'Unknown kind of review feedback.')
    const stream: PrStream = kind === 'thread' ? 'threads' : kind === 'discussion' ? 'discussion' : 'reviews'
    if (!isNodeId(id) || !record.listed[stream].has(id)) throw new PrError('unknown-item', 'That item is not part of this pull request snapshot.')
    const sig = anySignal(record.controller.signal, signal)
    const fetchedAt = this.now().toISOString()

    const node = get(await this.transport.graphql(record.ref.host, kind === 'thread' ? 'thread' : 'note', kind === 'thread' ? { id, first: PR_LIMITS.threadComments } : { id }, sig), 'node')
    if (nodePullRequestId(node) !== record.nodeId) throw new PrError('unknown-item', 'That item is not part of this pull request snapshot.')
    const typename = get(node, '__typename')
    const expected: Record<PrDetailKind, string> = { thread: 'PullRequestReviewThread', discussion: 'IssueComment', review: 'PullRequestReview' }
    if (typename !== expected[kind]) throw new PrError('unknown-item', 'That item is not part of this pull request snapshot.')
    const detail = kind === 'thread' ? parseThreadDetail(node, record.anchor, fetchedAt) : parseNoteDetail(kind, node, fetchedAt, this.mentionContext(record))
    if (detail === null) throw new PrError('bad-response', 'GitHub sent feedback TRACE could not read.')
    return detail
  }

  close(snapshotId: unknown): void {
    const record = typeof snapshotId === 'string' ? this.records.get(snapshotId) : undefined
    if (record === undefined) return
    this.records.delete(record.id)
    this.compares.delete(record.changes.compareId)
    this.repos.delete(record.repo.token)
    record.controller.abort()
  }

  closeAll(): void {
    for (const id of [...this.records.keys()]) this.close(id)
  }

  /** Whether a snapshot is still held; the registry keeps only a few, newest first. */
  has(snapshotId: unknown): boolean {
    return typeof snapshotId === 'string' && this.records.has(snapshotId)
  }

  ownsCompare(compareId: unknown): boolean {
    return typeof compareId === 'string' && this.compares.has(compareId)
  }

  ownsRepo(repoToken: unknown): boolean {
    return typeof repoToken === 'string' && this.repos.has(repoToken)
  }

  /** Diff of one file of a snapshot, taken between GitHub's merge base and the pinned head. */
  async diff(compareId: unknown, path: unknown, signal?: AbortSignal): Promise<FileDiff> {
    const record = this.recordForCompare(compareId)
    const file = this.fileOf(record, path)
    const local = this.cloneFor(record, file)
    if (local !== null) {
      try {
        return await this.git.diff(local, file.path)
      } catch (error) {
        this.cloneMissed(record, error)
      }
    }
    const [before, after] = await Promise.all([this.read(record, file, 'base', signal), this.read(record, file, 'head', signal)])
    const result: FileDiff = { path: file.path, binary: false, truncated: false, hunks: [], byteLength: 0 }
    if (file.oldPath !== undefined) result.oldPath = file.oldPath
    if (before.kind === 'binary' || after.kind === 'binary') return { ...result, binary: true }
    if (before.kind === 'other' || after.kind === 'other') return { ...result, note: 'A link or submodule: there is no file text to compare.' }
    const large = before.kind === 'large' ? before : after.kind === 'large' ? after : null
    if (large !== null) return { ...result, truncated: true, byteLength: large.size, note: 'File too large to diff here. Open it on GitHub.' }
    const diff = makeFileDiff(file.path, before.kind === 'text' ? before.text : '', after.kind === 'text' ? after.text : '')
    const note = diff.note ?? (diff.hunks.length === 0 ? (file.status === 'R' ? 'Renamed without changes to the file text.' : 'No changes to show') : undefined)
    return { ...result, hunks: diff.hunks, byteLength: diff.byteLength, ...(note === undefined ? {} : { note }) }
  }

  /** Full text of one side of a file: `base` is GitHub's merge base, `head` the pinned head. */
  async content(compareId: unknown, path: unknown, side: unknown, signal?: AbortSignal): Promise<FileContent> {
    if (side !== 'base' && side !== 'head') throw new GitError('failed', 'Side must be "base" or "head"')
    const record = this.recordForCompare(compareId)
    const file = this.fileOf(record, path)
    const local = this.cloneFor(record, file)
    if (local !== null) {
      try {
        return await this.git.content(local, file.path, side)
      } catch (error) {
        this.cloneMissed(record, error)
      }
    }
    const read = await this.read(record, file, side, signal)
    const content: FileContent = { path: file.path, side, exists: read.kind !== 'missing', binary: false, truncated: false, text: '' }
    switch (read.kind) {
      case 'binary':
      case 'other':
        return { ...content, binary: true }
      case 'large':
        return { ...content, truncated: true }
      case 'text':
        return { ...content, text: read.text }
      default:
        return content
    }
  }

  /** What the architecture map reads: the clone's files at the pinned head commit, named after the GitHub repository. */
  async snapshotInput(repoToken: unknown, source: unknown): Promise<AnalyzeInput> {
    const record = this.use(typeof repoToken === 'string' ? this.repos.get(repoToken) : undefined)
    const pinned = record.snapshot
    if (source !== pinned.headSha) throw new GitError('bad-ref', 'A pull request is analyzed at its pinned head commit only.')
    if (record.cloneToken === null || !pinned.architecture.available) {
      throw new PrError('no-local-clone', pinned.architecture.note ?? `Architecture needs a local clone that contains commit ${shortSha(pinned.headSha)}.`)
    }
    try {
      const input = await this.git.snapshot(record.cloneToken, pinned.headSha)
      return { ...input, repoName: `${pinned.ref.owner}/${pinned.ref.repo}`, ref: pinned.headSha }
    } catch (error) {
      if (error instanceof GitError && error.code === 'unknown-token') {
        throw new PrError('no-local-clone', 'The local clone is no longer open. Re-pin the pull request with the clone selected.')
      }
      throw error
    }
  }

  // --- Reading the revision ---------------------------------------------------------------------------------------

  /**
   * GitHub lists a pull request's files from the live pull request, not from commits. The head (and, when it moved, the
   * merge base) is therefore read before and after the list: a pull request that changed in between is read again, once,
   * and refused if it changes again. Data from two revisions is never bound to one snapshot.
   */
  private async readRevision(ref: PrRef, signal?: AbortSignal): Promise<Revision> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const meta = parseMeta(await this.transport.graphql(ref.host, 'meta', variables(ref), signal), ref)
      const listed = await this.transport.pullFiles(ref.host, meta.ref.owner, meta.ref.repo, ref.number, signal)
      const after = parseHead(await this.transport.graphql(ref.host, 'head', variables(meta.ref), signal))
      if (after.headSha !== meta.headSha) continue
      const mergeBaseSha = await this.mergeBaseOf(meta.ref, meta.baseSha, meta.headSha, signal)
      if (after.baseSha !== meta.baseSha) {
        const live = await this.mergeBaseOf(meta.ref, after.baseSha, after.headSha, signal)
        if (mergeBaseSha === null || live !== mergeBaseSha) continue
      }
      return { meta, entries: listed.entries, capped: listed.capped, mergeBaseSha }
    }
    throw new PrError('changed-while-reading', 'This pull request changed while TRACE was reading it. Try again in a moment.')
  }

  private async mergeBaseOf(ref: PrRef, baseSha: string, headSha: string, signal?: AbortSignal): Promise<string | null> {
    try {
      return await this.transport.mergeBase(ref.host, ref.owner, ref.repo, baseSha, headSha, signal)
    } catch (error) {
      if (isAbortError(error)) throw error
      return null
    }
  }

  /** Works out what a selected clone can do. It never fetches: a clone either has the commits or it does not. */
  private async inspectClone(token: string | null, meta: PrMeta, mergeBaseSha: string | null, signal?: AbortSignal): Promise<CloneState> {
    const head = shortSha(meta.headSha)
    if (token === null) {
      return {
        architecture: { available: false, note: `The architecture map needs a local clone that contains commit ${head}. Open the pull request again with a clone selected.` },
        content: { source: 'github-api', note: null },
        link: null
      }
    }
    const unavailable = (architecture: string, content: string | null): CloneState => ({
      architecture: { available: false, note: architecture },
      content: { source: 'github-api', note: content },
      link: null
    })
    try {
      if (!(await this.git.hasCommit(token, meta.headSha))) {
        return unavailable(`The selected clone does not have commit ${head}. Fetch it yourself (for example "git fetch <remote> pull/${meta.ref.number}/head"), then re-pin. TRACE never fetches.`, null)
      }
      const architecture = { available: true, note: null }
      if (signal?.aborted) throw abortError()
      if (!(await this.git.hasCommit(token, meta.baseSha))) {
        return { architecture, content: { source: 'github-api', note: 'The selected clone does not have the base commit, so diffs come from GitHub.' }, link: null }
      }
      if (mergeBaseSha === null) return { architecture, content: { source: 'github-api', note: null }, link: null }
      const compare = await this.git.compare(token, meta.baseSha, meta.headSha)
      if (compare.mergeBaseSha !== mergeBaseSha) {
        return { architecture, content: { source: 'github-api', note: "The selected clone's merge base differs from GitHub's (a shallow clone, perhaps), so diffs come from GitHub." }, link: null }
      }
      return { architecture, content: { source: 'local-clone', note: null }, link: { compareId: compare.compareId, files: new Map(compare.files.map((file) => [file.path, file])) } }
    } catch (error) {
      if (isAbortError(error)) throw error
      if (error instanceof GitError && error.code === 'unknown-token') return unavailable('The selected clone is no longer open. Choose it again.', null)
      return unavailable(`The selected clone could not be read (${error instanceof Error ? redactHome(error.message).slice(0, 120) : 'unknown error'}).`, null)
    }
  }

  // --- Records ----------------------------------------------------------------------------------------------------

  private register(record: PrRecord): void {
    this.records.set(record.id, record)
    this.compares.set(record.changes.compareId, record.id)
    this.repos.set(record.repo.token, record.id)
    while (this.records.size > PR_LIMITS.maxSnapshots) {
      const oldest = this.records.keys().next().value
      if (oldest === undefined) break
      this.close(oldest)
    }
  }

  /** The record for a snapshot id; using it marks it most recently used. */
  private use(id: string | undefined): PrRecord {
    const record = id === undefined ? undefined : this.records.get(id)
    if (record === undefined) throw new PrError('unknown-snapshot', 'This pull request revision is no longer open. Open the pull request again.')
    this.records.delete(record.id)
    this.records.set(record.id, record)
    return record
  }

  private recordForCompare(compareId: unknown): PrRecord {
    return this.use(typeof compareId === 'string' ? this.compares.get(compareId) : undefined)
  }

  private fileOf(record: PrRecord, path: unknown): ChangedFile {
    const file = typeof path === 'string' ? record.files.get(path) : undefined
    if (file === undefined) throw new GitError('unknown-file', 'That file is not part of this comparison')
    return file
  }

  private remember(record: PrRecord, stream: PrStream, ids: readonly string[]): void {
    const known = record.listed[stream]
    for (const id of ids) {
      if (!known.has(id) && known.size >= PR_LIMITS.maxListedIds) throw new PrError('too-large', 'This pull request has more review feedback than TRACE lists at once.')
      known.add(id)
    }
  }

  /**
   * Links in pull-request-level comments are matched against this snapshot's changed files: the base repository, and a
   * fork's head repository, are the only repositories a link may point into. Built once, from the file list alone.
   */
  private mentionContext(record: PrRecord): MentionContext {
    const { ref, snapshot } = record
    record.mentions ??= buildMentionContext({
      host: ref.host,
      repos: [`${ref.owner}/${ref.repo}`, ...(snapshot.headRepository === null ? [] : [snapshot.headRepository])],
      prNumber: ref.number,
      files: [...record.files.values()],
      sha256: (text) => createHash('sha256').update(text, 'utf8').digest('hex')
    })
    return record.mentions
  }

  // --- Contents ---------------------------------------------------------------------------------------------------

  /** The clone's comparison, when it describes this file exactly as GitHub does (same status and previous path). */
  private cloneFor(record: PrRecord, file: ChangedFile): string | null {
    const link = record.clone
    const local = link?.files.get(file.path)
    return link && local && local.status === file.status && local.oldPath === file.oldPath ? link.compareId : null
  }

  private cloneMissed(record: PrRecord, error: unknown): void {
    if (!(error instanceof GitError)) throw error
    if (error.code === 'unknown-token') record.clone = null
  }

  private read(record: PrRecord, file: ChangedFile, side: 'base' | 'head', signal?: AbortSignal): Promise<SideRead> {
    if (side === 'base' ? file.status === 'A' : file.status === 'D') return Promise.resolve({ kind: 'missing' })
    const path = side === 'base' ? (file.oldPath ?? file.path) : file.path
    const sha = side === 'base' ? (record.snapshot.mergeBaseSha ?? record.snapshot.baseSha) : record.snapshot.headSha
    const key = `${sha}\0${path}`
    let pending = record.sides.get(key)
    if (pending === undefined) {
      pending = this.fetchSide(record, path, sha, side)
      record.sides.set(key, pending)
      pending.catch(() => record.sides.delete(key))
      for (const oldest of record.sides.keys()) {
        if (record.sides.size <= PR_LIMITS.sideMemo) break
        record.sides.delete(oldest)
      }
    } else {
      record.sides.delete(key)
      record.sides.set(key, pending)
    }
    return withSignal(pending, signal)
  }

  private async fetchSide(record: PrRecord, path: string, sha: string, side: 'base' | 'head'): Promise<SideRead> {
    const { host, owner, repo } = record.ref
    const read = await this.transport.fileAt(host, owner, repo, path, sha, record.controller.signal)
    switch (read.kind) {
      case 'missing':
        // Only sides GitHub says exist are asked for, so "not there" is a failed read, never an empty file or an added one.
        throw new PrError(
          'not-found',
          `GitHub returned no text for this file at ${side === 'base' ? 'the merge base' : 'the pinned head'} (${shortSha(sha)}), so its change cannot be shown here. Open the pull request on GitHub to read it.`
        )
      case 'other':
        return { kind: 'other' }
      case 'large':
        return { kind: 'large', size: read.size }
      default:
        return looksBinary(read.bytes) ? { kind: 'binary' } : { kind: 'text', text: new TextDecoder('utf-8', { ignoreBOM: true }).decode(read.bytes) }
    }
  }
}
