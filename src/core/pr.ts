// GitHub pull-request review: types and parsing shared by the main process, the canvas server and the renderer.
// Pure: no Node, no DOM. Everything here describes what GitHub recorded or what TRACE derived from it, never a verdict.
import type { ChangeSet, RepoInfo } from './gitTypes'

export interface PrRef {
  /** Lower-case host name, `github.com` unless the reference names another one. */
  host: string
  owner: string
  repo: string
  number: number
}

const HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i
const OWNER = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/
const REPO = /^[A-Za-z0-9._-]{1,100}$/
const NUMBER = /^[1-9][0-9]{0,9}$/
const MAX_NUMBER = 2147483647
const MAX_REFERENCE = 500

function build(host: string, owner: string, repo: string, number: string): PrRef | null {
  if (!HOST.test(host) || !OWNER.test(owner) || !REPO.test(repo) || repo === '.' || repo === '..' || !NUMBER.test(number)) return null
  const n = Number(number)
  return n <= MAX_NUMBER ? { host: host.toLowerCase(), owner, repo, number: n } : null
}

/**
 * Accepts a pull-request URL (`https://github.com/o/r/pull/12`, with or without `/files`, a query or a fragment),
 * `host/o/r/pull/12`, `o/r/pull/12` or `o/r#12`. Anything else, including other schemes and URLs with credentials, is rejected.
 */
