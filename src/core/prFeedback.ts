// Turns GitHub's review records into what the review UI shows. Pure and defensive: every field is optional,
// nothing is guessed, and an author is classified from the author record alone, never from what a comment says.
import type { DiffLine, FileDiff } from './gitTypes'
import {
  PR_LIMITS,
  type PrActor,
  type PrActorKind,
  type PrAnchor,
  type PrAnchorState,
  type PrComment,
  type PrFileMention,
  type PrNote,
  type PrNoteDetail,
  type PrNotesPage,
  type PrThread,
  type PrThreadDetail,
  type PrThreadsPage
} from './pr'
import { extractMentions, type MentionContext } from './prMentions'

type Rec = Record<string, unknown>

const isRec = (value: unknown): value is Rec => typeof value === 'object' && value !== null && !Array.isArray(value)
const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])
const asStr = (value: unknown, max = 400): string | null => (typeof value === 'string' && value.length > 0 ? value.slice(0, max) : null)
const asInt = (value: unknown): number | null => (typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null)
const asCount = (value: unknown): number => (typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0)
const field = (value: unknown, key: string): unknown => (isRec(value) ? value[key] : undefined)
const path = (value: unknown, ...keys: string[]): unknown => keys.reduce<unknown>((at, key) => field(at, key), value)

const SHA = /^[0-9a-f]{40,64}$/
const NODE_ID = /^[A-Za-z0-9_=-]{4,200}$/

export const isNodeId = (value: unknown): value is string => typeof value === 'string' && NODE_ID.test(value)

const asSha = (value: unknown): string | null => {
  const text = asStr(value, 64)?.toLowerCase() ?? null
  return text && SHA.test(text) ? text : null
}

/** Control characters and bidirectional overrides never belong in text TRACE displays; line breaks and tabs stay. */
const UNSAFE_TEXT = new RegExp('[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f\\u202a-\\u202e\\u2066-\\u2069]', 'g')

export function cleanText(value: unknown, max: number): { text: string; truncated: boolean } {
  const text = (typeof value === 'string' ? value : '').replace(/\r\n?/g, '\n').replace(UNSAFE_TEXT, '')
  if (text.length <= max) return { text, truncated: false }
  let cut = max
  const last = text.charCodeAt(cut - 1)
  if (last >= 0xd800 && last <= 0xdbff) cut -= 1
  return { text: text.slice(0, cut), truncated: true }
}

/** Only absolute https links are kept: they are shown as links and copied, never fetched by TRACE. A link is kept whole or not at all. */
export function safeUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 800) return null
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null
  } catch {
    return null
  }
}

// --- Authors ---------------------------------------------------------------------------------------------------

/**
 * GitHub's own Copilot accounts. A comment counts as Copilot's only when its author record is a `Bot` with one of
 * these logins (GraphQL reports `copilot-pull-request-reviewer`, REST adds `[bot]`; both are matched). Prose never counts.
 */
const COPILOT_LOGINS = new Set(['copilot-pull-request-reviewer', 'copilot-swe-agent', 'copilot'])

export function classifyActor(raw: unknown): PrActor | null {
  const login = asStr(field(raw, 'login'), 100)
  if (!login) return null
  const type = asStr(field(raw, '__typename'), 40) ?? 'Unknown'
  const bare = login.toLowerCase().replace(/\[bot\]$/, '')
  let kind: PrActorKind
  if (type === 'Bot') kind = COPILOT_LOGINS.has(bare) ? 'copilot' : 'bot'
  else if (type === 'User' || type === 'Mannequin' || type === 'Organization') kind = 'human'
  else kind = 'unknown'
  return { login, type, kind, url: safeUrl(field(raw, 'url')) }
}

export const actorKind = (actor: PrActor | null): PrActorKind => actor?.kind ?? 'unknown'

// --- Comments and notes ----------------------------------------------------------------------------------------

const ASSOCIATION = /^[A-Z_]{3,30}$/
const association = (value: unknown): string | null => {
  const text = asStr(value, 30)
  return text && ASSOCIATION.test(text) ? text : null
}
const timestamp = (value: unknown): string | null => {
  const text = asStr(value, 40)
  return text && !Number.isNaN(Date.parse(text)) ? text : null
}

