// Pull request revisions in the review UI: opening one, asking whether GitHub has moved on, re-pinning, closing it and
// reading its review feedback a page at a time. Everything here only reads from GitHub. The page holds an opaque
// snapshot id and never a path, token or command, and a revision is one pinned base and head commit: it is not a local
// session, and it replaces the session's own changes and map only for as long as it stays open.
import type { ApiResult } from '@core/api'
import { plural } from '@core/format'
import type { RepoInfo } from '@core/gitTypes'
import { shortSha, type PrDetailKind, type PrFeedbackPage, type PrFileMention, type PrNote, type PrOpened, type PrStream, type PrThread } from '@core/pr'
import { buildPathIndex, threadTarget, type PrFilters } from '@core/prFeedback'
import { forgetRepositoryLookup, openChanges } from './actions'
import { native } from './bridge'
import { analyzeMap, cancelMapRead, openMap } from './mapActions'
import { emptyChanges, emptyMap, emptyPr, getState, setState, type PrFailure, type PrFeed, type PrReviewState, type PrView } from './store'

/** Pages "Load all" reads for one stream before it stops and says so. */
export const LOAD_ALL_PAGES = 40

const NO_BRIDGE: PrFailure = {
  code: 'no-bridge',
  message: 'Pull requests are read by the TRACE desktop app or the Copilot canvas. This page cannot reach GitHub.'
}

export const canReadPullRequests = (): boolean => typeof native?.openPullRequest === 'function'

const patch = (change: Partial<PrReviewState>): void => setState({ pr: { ...getState().pr, ...change } })

async function call<T>(run: () => Promise<ApiResult<T>>): Promise<ApiResult<T>> {
  try {
    return await run()
  } catch {
    return { ok: false, error: { code: 'network', message: 'TRACE could not reach its own service. Reload the view and try again.' } }
  }
}

/** A revision the main process no longer holds can only be opened again, so every read that learns it says so once. */
export function noteFailure(error: PrFailure): void {
  if (error.code === 'unknown-snapshot' && getState().pr.opened && !getState().pr.released) patch({ released: true })
}

export function showPrDialog(): void {
  setState({ dialog: 'pr' })
}

export function setDraft(reference: string, clone: RepoInfo | null): void {
  patch({ draft: { reference, clone } })
}

// --- Opening, checking and re-pinning a revision -----------------------------------------------------------------------

let openSeq = 0

/** Pins the pull request `reference` names to its current base and head, and shows it in "Final changes" and "Architecture". */
export async function openPullRequest(reference: string, clone: RepoInfo | null): Promise<boolean> {
  const api = native
  if (!api?.openPullRequest) {
    patch({ work: { status: 'idle', error: NO_BRIDGE } })
    return false
  }
  if (getState().pr.work.status !== 'idle') return false
  const mine = ++openSeq
  patch({ work: { status: 'opening', error: null }, draft: { reference, clone } })
  const result = await call(() => api.openPullRequest(reference.trim(), clone?.token ?? null))
  if (mine !== openSeq) {
    // Cancelled while GitHub was answering: the revision it pinned is released, not shown.
    if (result.ok) void api.closePullRequest(result.value.snapshot.id)
    return false
  }
  if (!result.ok) {
    patch({ work: { status: 'idle', error: result.error } })
    return false
  }
  adopt(result.value, true)
  return true
}

/** Stops waiting for an open or re-pin that is still running. Its answer is dropped and its revision released. */
export function cancelOpen(): void {
  if (getState().pr.work.status === 'idle') return
  openSeq++
  patch({ work: { status: 'idle', error: null } })
}

/** Opens the same pull request again at whatever its base and head are now. This is the explicit way to move to new commits. */
export async function repinPullRequest(): Promise<boolean> {
  const api = native
  const { opened, work } = getState().pr
  if (!opened || !api || work.status !== 'idle') return false
  const mine = ++openSeq
  patch({ work: { status: 'repinning', error: null } })
  const result = await call(() => api.repinPullRequest(opened.snapshot.id))
  if (mine !== openSeq) {
    if (result.ok) void api.closePullRequest(result.value.snapshot.id)
    return false
  }
  if (!result.ok) {
    noteFailure(result.error)
    patch({ work: { status: 'idle', error: result.error } })
    return false
  }
  adopt(result.value, false)
  return true
}

