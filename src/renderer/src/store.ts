// Application state. Only things React needs to re-render for live here: the playhead's fractional position is a
// mutable singleton (playhead.ts) so that playback does not cause a React render per animation frame.
import { create } from 'zustand'
import type { SessionList } from '@core/api'
import type { CodebaseMap } from '@core/arch/types'
import type { Lens, ReachDirection, TiltName } from '@core/arch/scene'
import { defaultFilters, type FilterState } from '@core/filters'
import type { ChangeSet, RepoInfo } from '@core/gitTypes'
import type { GroupMode } from '@core/groups'
import type { PrDetail, PrOpened, PrRevisionCheck, PrStream, PrThread, PrNote } from '@core/pr'
import { DEFAULT_PR_FILTERS, type PrFilters } from '@core/prFeedback'
import type { ParsedSession } from '@core/types'
import type { Scheme } from './scene/theme'
import { loadTheme, resolveScheme, type ThemeSetting } from './themeSetting'
import { systemPrefersDark } from './applyTheme'

export type Tab = 'process' | 'changes' | 'map'
export type CameraMode = 'overview' | 'follow' | 'inspect'
export type CenterView = 'scene' | 'list'
export type LeftTab = 'files' | 'events'
export type MotionSetting = 'system' | 'reduce' | 'full'
/** When playback stops at a dialogue line: only while following Copilot (the default), always, or never. */
export type DialoguePause = 'follow' | 'always' | 'never'

export type LoadState =
  | { status: 'idle' }
  | { status: 'loading'; label: string; bytes?: number; total?: number; records?: number }
  | { status: 'error'; message: string }

export interface ChangesState {
  status: 'idle' | 'loading' | 'no-repo' | 'ready' | 'error'
  repo: RepoInfo | null
  base: string
  head: string
  set: ChangeSet | null
  error: string | null
  file: string | null
}

export const emptyChanges = (): ChangesState => ({ status: 'idle', repo: null, base: '', head: '', set: null, error: null, file: null })

/** What is selected on the architecture map. Indices point into the current CodebaseMap. */
export type MapPick =
  | { kind: 'node'; index: number }
  | { kind: 'edge'; index: number }
  | { kind: 'finding'; index: number }
  | { kind: 'entry'; index: number }
  | { kind: 'interface'; index: number }
  /** A district: `index` points into `findDistricts(map)`. Only picked when parts are folded into districts. */
  | { kind: 'district'; index: number }

export type MapList = 'parts' | 'findings' | 'entries'

/** What is singled out on the review board in "Final changes". A changed file is `changes.file`, one level deeper. */
export type ReviewPick = { kind: 'area'; key: string } | { kind: 'beat'; index: number }
export type ReviewCenter = 'board' | 'replay'

export interface MapState {
  /** `locating` finds the repository, `loading` reads and analyzes it. */
  status: 'idle' | 'locating' | 'loading' | 'no-repo' | 'ready' | 'error'
  repo: RepoInfo | null
  /** A ref name from `repo.refs`, or WORKTREE_HEAD. */
  source: string
  /** The source the map on screen was read from; differs from `source` while another read is running or after one failed. */
  shown: string
  map: CodebaseMap | null
  error: string | null
  lens: Lens
  tilt: TiltName
  /** Tests and tooling, drawn in front of the interface. */
  showQuality: boolean
  pick: MapPick | null
  /** A part whose connections are traced, and which way. */
  reach: { node: number; direction: ReachDirection } | null
  list: MapList
  /** Filter for the lists on the left. */
  query: string
  /** Parts folded into one block per folder. `null` lets the map decide: it folds when the picture is crowded. */
  group: boolean | null
  /** Districts shown as their parts (`District.id`); the others are folded. */
  open: string[]
}

export const emptyMap = (): MapState => ({
  status: 'idle',
  repo: null,
  source: '',
  shown: '',
  map: null,
  error: null,
  lens: 'overview',
  tilt: 'steep',
  showQuality: false,
  pick: null,
  reach: null,
  list: 'parts',
  query: '',
  group: null,
  open: []
})

export interface PrFailure {
  code: string
  message: string
}

/** One stream of pull-request feedback, loaded a page at a time. `items` only ever holds what has been fetched. */
export interface PrFeed<T> {
  status: 'idle' | 'loading' | 'ready' | 'error'
  items: T[]
  /** Cursor for the next page. `null` once the stream is fully loaded. */
  next: string | null
  /** What GitHub reports for the whole stream, which can be more than `items`. */
  total: number
  /** Records that were left out of `items` on purpose (for example empty review wrappers). */
  omitted: number
  error: PrFailure | null
  fetchedAt: string
}

export const emptyFeed = <T>(): PrFeed<T> => ({ status: 'idle', items: [], next: null, total: 0, omitted: 0, error: null, fetchedAt: '' })