export function normalizeComment(raw: unknown, limit: number = PR_LIMITS.bodyChars): PrComment | null {
  const id = field(raw, 'id')
  if (!isNodeId(id)) return null
  const body = cleanText(field(raw, 'body'), limit)
  return {
    id,
    url: safeUrl(field(raw, 'url')),
    author: classifyActor(field(raw, 'author')),
    createdAt: timestamp(field(raw, 'createdAt')),
    updatedAt: timestamp(field(raw, 'updatedAt')),
    edited: timestamp(field(raw, 'lastEditedAt')) !== null,
    association: association(field(raw, 'authorAssociation')),
    minimized: field(raw, 'isMinimized') === true,
    minimizedReason: asStr(field(raw, 'minimizedReason'), 40),
    replyToId: isNodeId(path(raw, 'replyTo', 'id')) ? (path(raw, 'replyTo', 'id') as string) : null,
    reviewState: asStr(path(raw, 'pullRequestReview', 'state'), 30),
    text: body.text,
    truncated: body.truncated,
    commitSha: asSha(path(raw, 'commit', 'oid')),
    originalCommitSha: asSha(path(raw, 'originalCommit', 'oid'))
  }
}

/** Review summaries that only wrap inline comments (state `COMMENTED`, no text) are not a record of their own. */
export function isEmptyReviewWrapper(raw: unknown): boolean {
  return field(raw, 'state') === 'COMMENTED' && cleanText(field(raw, 'body'), 1).text.trim() === ''
}

export function normalizeNote(kind: 'discussion' | 'review', raw: unknown, mentions?: MentionContext): PrNote | null {
  const id = field(raw, 'id')
  if (!isNodeId(id)) return null
  const body = cleanText(field(raw, 'body'), PR_LIMITS.bodyChars)
  const excerpt = cleanText(body.text, PR_LIMITS.excerptChars)
  const found = mentions ? extractMentions(body.text, mentions) : { mentions: [], omitted: 0 }
  return {
    id,
    kind,
    url: safeUrl(field(raw, 'url')),
    author: classifyActor(field(raw, 'author')),
    createdAt: timestamp(field(raw, kind === 'review' ? 'submittedAt' : 'createdAt')) ?? timestamp(field(raw, 'createdAt')),
    updatedAt: timestamp(field(raw, 'updatedAt')),
    edited: timestamp(field(raw, 'lastEditedAt')) !== null,
    association: association(field(raw, 'authorAssociation')),
    state: kind === 'review' ? asStr(field(raw, 'state'), 30) : null,
    commitSha: asSha(path(raw, 'commit', 'oid')),
    excerpt: excerpt.text,
    excerptTruncated: excerpt.truncated,
    minimized: field(raw, 'isMinimized') === true,
    mentions: found.mentions,
    mentionsOmitted: found.omitted
  }
}

// --- Threads ---------------------------------------------------------------------------------------------------

export interface AnchorContext {
  /** The pinned head commit. */
  headSha: string
  /** `https://host/owner/repo`, for links to the original revision. */
  repoUrl: string
}

const encodePath = (value: string): string => value.split('/').map(encodeURIComponent).join('/')

/**
 * Compares what GitHub recorded about a thread with the pinned revision. A thread only gets a line on the pinned head
 * when GitHub says it is not outdated, anchors it to that very commit, and gives a line and a side.
 */
export function anchorOf(thread: unknown, firstComment: unknown, ctx: AnchorContext): PrAnchor {
  const filePath = asStr(field(thread, 'path'), 1000) ?? asStr(field(firstComment, 'path'), 1000) ?? ''
  const diffSide = field(thread, 'diffSide')
  const side = diffSide === 'LEFT' || diffSide === 'RIGHT' ? diffSide : null
  const commitSha = asSha(path(firstComment, 'commit', 'oid'))
  const originalCommitSha = asSha(path(firstComment, 'originalCommit', 'oid'))
  const line = asInt(field(thread, 'line'))
  const originalLine = asInt(field(thread, 'originalLine')) ?? asInt(field(firstComment, 'originalLine'))
  const originalStartLine = asInt(field(thread, 'originalStartLine'))

  let state: PrAnchorState
  if (field(thread, 'isOutdated') === true) state = 'outdated'
  else if (commitSha !== ctx.headSha) state = 'other-revision'
  else if (field(thread, 'subjectType') === 'FILE' || line === null || side === null) state = 'file'
  else state = 'current'

  let originalUrl: string | null = null
  if (side === 'RIGHT' && originalCommitSha && originalLine && filePath) {
    const range = originalStartLine && originalStartLine < originalLine ? `L${originalStartLine}-L${originalLine}` : `L${originalLine}`
    originalUrl = `${ctx.repoUrl}/blob/${originalCommitSha}/${encodePath(filePath)}#${range}`
  }

  return {
    state,
    path: filePath,
    side,
    line: state === 'current' ? line : null,
    startLine: state === 'current' ? asInt(field(thread, 'startLine')) : null,
    originalLine,
    originalStartLine,
    commitSha,
    originalCommitSha,
    originalUrl
  }
}