/** Opens a revision the main process released, from the same reference and local clone. */
export function reopenPullRequest(): Promise<boolean> {
  const { opened, draft } = getState().pr
  patch({ released: false, work: { status: 'idle', error: null } })
  return openPullRequest(opened?.snapshot.url ?? draft.reference, draft.clone)
}

/** Asks GitHub whether the pinned base and head are still the live ones. Nothing about the revision on screen changes. */
export async function checkRevision(): Promise<void> {
  const api = native
  const { opened, check } = getState().pr
  if (!opened || !api || check.status === 'checking') return
  const id = opened.snapshot.id
  patch({ check: { status: 'checking', result: check.result, error: null } })
  const result = await call(() => api.checkPullRequest(id))
  if (getState().pr.opened?.snapshot.id !== id) return
  if (!result.ok) {
    noteFailure(result.error)
    patch({ check: { status: 'error', result: null, error: result.error } })
    return
  }
  const live = result.value
  patch({ check: { status: 'ready', result: live, error: null } })
  setState({
    announce: live.headMoved
      ? `The pull request has new commits. This revision is still ${shortSha(live.pinnedHeadSha)}; the live head is ${shortSha(live.liveHeadSha)}.`
      : live.baseMoved
        ? 'The base branch moved since this revision was pinned. The pull request head is unchanged.'
        : 'This revision is still the latest on GitHub.'
  })
}

/** Closes the pull request revision and goes back to the session's own changes and map. */
export function closePullRequest(): void {
  const { opened, draft } = getState().pr
  if (!opened) return
  openSeq++
  detailSeq++
  allSeq++
  void native?.closePullRequest(opened.snapshot.id)
  cancelMapRead()
  forgetRepositoryLookup()
  setState({
    pr: { ...emptyPr(), draft },
    changes: emptyChanges(),
    changesQuery: '',
    archMap: emptyMap(),
    reviewPick: null,
    reviewCenter: 'board',
    announce: 'Closed the pull request. Final changes and Architecture show the session again.'
  })
  const { tab } = getState()
  if (tab === 'changes') void openChanges()
  else if (tab === 'map') void openMap()
}

/** Which stream to show first: inline threads, unless the pull request has only discussion or review summaries. */
function firstStream(opened: PrOpened): PrStream {
  const { threads, discussion, reviews } = opened.snapshot.feedback
  if (threads > 0 || discussion + reviews === 0) return 'threads'
  return discussion > 0 ? 'discussion' : 'reviews'
}

/** Shows a pinned revision as the comparison and the map source, replacing whatever was on screen for the session. */
function adopt(opened: PrOpened, switchTab: boolean): void {
  const before = getState()
  const { snapshot } = opened
  const previous = before.pr.opened
  const wasFile = before.changes.file
  const file = wasFile !== null && opened.changes.files.some((f) => f.path === wasFile) ? wasFile : null
  const stream = firstStream(opened)
  cancelMapRead()
  detailSeq++
  allSeq++
  setState({
    tab: switchTab ? 'changes' : before.tab,
    dialog: null,
    changes: { status: 'ready', repo: opened.repo, base: snapshot.baseSha, head: snapshot.headSha, set: opened.changes, error: null, file },
    changesQuery: '',
    archMap: { ...emptyMap(), status: snapshot.architecture.available ? 'idle' : 'no-repo' },
    reviewPick: null,
    reviewCenter: 'board',
    pr: { ...emptyPr(), opened, stream, filters: before.pr.filters, draft: { reference: snapshot.url, clone: before.pr.draft.clone } },
    announce: `Pinned ${snapshot.key} at ${shortSha(snapshot.headSha)}: ${plural(opened.changes.files.length, 'changed file')}${snapshot.listed.truncated ? ', a partial list' : ''}.`
  })
  if (previous && previous.snapshot.id !== snapshot.id) void native?.closePullRequest(previous.snapshot.id)
  void loadFeed('threads')
  // A comment that links to a changed file is a discussion comment or a review summary, so their first pages load with the
  // threads. It is one bounded page of each; the rest load on request.
  if (snapshot.feedback.discussion > 0) void loadFeed('discussion')
  if (snapshot.feedback.reviews > 0) void loadFeed('reviews')
  if (snapshot.architecture.available) void analyzeMap(opened.repo, snapshot.headSha)
}

// --- Review feedback ----------------------------------------------------------------------------------------------------

let allSeq = 0

