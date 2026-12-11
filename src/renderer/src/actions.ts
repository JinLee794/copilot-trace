// User-level operations that touch more than one piece of state: opening sessions, comparing a repository, jumping
// between notable steps. Components call these; they never talk to the bridge directly.
import type { ApiResult, LoadedSession } from '@core/api'
import { defaultFilters, type ChipId, type FilterState } from '@core/filters'
import { WORKTREE_HEAD, type RepoInfo } from '@core/gitTypes'
import { GROUP_MODES, nextGroupMode, type GroupMode } from '@core/groups'
import { pathsMatchBySuffix } from '@core/paths'
import { findStep, isQuestion } from '@core/playback'
import type { TraceStep } from '@core/types'
import { gitFor, loadDemoSession, native } from './bridge'
import { openMap } from './mapActions'
import { playhead, posOf, resetPlayhead, seekPos, seekStep } from './playhead'
import { emptyChanges, emptyMap, emptyPr, getState, setState, type CameraMode } from './store'
import { saveTheme, type ThemeSetting } from './themeSetting'

/** The repository lookup for the open session is made once and shared by "Final changes" and the architecture map. */
let located: { handle: string | null; found: Promise<ApiResult<RepoInfo | null>> } | null = null

export function locateRepository(): Promise<ApiResult<RepoInfo | null>> | null {
  const { handle } = getState()
  const git = gitFor(handle)
  if (!git) return null
  if (located === null || located.handle !== handle) located = { handle, found: git.repoForSession(handle ?? 'demo') }
  return located.found
}

export function forgetRepositoryLookup(): void {
  located = null
}

/**
 * Makes `repo` the repository for the open session, as if it had been found from the session's working folder, and
 * reloads whichever repository view is showing. Used when the host hands over a repository (the canvas's agent action).
 */
export function offerRepository(repo: RepoInfo): void {
  const { handle, tab } = getState()
  located = { handle, found: Promise.resolve({ ok: true, value: repo }) }
  // A pull request revision on screen stays; the repository applies to the session once the pull request is closed.
  if (getState().pr.opened) return
  setState({ changes: emptyChanges(), archMap: emptyMap() })
  if (tab === 'changes') void openChanges()
  else if (tab === 'map') void openMap()
}

function applyLoaded(loaded: LoadedSession): void {
  const previous = getState().handle
  if (previous && previous !== loaded.handle) void native?.releaseSession(previous)
  resetPlayhead()
  located = null
  // An opened pull request is not part of a session: it keeps its changes, map and selection until it is closed.
  const pullRequest = getState().pr.opened !== null
  setState({
    session: loaded.session,
    handle: loaded.session.source.kind === 'demo' ? null : loaded.handle,
    repoHint: loaded.repoHint,
    load: { status: 'idle' },
    tab: 'process',
    filters: defaultFilters(),
    ...(pullRequest ? {} : { changes: emptyChanges(), changesQuery: '', archMap: emptyMap(), reviewPick: null, reviewCenter: 'board' as const }),
    dialog: null,
    announce: `Opened ${loaded.session.source.label}`
  })
}

export function openDemo(): void {
  applyLoaded(loadDemoSession())
}

export async function openSessionById(id: string, label: string): Promise<void> {
  if (!native) return
  setState({ load: { status: 'loading', label }, dialog: null })
  const result = await native.loadSession(id)
  if (!result.ok) setState({ load: { status: 'error', message: result.error.message } })
  else applyLoaded(result.value)
}

export async function openFileDialog(): Promise<void> {
  if (!native?.pickEventsFile) return
  setState({ load: { status: 'loading', label: 'the chosen file' }, dialog: null })
  const result = await native.pickEventsFile()
  if (!result.ok) setState({ load: { status: 'error', message: result.error.message } })
  else if (!result.value) setState({ load: { status: 'idle' } })
  else applyLoaded(result.value)
}