export function normalizeThread(raw: unknown, ctx: AnchorContext): PrThread | null {
  const id = field(raw, 'id')
  if (!isNodeId(id)) return null
  const first = asArray(path(raw, 'head', 'nodes')).find(isRec) ?? asArray(path(raw, 'comments', 'nodes')).find(isRec) ?? null
  const last = asArray(path(raw, 'tail', 'nodes')).find(isRec) ?? asArray(path(raw, 'comments', 'nodes')).filter(isRec).at(-1) ?? null
  const body = cleanText(field(first, 'body'), PR_LIMITS.excerptChars)
  const count = asCount(path(raw, 'head', 'totalCount')) || asCount(path(raw, 'comments', 'totalCount')) || (first ? 1 : 0)
  return {
    id,
    resolved: field(raw, 'isResolved') === true,
    resolvedBy: classifyActor(field(raw, 'resolvedBy')),
    outdated: field(raw, 'isOutdated') === true,
    collapsed: field(raw, 'isCollapsed') === true,
    anchor: anchorOf(raw, first, ctx),
    opener: classifyActor(field(first, 'author')),
    url: safeUrl(field(first, 'url')),
    commentCount: count,
    excerpt: body.text,
    excerptTruncated: body.truncated,
    createdAt: timestamp(field(first, 'createdAt')),
    latestAuthor: classifyActor(field(last, 'author')),
    latestAt: timestamp(field(last, 'createdAt')),
    reviewState: asStr(path(first, 'pullRequestReview', 'state'), 30),
    association: association(field(first, 'authorAssociation'))
  }
}

// --- Pages -----------------------------------------------------------------------------------------------------

function pageInfo(connection: unknown): { next: string | null } {
  const more = path(connection, 'pageInfo', 'hasNextPage') === true
  return { next: more ? asStr(path(connection, 'pageInfo', 'endCursor'), 300) : null }
}

/** `data` is the `data` member of a GraphQL response for one of the paged feedback queries. */
export function pullRequestIdOf(data: unknown): string | null {
  const id = path(data, 'repository', 'pullRequest', 'id')
  return isNodeId(id) ? id : null
}

export function parseThreadsPage(data: unknown, ctx: AnchorContext, fetchedAt: string): PrThreadsPage {
  const connection = path(data, 'repository', 'pullRequest', 'reviewThreads')
  const seen = new Set<string>()
  const items: PrThread[] = []
  for (const node of asArray(field(connection, 'nodes'))) {
    const thread = normalizeThread(node, ctx)
    if (thread && !seen.has(thread.id)) {
      seen.add(thread.id)
      items.push(thread)
    }
  }
  return { stream: 'threads', items, totalCount: asCount(field(connection, 'totalCount')), nextCursor: pageInfo(connection).next, fetchedAt, omitted: 0 }
}

export function parseNotesPage(stream: 'discussion' | 'reviews', data: unknown, fetchedAt: string, mentions?: MentionContext): PrNotesPage {
  const kind = stream === 'reviews' ? 'review' : 'discussion'
  const connection = path(data, 'repository', 'pullRequest', stream === 'reviews' ? 'reviews' : 'comments')
  const seen = new Set<string>()
  const items: PrNote[] = []
  let omitted = 0
  for (const node of asArray(field(connection, 'nodes'))) {
    if (kind === 'review' && isEmptyReviewWrapper(node)) {
      omitted += 1
      continue
    }
    const note = normalizeNote(kind, node, mentions)
    if (note && !seen.has(note.id)) {
      seen.add(note.id)
      items.push(note)
    }
  }
  return { stream, items, totalCount: asCount(field(connection, 'totalCount')), nextCursor: pageInfo(connection).next, fetchedAt, omitted }
}

/** `node` is the `node(id:)` member of a detail query. Returns null when it is not a review thread. */
export function parseThreadDetail(node: unknown, ctx: AnchorContext, fetchedAt: string): PrThreadDetail | null {
  const connection = field(node, 'comments')
  const thread = normalizeThread({ ...(isRec(node) ? node : {}), head: { totalCount: field(connection, 'totalCount'), nodes: asArray(field(connection, 'nodes')).slice(0, 1) }, tail: { nodes: asArray(field(connection, 'nodes')).slice(-1) } }, ctx)
  if (!thread) return null
  const comments: PrComment[] = []
  for (const raw of asArray(field(connection, 'nodes'))) {
    const comment = normalizeComment(raw)
    if (comment) comments.push(comment)
  }
  const total = Math.max(asCount(field(connection, 'totalCount')), comments.length)
  return { kind: 'thread', thread, comments, totalComments: total, truncated: total > comments.length, fetchedAt }
}

