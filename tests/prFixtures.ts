// SYNTHETIC GitHub data for tests. Every login, node id, commit id, path and comment below is invented here: nothing is
// read from GitHub, and none of it describes a real pull request, person or review.
import { PR_LIMITS } from '../src/core/pr'
import type { GhFileAt, GhFileEntry, GhFileList, GitHubTransport, GraphqlVariables, QueryName } from '../src/main/github'

export const HEAD = 'a1'.repeat(20)
export const BASE = 'b2'.repeat(20)
export const MERGE_BASE = 'c3'.repeat(20)
export const OLD_COMMIT = 'd4'.repeat(20)
export const NEXT_HEAD = 'e5'.repeat(20)
export const NEXT_BASE = 'f6'.repeat(20)

export interface SynActor {
  type: 'User' | 'Bot' | 'Mannequin' | 'Organization'
  login: string
}

export const ALICE: SynActor = { type: 'User', login: 'syn-alice' }
export const BOB: SynActor = { type: 'User', login: 'syn-bob' }
export const REVIEWER_BOT: SynActor = { type: 'Bot', login: 'copilot-pull-request-reviewer' }
export const OTHER_BOT: SynActor = { type: 'Bot', login: 'syn-guard[bot]' }

export interface SynComment {
  id: string
  body: string
  author: SynActor | null
  createdAt?: string
  replyTo?: string | null
  commit?: string | null
  originalCommit?: string | null
}

export interface SynThread {
  id: string
  path: string
  line: number | null
  originalLine: number | null
  startLine?: number | null
  originalStartLine?: number | null
  diffSide?: 'LEFT' | 'RIGHT'
  subjectType?: 'LINE' | 'FILE'
  isResolved?: boolean
  isOutdated?: boolean
  resolvedBy?: SynActor | null
  comments: SynComment[]
}

export interface SynNote {
  id: string
  body: string
  author: SynActor | null
  createdAt?: string
  state?: string
  commit?: string | null
}

export type SynContent = string | Buffer | 'large' | 'other'

export interface World {
  host: string
  owner: string
  repo: string
  number: number
  prId: string
  title: string
  body: string
  state: 'OPEN' | 'CLOSED' | 'MERGED'
  author: SynActor
  headSha: string
  baseSha: string
  mergeBase: string | null
  files: GhFileEntry[]
  /** The repository the head branch lives in, `owner/name`; defaults to the base repository. A fork pull request names another one. */
  headRepo?: string
  /**
   * The repositories (`owner/name`, any case) that can serve the pull request's commits and files. A fork's commits are
   * reachable through the base repository; a deleted or private fork cannot be read at all. Defaults to every repository.
   */
  serves?: string[]
  /** What the pull request record claims; defaults to the number of files. */
  changedFiles?: number
  capped?: boolean
  threads: SynThread[]
  discussion: SynNote[]
  reviews: SynNote[]
  /** File versions by `${sha}\0${path}`. */
  contents: Map<string, SynContent>
  /** Merge base per `${base}\0${head}`; falls back to `mergeBase`. */
  mergeBases: Map<string, string | null>
}

/** `patched: false` with zero counts is how GitHub lists a binary file, or one past its diff limits: no line counts at all. */
export const file = (path: string, status = 'modified', additions = 1, deletions = 0, previousPath: string | null = null, patched = true): GhFileEntry => ({
  path,
  status,
  additions,
  deletions,
  patched,
  previousPath
})

export function newWorld(overrides: Partial<World> = {}): World {
  return {
    host: 'github.com',
    owner: 'acme-synthetic',
    repo: 'widgets',
    number: 7,
    prId: 'PR_synthetic0001',
    title: 'Synthetic: add the widget loader',
    body: 'Synthetic description of the change.',
    state: 'OPEN',
    author: ALICE,
    headSha: HEAD,
    baseSha: BASE,
    mergeBase: MERGE_BASE,
    files: [file('src/loader.ts', 'modified', 12, 3), file('src/widget.ts', 'added', 40, 0), file('docs/old.md', 'removed', 0, 9)],
    threads: [],
    discussion: [],
    reviews: [],
    contents: new Map(),
    mergeBases: new Map(),
    ...overrides
  }
}

export const put = (world: World, sha: string, path: string, content: SynContent): void => {
  world.contents.set(`${sha}\0${path}`, content)
}

const actor = (value: SynActor | null): unknown => (value === null ? null : { __typename: value.type, login: value.login, url: `https://github.com/${value.login.replace(/\[bot\]$/, '')}` })

const iso = (index: number): string => new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString()