export function parsePrReference(input: string, defaultHost = 'github.com'): PrRef | null {
  const text = input.trim()
  if (!text || text.length > MAX_REFERENCE || /\s/.test(text)) return null

  const short = /^([^/#?\s]+)\/([^/#?\s]+)#([0-9]+)$/.exec(text)
  if (short) return build(defaultHost, short[1], short[2], short[3])

  let rest = text
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(rest)
  if (scheme) {
    if (scheme[1].toLowerCase() !== 'https') return null
    rest = rest.slice(scheme[0].length)
  }
  rest = rest.split(/[?#]/, 1)[0].replace(/\/+$/, '')
  const parts = rest.split('/')
  if (parts.some((p) => p === '' || p.includes('@') || p.includes(':'))) return null

  let host = defaultHost
  if (HOST.test(parts[0]) && parts.length >= 5) host = parts.shift() as string
  else if (scheme) return null
  if (parts.length < 4 || parts[2] !== 'pull') return null
  return build(host, parts[0], parts[1], parts[3])
}

export function prKey(ref: PrRef): string {
  return `${ref.host}/${ref.owner}/${ref.repo}#${ref.number}`
}

export function prWebUrl(ref: PrRef): string {
  return `https://${ref.host}/${ref.owner}/${ref.repo}/pull/${ref.number}`
}

/** Short revision label for banners and tooltips. */
export function shortSha(sha: string | null | undefined): string {
  return sha ? sha.slice(0, 7) : '–'
}

// --- Failures --------------------------------------------------------------------------------------------------

export type PrErrorCode =
  | 'bad-reference'
  | 'host-not-allowed'
  | 'gh-missing'
  | 'unauthenticated'
  | 'forbidden'
  | 'not-found'
  | 'rate-limited'
  | 'network'
  | 'bad-response'
  | 'too-large'
  | 'changed-while-reading'
  | 'unknown-snapshot'
  | 'unknown-item'
  | 'no-local-clone'

export class PrError extends Error {
  readonly code: PrErrorCode
  constructor(code: PrErrorCode, message: string) {
    super(message)
    this.name = 'PrError'
    this.code = code
  }
}

// --- Limits ----------------------------------------------------------------------------------------------------

/** Every number that keeps a very large pull request bounded. Lists page; nothing here reads "everything". */
export const PR_LIMITS = {
  /** Changed files listed per snapshot (GitHub stops listing a pull request's files at 3000). */
  maxFiles: 3000,
  filesPerPage: 100,
  /** Review threads and notes fetched per page. */
  threadsPage: 30,
  notesPage: 30,
  /** List rows carry an excerpt of the first comment; the full text is fetched when an item is opened. */
  excerptChars: 600,
  bodyChars: 16000,
  /** Replies shown for one thread. */
  threadComments: 100,
  descriptionChars: 4000,
  /** Largest file read from GitHub for a diff or a preview (the same limit the local Git service uses). */
  contentBytes: 400_000,
  /** Snapshots a service keeps at once. */
  maxSnapshots: 4,
  /** Server-listed feedback ids remembered per snapshot (they authorize later detail requests). */
  maxListedIds: 20000,
  /** File links kept from one pull-request-level comment; the rest are counted, not listed. */
  maxMentions: 25,
  /** File versions kept per snapshot when contents come from GitHub. */
  sideMemo: 16
} as const

// --- Records ---------------------------------------------------------------------------------------------------

/**
 * `copilot` is only ever set from the author record (a `Bot` account whose login is one of GitHub's Copilot accounts),
 * never from what a comment says. Other bots stay `bot`; accounts with no usable record stay `unknown`.
 */
export type PrActorKind = 'copilot' | 'bot' | 'human' | 'unknown'

export interface PrActor {
  /** Exactly as GitHub returned it (a trailing `[bot]` is kept). */
  login: string
  /** GitHub's `__typename` for the account: `User`, `Bot`, `Mannequin`, `Organization`, ... */
  type: string
  kind: PrActorKind
  url: string | null
}

export type PrState = 'open' | 'closed' | 'merged'

export interface PrSnapshot {
  /** Opaque handle; every later request names it. A new snapshot (re-pin) is a new id. */
  id: string
  ref: PrRef
  key: string
  url: string
  title: string
  state: PrState
  draft: boolean
  author: PrActor | null
  /** Branch names are display only: the revision is the SHAs. */
  baseRef: string
  headRef: string
  headRepository: string | null
  baseSha: string
  /** Diffs are taken against this commit (what GitHub shows). Null when GitHub did not report one. */
  mergeBaseSha: string | null
  headSha: string
  pinnedAt: string
  /** Written by `author`; kept as text, not interpreted. */
  description: { text: string; truncated: boolean }
  /** GitHub's own counts for the pull request. */
  counts: { files: number; additions: number; deletions: number }
  /** How much of the inventory TRACE listed. */
  listed: { files: number; truncated: boolean }
  /**
   * Where file contents and diffs come from: a local clone verified to hold both commits and the same merge base
   * (GitHub answers for any file the clone cannot), or GitHub alone. `note` says why a selected clone was not used.
   */
  content: { source: 'local-clone' | 'github-api'; note: string | null }
  /** The architecture map needs the pinned head in a local clone. */
  architecture: { available: boolean; note: string | null }
  /** Totals GitHub reported when the revision was pinned. Items are fetched page by page. */
  feedback: { threads: number; discussion: number; reviews: number }
}

export interface PrOpened {
  snapshot: PrSnapshot
  /** A synthetic repository handle for the existing Changes and Architecture flows. */
  repo: RepoInfo
  changes: ChangeSet
}

export interface PrRevisionCheck {
  snapshotId: string
  pinnedHeadSha: string
  pinnedBaseSha: string
  liveHeadSha: string
  liveBaseSha: string
  state: PrState
  headMoved: boolean
  baseMoved: boolean
  checkedAt: string
}

// --- Review feedback -------------------------------------------------------------------------------------------

export type PrStream = 'threads' | 'discussion' | 'reviews'

/**
 * How a thread's anchor relates to the pinned revision.
 * - `current`: GitHub says it applies to the pinned head and gave a line, so it can be pinned to that line.
 * - `outdated`: GitHub marked it outdated; only the original commit and line are known.
 * - `other-revision`: not marked outdated, but anchored to a commit other than the pinned head.
 * - `file`: about the whole file (or GitHub gave no line); pinned to the file, not a line.
 */
export type PrAnchorState = 'current' | 'outdated' | 'other-revision' | 'file'

export interface PrAnchor {
  state: PrAnchorState
  path: string
  /** `RIGHT` is the pinned head, `LEFT` is the base side of the diff. */
  side: 'LEFT' | 'RIGHT' | null
  /** Line on the pinned revision. Only set when `state` is `current`. */
  line: number | null
  startLine: number | null
  originalLine: number | null
  originalStartLine: number | null
  /** The commit GitHub currently anchors the first comment to. */
  commitSha: string | null
  /** The commit the first comment was written on. */
  originalCommitSha: string | null
  /** Link to the file at the original commit and line, when GitHub's records allow one. */
  originalUrl: string | null
}

export interface PrThread {
  id: string
  resolved: boolean
  resolvedBy: PrActor | null
  outdated: boolean
  collapsed: boolean
  anchor: PrAnchor
  /** Author of the first comment. */
  opener: PrActor | null
  /** Link to the first comment on GitHub. */
  url: string | null
  commentCount: number
  excerpt: string
  excerptTruncated: boolean
  createdAt: string | null
  latestAuthor: PrActor | null
  latestAt: string | null
  /** State of the review the first comment belongs to, as GitHub recorded it (`COMMENTED`, `APPROVED`, ...). */
  reviewState: string | null
  association: string | null
}

export interface PrComment {
  id: string
  url: string | null
  author: PrActor | null
  createdAt: string | null
  updatedAt: string | null
  edited: boolean
  association: string | null
  minimized: boolean
  minimizedReason: string | null
  replyToId: string | null
  reviewState: string | null
  text: string
  truncated: boolean
  commitSha: string | null
  originalCommitSha: string | null
}

/**
 * An explicit GitHub link inside a pull-request-level comment that names one of this pull request's changed files. It is
 * what the comment's author linked, not a review thread: it has no resolution, no current line and no place on the diff.
 * TRACE did not read the commit and does not know whether the link is true; the commit need not belong to this pull request.
 */
export interface PrFileMention {
  /** The link as it opens: absolute https, no credentials. */
  url: string
  /** `blob`: a permalink to a file at a commit. `commit-diff`: a commit's diff, with the file named by the SHA-256 of its path. */
  kind: 'blob' | 'commit-diff'
  /** The full commit id in the link. */
  commitSha: string
  /** The changed file the link names, as this revision lists it. */
  path: string
  /** What the link called the file when that was its name before a rename in this pull request; otherwise null. */
  previousPath: string | null
  /** The side of the commit diff the link's line is on (`LEFT` before, `RIGHT` after); null for a blob link or no line. */
  side: 'LEFT' | 'RIGHT' | null
  line: number | null
  endLine: number | null
}

/** A pull-request-level record. It is attached to no file; `mentions` only lists files its text links to, verbatim. */
export interface PrNote {
  id: string
  kind: 'discussion' | 'review'
  url: string | null
  author: PrActor | null
  createdAt: string | null
  updatedAt: string | null
  edited: boolean
  association: string | null
  /** Review state as recorded (`APPROVED`, `CHANGES_REQUESTED`, `COMMENTED`, `DISMISSED`, `PENDING`); null for discussion. */
  state: string | null
  /** The commit a review was submitted against. */
  commitSha: string | null
  excerpt: string
  excerptTruncated: boolean
  minimized: boolean
  /** Verifiable links to changed files found in the comment text (first `PR_LIMITS.bodyChars` characters), at most `PR_LIMITS.maxMentions`. */
  mentions: PrFileMention[]
  /** Verifiable links beyond the limit that were not listed. */
  mentionsOmitted: number
}

export interface PrThreadsPage {
  stream: 'threads'
  items: PrThread[]
  totalCount: number
  nextCursor: string | null
  fetchedAt: string
  omitted: 0
}

export interface PrNotesPage {
  stream: 'discussion' | 'reviews'
  items: PrNote[]
  totalCount: number
  nextCursor: string | null
  fetchedAt: string
  /** Records GitHub listed that TRACE left out (empty review wrappers that only carry inline comments). */
  omitted: number
}

export type PrFeedbackPage = PrThreadsPage | PrNotesPage

export interface PrThreadDetail {
  kind: 'thread'
  thread: PrThread
  /** Oldest first. A reply names the comment it answers in `replyToId`. */
  comments: PrComment[]
  totalComments: number
  truncated: boolean
  fetchedAt: string
}

export interface PrNoteDetail {
  kind: 'note'
  note: PrNote
  text: string
  truncated: boolean
  fetchedAt: string
}

export type PrDetail = PrThreadDetail | PrNoteDetail

export type PrDetailKind = 'thread' | 'discussion' | 'review'