export async function refreshSessions(): Promise<void> {
  if (!native) return
  const result = await native.listSessions()
  if (result.ok) setState({ sessions: result.value, sessionsError: null })
  else setState({ sessionsError: result.error.message })
}

export function setCameraMode(mode: CameraMode): void {
  setState({ cameraMode: mode })
}

/** The colour theme is a user preference worth keeping: it is saved here, then the App effect puts it into effect. */
export function setTheme(theme: ThemeSetting): void {
  saveTheme(theme)
  setState({ theme })
}

export function toggleFollow(): void {
  setState({ cameraMode: getState().cameraMode === 'follow' ? 'overview' : 'follow' })
}

const groupLabel = (mode: GroupMode): string => GROUP_MODES.find((m) => m.id === mode)?.label.toLowerCase() ?? mode

export function setTimelineGroup(mode: GroupMode): void {
  setState({
    timelineGroup: mode,
    timelineFocus: mode === 'off' ? false : getState().timelineFocus,
    announce: mode === 'off' ? 'Timeline ungrouped' : `Timeline grouped ${groupLabel(mode)}`
  })
}

export function cycleTimelineGroup(): void {
  setTimelineGroup(nextGroupMode(getState().timelineGroup))
}

/** Collapses every group but the one at the playhead. With no grouping chosen yet, it starts with prompts. */
export function toggleTimelineFocus(): void {
  const { timelineGroup, timelineFocus } = getState()
  if (timelineGroup === 'off') {
    setState({ timelineGroup: 'prompts', timelineFocus: true, announce: 'Timeline grouped by prompt, other groups collapsed' })
    return
  }
  setState({ timelineFocus: !timelineFocus, announce: timelineFocus ? 'All groups expanded' : 'Other groups collapsed' })
}

/** A step worth stopping at when scanning: a failure, a question, an interruption or a correction. */
export function isNotable(step: TraceStep): boolean {
  return step.status === 'failed' || isQuestion(step) || step.op === 'interrupt' || step.flags.some((f) => f.id === 'course-correction')
}

/** Goes to the previous or next notable step, counted from the step the timeline shows; with none left that way, to the start or the end. */
export function jumpNotable(dir: 1 | -1): void {
  const { order, steps } = playhead
  const found = findStep(order, steps, posOf(playhead.u), dir, isNotable)
  seekPos(found >= 0 ? found : dir < 0 ? 0 : order.length - 1)
}

export function selectStep(index: number): void {
  seekStep(index)
}

export function updateFilters(patch: Partial<FilterState>): void {
  setState({ filters: { ...getState().filters, ...patch } })
}

export function toggleChip(id: ChipId): void {
  const { chips } = getState().filters
  updateFilters({ chips: { ...chips, [id]: !chips[id] } })
}

export function toggleExt(ext: string): void {
  const { exts } = getState().filters
  updateFilters({ exts: exts.includes(ext) ? exts.filter((e) => e !== ext) : [...exts, ext] })
}

export function resetFilters(): void {
  setState({ filters: defaultFilters() })
}

/** Selects the first step that touched a file, or the next one after the current step when it already sits on it. */
export function selectFirstTouch(path: string): void {
  const { steps } = playhead
  const hits = steps.flatMap((s, i) => (s.paths.includes(path) ? [i] : []))
  if (hits.length === 0) return
  const current = getState().selected ?? -1
  seekStep(hits.find((i) => i > current) ?? hits[0])
}

// --- "Final changes": read-only Git comparison -----------------------------------------------------------------------

let compareSeq = 0

/** Best starting comparison for a repository: the integration branch against the checked-out branch, or the uncommitted work when they are the same. */
function initialRange(repo: RepoInfo): { base: string; head: string } {
  const base = repo.defaultBase ?? repo.refs.find((r) => r.name !== repo.headRef)?.name ?? ''
  const head = repo.dirty && base === repo.headRef ? WORKTREE_HEAD : repo.headRef
  return { base, head }
}