/** Changes only the loading state of a stream; its items stay. */
function setFeedStatus(stream: PrStream, status: PrFeed<unknown>['status'], error: PrFailure | null): void {
  const { pr } = getState()
  if (stream === 'threads') patch({ threads: { ...pr.threads, status, error } })
  else if (stream === 'discussion') patch({ discussion: { ...pr.discussion, status, error } })
  else patch({ reviews: { ...pr.reviews, status, error } })
}

function append<T extends { id: string }>(items: readonly T[], page: readonly T[]): T[] {
  const seen = new Set(items.map((i) => i.id))
  return [...items, ...page.filter((i) => !seen.has(i.id))]
}

/** Puts a fetched page in its stream. The first page replaces what was there; later pages are added after it without repeats. */
function settle(page: PrFeedbackPage, more: boolean): void {
  const { pr } = getState()
  if (page.stream === 'threads') {
    patch({
      threads: {
        status: 'ready',
        items: more ? append(pr.threads.items, page.items) : page.items,
        next: page.nextCursor,
        total: page.totalCount,
        omitted: 0,
        error: null,
        fetchedAt: page.fetchedAt
      }
    })
    return
  }
  const old = pr[page.stream]
  const feed: PrFeed<PrNote> = {
    status: 'ready',
    items: more ? append(old.items, page.items) : page.items,
    next: page.nextCursor,
    total: page.totalCount,
    omitted: (more ? old.omitted : 0) + page.omitted,
    error: null,
    fetchedAt: page.fetchedAt
  }
  if (page.stream === 'discussion') patch({ discussion: feed })
  else patch({ reviews: feed })
}

/** Reads one page of a stream: the first page when the stream is empty or failed, the next page when `more` is set. */
export async function loadFeed(stream: PrStream, more = false): Promise<boolean> {
  const api = native
  const { opened } = getState().pr
  if (!opened || !api) return false
  const feed = getState().pr[stream]
  if (feed.status === 'loading') return false
  if (more ? feed.next === null : feed.status === 'ready') return false
  const id = opened.snapshot.id
  const cursor = more ? feed.next : null
  setFeedStatus(stream, 'loading', null)
  const result = await call(() => api.loadPrFeedback(id, stream, cursor))
  if (getState().pr.opened?.snapshot.id !== id) return false
  if (!result.ok) {
    noteFailure(result.error)
    setFeedStatus(stream, 'error', result.error)
    return false
  }
  settle(result.value, more)
  return true
}

/** Reads the remaining pages of a stream one after another, up to `LOAD_ALL_PAGES`, until it is stopped or done. */
export async function loadAllFeed(stream: PrStream): Promise<void> {
  const mine = ++allSeq
  patch({ loadAll: stream })
  let pages = 0
  while (mine === allSeq && pages < LOAD_ALL_PAGES) {
    const feed = getState().pr[stream]
    if (feed.next === null && feed.status === 'ready') break
    const ok = await loadFeed(stream, feed.status === 'ready')
    if (!ok) break
    pages++
  }
  if (mine === allSeq) patch({ loadAll: null })
}

export function stopLoadAll(): void {
  allSeq++
  patch({ loadAll: null })
}

export function selectStream(stream: PrStream): void {
  patch({ stream, view: 'feedback' })
  void loadFeed(stream)
}

export function setPrView(view: PrView): void {
  patch({ view })
  if (view === 'feedback') void loadFeed(getState().pr.stream)
}

export function setPrFilters(change: Partial<PrFilters>): void {
  patch({ filters: { ...getState().pr.filters, ...change } })
}

// --- Picking one piece of feedback --------------------------------------------------------------------------------------

let detailSeq = 0

async function loadDetail(kind: PrDetailKind, id: string): Promise<void> {
  const api = native
  const { opened } = getState().pr
  if (!opened || !api) return
  const snapshot = opened.snapshot.id
  const mine = ++detailSeq
  patch({ detail: { status: 'loading', id, value: null, error: null } })
  const result = await call(() => api.getPrDetail(snapshot, kind, id))
  if (mine !== detailSeq || getState().pr.opened?.snapshot.id !== snapshot) return
  if (!result.ok) {
    noteFailure(result.error)
    patch({ detail: { status: 'error', id, value: null, error: result.error } })
    return
  }
  patch({ detail: { status: 'ready', id, value: result.value, error: null } })
}

/** Reads the open item's full discussion again after a failure. */
export function retryDetail(): void {
  const { focus, discussion, reviews } = getState().pr
  if (!focus) return
  if (focus.stream === 'threads') {
    void loadDetail('thread', focus.id)
    return
  }
  const note = (focus.stream === 'discussion' ? discussion : reviews).items.find((n) => n.id === focus.id)
  if (note) void loadDetail(note.kind, note.id)
}