export function parseNoteDetail(kind: 'discussion' | 'review', node: unknown, fetchedAt: string, mentions?: MentionContext): PrNoteDetail | null {
  const note = normalizeNote(kind, node, mentions)
  if (!note) return null
  const body = cleanText(field(node, 'body'), PR_LIMITS.bodyChars)
  return { kind: 'note', note, text: body.text, truncated: body.truncated, fetchedAt }
}

/** The pull request a detail node belongs to, so a detail request cannot be answered from a different pull request. */
export function nodePullRequestId(node: unknown): string | null {
  const id = path(node, 'pullRequest', 'id')
  return isNodeId(id) ? id : null
}

// --- Pins ------------------------------------------------------------------------------------------------------

/** Loaded threads on one file. Counts only what was loaded; GitHub may hold more. */
export interface PrPin {
  total: number
  open: number
  resolved: number
  /** Outdated or anchored to another revision: no line on the pinned revision. */
  stale: number
  /** Threads with a line on the pinned revision. */
  onLines: number
  copilot: number
  bot: number
  human: number
  unknown: number
}

export function emptyPin(): PrPin {
  return { total: 0, open: 0, resolved: 0, stale: 0, onLines: 0, copilot: 0, bot: 0, human: 0, unknown: 0 }
}

/** Paths (current and, for renames, previous) mapped to the inventory path they belong to. */
export function buildPathIndex(files: readonly { path: string; oldPath?: string }[]): Map<string, string> {
  const index = new Map<string, string>()
  for (const f of files) if (f.oldPath && !index.has(f.oldPath)) index.set(f.oldPath, f.path)
  for (const f of files) index.set(f.path, f.path)
  return index
}

export function isStale(thread: PrThread): boolean {
  return thread.anchor.state === 'outdated' || thread.anchor.state === 'other-revision'
}

export function addToPin(pin: PrPin, thread: PrThread): void {
  pin.total += 1
  if (thread.resolved) pin.resolved += 1
  else pin.open += 1
  if (isStale(thread)) pin.stale += 1
  if (thread.anchor.state === 'current' && thread.anchor.line !== null) pin.onLines += 1
  pin[actorKind(thread.opener)] += 1
}

export function pinsByPath(threads: readonly PrThread[], index: ReadonlyMap<string, string>): { byPath: Map<string, PrPin>; unplaced: number } {
  const byPath = new Map<string, PrPin>()
  let unplaced = 0
  for (const thread of threads) {
    const target = index.get(thread.anchor.path)
    if (!target) {
      unplaced += 1
      continue
    }
    let pin = byPath.get(target)
    if (!pin) byPath.set(target, (pin = emptyPin()))
    addToPin(pin, thread)
  }
  return { byPath, unplaced }
}

export function sumPins(pins: Iterable<PrPin | undefined>): PrPin {
  const sum = emptyPin()
  for (const pin of pins) {
    if (!pin) continue
    for (const key of Object.keys(sum) as (keyof PrPin)[]) sum[key] += pin[key]
  }
  return sum
}

/** What a gutter pin stands for: loaded threads anchored to one line of the pinned revision. */
export interface PrLineMark {
  side: 'LEFT' | 'RIGHT'
  line: number
  threads: string[]
  open: number
  resolved: number
  copilot: number
  bot: number
  human: number
  unknown: number
}

export const lineMarkKey = (side: 'LEFT' | 'RIGHT', line: number): string => `${side}:${line}`

/** Threads for `filePath` that have a current line, keyed by `lineMarkKey`. */
export function lineMarksFor(filePath: string, threads: readonly PrThread[], index: ReadonlyMap<string, string>): Map<string, PrLineMark> {
  const marks = new Map<string, PrLineMark>()
  for (const thread of threads) {
    const a = thread.anchor
    if (a.state !== 'current' || a.line === null || a.side === null) continue
    if (index.get(a.path) !== filePath) continue
    const key = lineMarkKey(a.side, a.line)
    let mark = marks.get(key)
    if (!mark) marks.set(key, (mark = { side: a.side, line: a.line, threads: [], open: 0, resolved: 0, copilot: 0, bot: 0, human: 0, unknown: 0 }))
    mark.threads.push(thread.id)
    if (thread.resolved) mark.resolved += 1
    else mark.open += 1
    mark[actorKind(thread.opener)] += 1
  }
  return marks
}