function commentNode(world: World, thread: SynThread, comment: SynComment, index: number): unknown {
  return {
    id: comment.id,
    url: `https://github.com/${world.owner}/${world.repo}/pull/${world.number}#discussion_${comment.id}`,
    body: comment.body,
    createdAt: comment.createdAt ?? iso(index),
    updatedAt: comment.createdAt ?? iso(index),
    lastEditedAt: null,
    isMinimized: false,
    minimizedReason: null,
    authorAssociation: 'MEMBER',
    path: thread.path,
    line: thread.line,
    originalLine: thread.originalLine,
    commit: comment.commit === undefined ? { oid: world.headSha } : comment.commit === null ? null : { oid: comment.commit },
    originalCommit: comment.originalCommit === undefined ? { oid: OLD_COMMIT } : comment.originalCommit === null ? null : { oid: comment.originalCommit },
    replyTo: comment.replyTo ? { id: comment.replyTo } : null,
    pullRequestReview: { state: 'COMMENTED' },
    author: actor(comment.author)
  }
}

function threadFields(thread: SynThread): Record<string, unknown> {
  return {
    id: thread.id,
    isResolved: thread.isResolved ?? false,
    isOutdated: thread.isOutdated ?? false,
    isCollapsed: thread.isResolved ?? false,
    path: thread.path,
    line: thread.line,
    originalLine: thread.originalLine,
    startLine: thread.startLine ?? null,
    originalStartLine: thread.originalStartLine ?? null,
    diffSide: thread.diffSide ?? 'RIGHT',
    startDiffSide: null,
    subjectType: thread.subjectType ?? 'LINE',
    resolvedBy: thread.isResolved ? actor(thread.resolvedBy ?? ALICE) : null
  }
}

const noteNode = (world: World, note: SynNote, index: number, review: boolean): unknown => ({
  id: note.id,
  url: `https://github.com/${world.owner}/${world.repo}/pull/${world.number}#${review ? 'pullrequestreview' : 'issuecomment'}-${note.id}`,
  body: note.body,
  createdAt: note.createdAt ?? iso(index),
  updatedAt: note.createdAt ?? iso(index),
  submittedAt: note.createdAt ?? iso(index),
  lastEditedAt: null,
  isMinimized: false,
  authorAssociation: 'MEMBER',
  ...(review ? { state: note.state ?? 'COMMENTED', commit: note.commit === null ? null : { oid: note.commit ?? world.headSha } } : {}),
  author: actor(note.author)
})

const offsetOf = (cursor: unknown): number => {
  const match = typeof cursor === 'string' ? /^c-(\d+)$/.exec(cursor) : null
  return match ? Number(match[1]) : 0
}

function page<T>(items: T[], variables: GraphqlVariables): { totalCount: number; pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: T[] } {
  const first = typeof variables.first === 'number' ? variables.first : 30
  const start = offsetOf(variables.after)
  const end = Math.min(items.length, start + first)
  return { totalCount: items.length, pageInfo: { hasNextPage: end < items.length, endCursor: `c-${end}` }, nodes: items.slice(start, end) }
}

export interface Call {
  op: 'graphql' | 'pullFiles' | 'mergeBase' | 'fileAt'
  name?: string
  first?: number
  path?: string
  sha?: string
  /** The repository a REST read went to, `owner/name`. */
  repo?: string
}

/** An in-memory GitHub that answers the way the real one does, page by page, and records everything it is asked. */
export class FakeGitHub implements GitHubTransport {
  readonly calls: Call[] = []
  /** Runs once the file list has been read, so a test can move the pull request in the middle of an open. */
  afterFiles: ((world: World, count: number) => void) | null = null
  private filesRead = 0

  constructor(public world: World = newWorld()) {}

  count(op: Call['op'], name?: string): number {
    return this.calls.filter((call) => call.op === op && (name === undefined || call.name === name)).length
  }

  async graphql(host: string, query: QueryName, variables: GraphqlVariables): Promise<unknown> {
    const w = this.world
    this.calls.push({ op: 'graphql', name: query, ...(typeof variables.first === 'number' ? { first: variables.first } : {}) })
    if (query === 'thread' || query === 'note') return this.node(variables)
    const matches = host === w.host && variables.owner === w.owner && variables.name === w.repo && variables.number === w.number
    if (!matches) return { repository: { pullRequest: null } }
    const pr = (inner: Record<string, unknown>): unknown => ({ repository: { pullRequest: { id: w.prId, ...inner } } })
    switch (query) {
      case 'meta':
        return pr({
          number: w.number,
          url: `https://${w.host}/${w.owner}/${w.repo}/pull/${w.number}`,
          title: w.title,
          state: w.state,
          isDraft: false,
          merged: w.state === 'MERGED',
          baseRefName: 'main',
          headRefName: 'feature/widget-loader',
          baseRefOid: w.baseSha,
          headRefOid: w.headSha,
          headRepository: { nameWithOwner: w.headRepo ?? `${w.owner}/${w.repo}` },
          author: actor(w.author),
          createdAt: iso(0),
          updatedAt: iso(1),
          changedFiles: w.changedFiles ?? w.files.length,
          additions: w.files.reduce((sum, entry) => sum + entry.additions, 0),
          deletions: w.files.reduce((sum, entry) => sum + entry.deletions, 0),
          body: w.body,
          reviewThreads: { totalCount: w.threads.length },
          comments: { totalCount: w.discussion.length },
          reviews: { totalCount: w.reviews.length }
        })
      case 'head':
        return pr({ state: w.state, headRefOid: w.headSha, baseRefOid: w.baseSha, updatedAt: iso(2) })
      case 'threads': {
        const connection = page(w.threads, variables)
        return pr({
          reviewThreads: {
            ...connection,
            nodes: connection.nodes.map((thread) => ({
              ...threadFields(thread),
              head: { totalCount: thread.comments.length, nodes: thread.comments.slice(0, 1).map((comment, index) => commentNode(w, thread, comment, index)) },
              tail: { nodes: thread.comments.slice(-1).map((comment, index) => ({ id: comment.id, createdAt: comment.createdAt ?? iso(index), author: actor(comment.author) })) }
            }))
          }
        })
      }
      case 'discussion': {
        const connection = page(w.discussion, variables)
        return pr({ comments: { ...connection, nodes: connection.nodes.map((note, index) => noteNode(w, note, index, false)) } })
      }
      case 'reviews': {
        const connection = page(w.reviews, variables)
        return pr({ reviews: { ...connection, nodes: connection.nodes.map((note, index) => noteNode(w, note, index, true)) } })
      }
      default:
        throw new Error(`unexpected query ${String(query)}`)
    }
  }