/** Opens the "Final changes" tab, locating the session's repository the first time. */
export async function openChanges(): Promise<void> {
  setState({ tab: 'changes' })
  await loadChanges()
}

/** Loads the comparison for the session's repository without switching tabs, so other views can use the changed files. */
export async function loadChanges(): Promise<void> {
  const { changes, handle } = getState()
  // An opened pull request already is the comparison; the session's repository waits until it is closed.
  if (changes.status !== 'idle' || getState().pr.opened) return
  const lookup = locateRepository()
  if (!lookup) {
    setState({ changes: { ...emptyChanges(), status: 'no-repo' } })
    return
  }
  setState({ changes: { ...emptyChanges(), status: 'loading' } })
  const found = await lookup
  if (getState().handle !== handle || getState().pr.opened) return
  if (!found.ok) setState({ changes: { ...emptyChanges(), status: 'error', error: found.error.message } })
  else if (!found.value) setState({ changes: { ...emptyChanges(), status: 'no-repo' } })
  else await adoptRepository(found.value)
}

/** Opens "Final changes", locating the session's repository again after a failure or when none was found. */
export function retryChanges(): Promise<void> {
  if (getState().pr.opened) return Promise.resolve()
  located = null
  setState({ changes: emptyChanges() })
  return openChanges()
}

/** Lets the person choose a repository folder (the main process shows the dialog; the page never sees the path). */
export async function chooseRepository(): Promise<void> {
  const { handle, changes } = getState()
  const git = gitFor(handle)
  if (!git) return
  const picked = await git.pickRepo(handle)
  if (getState().handle !== handle) return
  if (!picked.ok) setState({ changes: { ...changes, status: changes.repo ? 'ready' : 'error', error: picked.error.message } })
  else if (picked.value) await adoptRepository(picked.value)
}

async function adoptRepository(repo: RepoInfo): Promise<void> {
  const { base, head } = initialRange(repo)
  if (!base) {
    setState({ changes: { ...emptyChanges(), status: 'ready', repo, head } })
    return
  }
  await compareRange(repo, base, head)
}

/** Compares `base` with `head` (a ref name or the working tree) and shows the result. */
export async function compareRange(repo: RepoInfo, base: string, head: string): Promise<void> {
  const { handle } = getState()
  const git = gitFor(handle)
  if (!git || getState().pr.opened) return
  const seq = ++compareSeq
  setState({ changes: { ...getState().changes, status: 'loading', repo, base, head, error: null } })
  const result = await git.compare(repo.token, base, head)
  if (seq !== compareSeq || getState().handle !== handle || getState().pr.opened) return
  if (!result.ok) {
    setState({ changes: { status: 'error', repo, base, head, set: null, error: result.error.message, file: null } })
    return
  }
  // No file is opened by default: the review board is the overview, and a file's diff is one level deeper.
  const previous = getState().changes.file
  const set = result.value
  const keep = previous && set.files.some((f) => f.path === previous) ? previous : null
  setState({ changes: { status: 'ready', repo, base, head, set, error: null, file: keep } })
}

export function selectChangedFile(path: string | null): void {
  const { changes, pr } = getState()
  // A pull request discussion stays open only while the file it belongs to is the selected one.
  const leaves = pr.focus !== null && pr.focus.path !== path
  setState({
    changes: { ...changes, file: path },
    ...(leaves ? { pr: { ...pr, focus: null, line: null, detail: emptyPr().detail } } : {})
  })
}

/** Opens "Final changes" on the repository file that a recorded step touched, when the comparison contains it. */
export async function showInChanges(path: string): Promise<void> {
  await openChanges()
  const match = getState().changes.set?.files.find((f) => pathsMatchBySuffix(path, f.path))
  if (match) selectChangedFile(match.path)
}

export { WORKTREE_HEAD }