/** Whether a diff line is line `line` on one side of the change: the base side (`LEFT`) or the pinned head (`RIGHT`). */
export const lineOnSide = (l: DiffLine, side: 'LEFT' | 'RIGHT', line: number): boolean => (side === 'RIGHT' ? l.type !== 'del' && l.newNo === line : l.type !== 'add' && l.oldNo === line)

/**
 * The row of a flattened diff that shows a line, counting each hunk header as a row (as the diff view lays them out), or
 * undefined when the diff does not include that line. A line outside every hunk has no row: it is not shown, so a thread on
 * it is listed but not scrolled to.
 */
export function diffRowOf(diff: FileDiff, side: 'LEFT' | 'RIGHT', line: number): number | undefined {
  let index = 0
  for (const hunk of diff.hunks) {
    if (hunk.header) index += 1
    for (const l of hunk.lines) {
      if (lineOnSide(l, side, line)) return index
      index += 1
    }
  }
  return undefined
}

// --- Filters ---------------------------------------------------------------------------------------------------

export type PrAuthorFilter = 'all' | 'copilot' | 'bot' | 'human'
export type PrStatusFilter = 'all' | 'open' | 'resolved' | 'outdated'

export interface PrFilters {
  author: PrAuthorFilter
  status: PrStatusFilter
}

export const DEFAULT_PR_FILTERS: PrFilters = { author: 'all', status: 'all' }

export const authorMatches = (kind: PrActorKind, filter: PrAuthorFilter): boolean => filter === 'all' || kind === filter

export function threadMatches(thread: PrThread, filters: PrFilters): boolean {
  if (!authorMatches(actorKind(thread.opener), filters.author)) return false
  switch (filters.status) {
    case 'open':
      return !thread.resolved
    case 'resolved':
      return thread.resolved
    case 'outdated':
      return isStale(thread)
    default:
      return true
  }
}

export const noteMatches = (note: PrNote, filters: PrFilters): boolean => authorMatches(actorKind(note.author), filters.author)

/** One link from a discussion comment or review summary to a changed file, with the record it came from. */
export interface PrMentionRef {
  note: PrNote
  mention: PrFileMention
}

const byCreated = (a: PrNote, b: PrNote): number => (a.createdAt ?? '').localeCompare(b.createdAt ?? '') || a.id.localeCompare(b.id)

/**
 * The verified file links in loaded comments, grouped by the changed file they name. Only the author filter applies: a
 * comment has no open or resolved state to filter by. Oldest comment first, and a comment's links in the order its text gives them.
 */
export function mentionsByPath(notes: readonly PrNote[], filters: PrFilters): Map<string, PrMentionRef[]> {
  const out = new Map<string, PrMentionRef[]>()
  const linking = notes.filter((n) => n.mentions.length > 0 && noteMatches(n, filters)).sort(byCreated)
  for (const note of linking) {
    for (const mention of note.mentions) {
      const list = out.get(mention.path)
      if (list) list.push({ note, mention })
      else out.set(mention.path, [{ note, mention }])
    }
  }
  return out
}

export interface PrThreadCounts {
  all: number
  copilot: number
  bot: number
  human: number
  open: number
  resolved: number
  outdated: number
}

export function countThreads(threads: readonly PrThread[]): PrThreadCounts {
  const counts: PrThreadCounts = { all: threads.length, copilot: 0, bot: 0, human: 0, open: 0, resolved: 0, outdated: 0 }
  for (const t of threads) {
    const kind = actorKind(t.opener)
    if (kind === 'copilot' || kind === 'bot' || kind === 'human') counts[kind] += 1
    if (t.resolved) counts.resolved += 1
    else counts.open += 1
    if (isStale(t)) counts.outdated += 1
  }
  return counts
}

/** Where selecting a thread should land. A thread without a current line opens its file and says why. */
export interface PrTarget {
  path: string
  side: 'LEFT' | 'RIGHT' | null
  line: number | null
}

export function threadTarget(thread: PrThread, index: ReadonlyMap<string, string>): PrTarget | null {
  const file = index.get(thread.anchor.path)
  if (!file) return null
  const a = thread.anchor
  return { path: file, side: a.state === 'current' ? a.side : null, line: a.state === 'current' ? a.line : null }
}