/**
 * A GitHub pull request revision being reviewed. This is a different thing from the loaded local session: it is pinned
 * to one base and head commit, read through the read-only GitHub CLI, and it replaces what "Final changes" and
 * "Architecture" show until it is closed. While `opened` is set the session's own changes are not shown.
 */
export type PrView = 'brief' | 'feedback'

export interface PrReviewState {
  opened: PrOpened | null
  work: { status: 'idle' | 'opening' | 'repinning'; error: PrFailure | null }
  /** The result of asking GitHub whether the pinned base and head are still the live ones. */
  check: { status: 'idle' | 'checking' | 'ready' | 'error'; result: PrRevisionCheck | null; error: PrFailure | null }
  /** The server no longer holds this revision (closed elsewhere, or evicted by newer ones). */
  released: boolean
  /** Which half of the review panel is showing. It lives here so it survives opening a file and coming back. */
  view: PrView
  stream: PrStream
  threads: PrFeed<PrThread>
  discussion: PrFeed<PrNote>
  reviews: PrFeed<PrNote>
  /** The stream whose remaining pages are being loaded one after another, if any. */
  loadAll: PrStream | null
  filters: PrFilters
  /** The feedback item shown in full. `path` is the file it is placed on (only a thread with a current or file anchor has one). */
  focus: { stream: PrStream; id: string; path: string | null } | null
  detail: { status: 'idle' | 'loading' | 'ready' | 'error'; id: string; value: PrDetail | null; error: PrFailure | null }
  /** The diff line to scroll to. `n` changes on every request so that asking for the same line again scrolls again. */
  line: { path: string; side: 'LEFT' | 'RIGHT'; line: number; n: number } | null
  /** What the pull-request dialog starts with. */
  draft: { reference: string; clone: RepoInfo | null }
}

export const emptyPr = (): PrReviewState => ({
  opened: null,
  work: { status: 'idle', error: null },
  check: { status: 'idle', result: null, error: null },
  released: false,
  view: 'brief',
  stream: 'threads',
  threads: emptyFeed(),
  discussion: emptyFeed(),
  reviews: emptyFeed(),
  loadAll: null,
  filters: DEFAULT_PR_FILTERS,
  focus: null,
  detail: { status: 'idle', id: '', value: null, error: null },
  line: null,
  draft: { reference: '', clone: null }
})

export interface TraceState {
  session: ParsedSession | null
  /** Main-process handle for the loaded file. `null` for the bundled fictional demo. */
  handle: string | null
  repoHint: boolean
  load: LoadState
  sessions: SessionList | null
  sessionsError: string | null

  tab: Tab
  centerView: CenterView
  cameraMode: CameraMode
  /** How the timeline groups steps, and whether every group but the one at the playhead is collapsed. */
  timelineGroup: GroupMode
  timelineFocus: boolean
  leftTab: LeftTab
  filters: FilterState
  motion: MotionSetting
  /** The colour theme the user chose; `scheme` is what is showing now (System follows the operating system). */
  theme: ThemeSetting
  scheme: Scheme
  dialoguePause: DialoguePause
  perfHud: boolean
  evidenceOpen: boolean
  dialog: null | 'report' | 'help' | 'sessions' | 'pr'

  selected: number | null
  /** A step opened from a dialogue box, shown in the inspector until the playhead moves. It may be filtered out of the timeline. */
  evidenceStep: number | null
  pos: number
  playing: boolean
  speed: number

  changes: ChangesState
  /** Path filter for the changed-files list in "Final changes". */
  changesQuery: string
  archMap: MapState
  reviewPick: ReviewPick | null
  reviewCenter: ReviewCenter
  pr: PrReviewState
  announce: string
}

export const useTrace = create<TraceState>(() => {
  const theme = loadTheme()
  return {
    session: null,
    handle: null,
    repoHint: false,
    load: { status: 'idle' },
    sessions: null,
    sessionsError: null,

    tab: 'process',
    centerView: 'scene',
    cameraMode: 'overview',
    timelineGroup: 'off',
    timelineFocus: false,
    leftTab: 'files',
    filters: defaultFilters(),
    motion: 'system',
    theme,
    scheme: resolveScheme(theme, systemPrefersDark()),
    dialoguePause: 'follow',
    perfHud: false,
    evidenceOpen: true,
    dialog: null,

    selected: null,
    evidenceStep: null,
    pos: 0,
    playing: false,
    speed: 1,

    changes: emptyChanges(),
    changesQuery: '',
    archMap: emptyMap(),
    reviewPick: null,
    reviewCenter: 'board',
    pr: emptyPr(),
    announce: ''
  }
})

export const getState = (): TraceState => useTrace.getState()
export const setState = (patch: Partial<TraceState>): void => useTrace.setState(patch)

export function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
}

export function reducedMotion(motion: MotionSetting): boolean {
  return motion === 'reduce' || (motion === 'system' && prefersReducedMotion())
}