  private node(variables: GraphqlVariables): unknown {
    const w = this.world
    const id = variables.id
    const thread = w.threads.find((candidate) => candidate.id === id)
    if (thread) {
      const first = typeof variables.first === 'number' ? variables.first : 100
      return {
        node: {
          __typename: 'PullRequestReviewThread',
          ...threadFields(thread),
          pullRequest: { id: w.prId },
          comments: { totalCount: thread.comments.length, nodes: thread.comments.slice(0, first).map((comment, index) => commentNode(w, thread, comment, index)) }
        }
      }
    }
    const index = w.discussion.findIndex((candidate) => candidate.id === id)
    if (index >= 0) return { node: { __typename: 'IssueComment', ...(noteNode(w, w.discussion[index], index, false) as object), pullRequest: { id: w.prId } } }
    const reviewIndex = w.reviews.findIndex((candidate) => candidate.id === id)
    if (reviewIndex >= 0) return { node: { __typename: 'PullRequestReview', ...(noteNode(w, w.reviews[reviewIndex], reviewIndex, true) as object), pullRequest: { id: w.prId } } }
    return { node: null }
  }

  async pullFiles(_host: string, owner: string, repo: string): Promise<GhFileList> {
    this.calls.push({ op: 'pullFiles', repo: `${owner}/${repo}` })
    const entries = this.world.files.slice(0, PR_LIMITS.maxFiles)
    const result = { entries: entries.map((entry) => ({ ...entry })), capped: this.world.capped ?? this.world.files.length > PR_LIMITS.maxFiles }
    this.filesRead += 1
    this.afterFiles?.(this.world, this.filesRead)
    return result
  }

  private serves(owner: string, repo: string): boolean {
    const { serves } = this.world
    return serves === undefined || serves.some((name) => name.toLowerCase() === `${owner}/${repo}`.toLowerCase())
  }

  async mergeBase(_host: string, owner: string, repo: string, base: string, head: string): Promise<string | null> {
    this.calls.push({ op: 'mergeBase', sha: `${base}..${head}`, repo: `${owner}/${repo}` })
    if (!this.serves(owner, repo)) return null
    const key = `${base}\0${head}`
    return this.world.mergeBases.has(key) ? (this.world.mergeBases.get(key) ?? null) : this.world.mergeBase
  }

  async fileAt(_host: string, owner: string, repo: string, path: string, sha: string): Promise<GhFileAt> {
    this.calls.push({ op: 'fileAt', path, sha, repo: `${owner}/${repo}` })
    if (!this.serves(owner, repo)) return { kind: 'missing' }
    const content = this.world.contents.get(`${sha}\0${path}`)
    if (content === undefined) return { kind: 'missing' }
    if (content === 'other') return { kind: 'other', type: 'symlink' }
    if (content === 'large') return { kind: 'large', size: PR_LIMITS.contentBytes + 1 }
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')
    return { kind: 'file', bytes, size: bytes.length }
  }
}

/** `count` synthetic review threads on `count` distinct files, alternating authors and states. */
export function manyThreads(count: number, head: string = HEAD): SynThread[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `PRRT_syn${String(i).padStart(5, '0')}`,
    path: `src/mod${i % 400}/file${i}.ts`,
    line: (i % 90) + 1,
    originalLine: (i % 90) + 1,
    isResolved: i % 3 === 0,
    isOutdated: i % 7 === 0,
    comments: [{ id: `PRRC_syn${String(i).padStart(5, '0')}`, body: `Synthetic comment ${i}`, author: i % 2 === 0 ? REVIEWER_BOT : ALICE, commit: head }]
  }))
}