/**
 * Opens an inline thread. A thread whose file is in the inventory selects that file; a current anchor also scrolls the diff
 * to its line. An outdated anchor selects the file but not a line: the diff shows the pinned revision, not the one it was
 * written on. A thread whose file is not in this inventory shows its discussion without selecting a file.
 */
export function focusThread(thread: PrThread): void {
  const { opened } = getState().pr
  if (!opened) return
  const target = threadTarget(thread, buildPathIndex(opened.changes.files))
  const { changes, pr } = getState()
  const line = target && target.side !== null && target.line !== null ? { path: target.path, side: target.side, line: target.line, n: (pr.line?.n ?? 0) + 1 } : null
  setState({
    changes: { ...changes, file: target ? target.path : null },
    pr: { ...pr, view: 'feedback', stream: 'threads', focus: { stream: 'threads', id: thread.id, path: target?.path ?? null }, line },
    announce: target
      ? `${thread.anchor.state === 'current' ? 'Opened' : 'Opened outdated thread in'} ${target.path}${line ? `, line ${line.line}` : ''}`
      : 'Opened a thread whose file is not in this pull request inventory'
  })
  void loadDetail('thread', thread.id)
}

/** Opens a thread by id. */
function focusThreadId(id: string): void {
  const thread = getState().pr.threads.items.find((t) => t.id === id)
  if (thread) focusThread(thread)
}

/** A gutter pin stands for every loaded thread on its line. Choosing it opens the first; choosing it again moves on to the next. */
export function focusMark(threadIds: readonly string[]): void {
  if (threadIds.length === 0) return
  const { focus } = getState().pr
  const at = focus?.stream === 'threads' ? threadIds.indexOf(focus.id) : -1
  focusThreadId(threadIds[(at + 1) % threadIds.length])
}

/** Opens a discussion comment or a review summary. Without a link to a changed file it belongs to the pull request, never to a file. */
export function focusNote(note: PrNote): void {
  const { changes, pr } = getState()
  const stream: PrStream = note.kind === 'review' ? 'reviews' : 'discussion'
  setState({
    changes: { ...changes, file: null },
    pr: { ...pr, view: 'feedback', stream, focus: { stream, id: note.id, path: null }, line: null },
    announce: note.kind === 'review' ? 'Opened a review summary' : 'Opened a discussion comment'
  })
  void loadDetail(note.kind, note.id)
}

/**
 * Opens a discussion comment or review summary from one link it holds to a changed file: the file is selected and the
 * comment's text opens under it. A mention is where the comment pointed when it was written, so it sets no diff line, scrolls
 * nowhere and draws no pin. It is not a thread, and nothing says the comment's point was addressed.
 */
export function focusMention(note: PrNote, mention: PrFileMention): void {
  const { changes, pr } = getState()
  if (!pr.opened) return
  const stream: PrStream = note.kind === 'review' ? 'reviews' : 'discussion'
  setState({
    changes: { ...changes, file: mention.path },
    pr: { ...pr, view: 'feedback', stream, focus: { stream, id: note.id, path: mention.path }, line: null },
    announce: `Opened ${note.kind === 'review' ? 'a review summary' : 'a discussion comment'} that links to ${mention.path}. Resolution unknown.`
  })
  if (pr.detail.id !== note.id || pr.detail.status !== 'ready') void loadDetail(note.kind, note.id)
}

/** Links are only found in comments that are loaded, so this reads the next page of each comment stream that has one. */
export function loadMoreComments(): void {
  const { discussion, reviews } = getState().pr
  if (discussion.next !== null) void loadFeed('discussion', true)
  if (reviews.next !== null) void loadFeed('reviews', true)
}

/** Reads a comment stream that failed again, from its first page or from where it stopped. */
export function retryComments(): void {
  const { discussion, reviews } = getState().pr
  if (discussion.status === 'error') void loadFeed('discussion', discussion.items.length > 0 && discussion.next !== null)
  if (reviews.status === 'error') void loadFeed('reviews', reviews.items.length > 0 && reviews.next !== null)
}

/** Goes back to the list. A file that was opened for the thread stays selected. */
export function clearFocus(): void {
  detailSeq++
  patch({ focus: null, line: null, detail: emptyPr().detail })
}
