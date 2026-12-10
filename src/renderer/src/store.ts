// Application state. Only things React needs to re-render for live here: the playhead's fractional position is a
// mutable singleton (playhead.ts) so that playback does not cause a React render per animation frame.
import { create } from 'zustand'
import type { SessionList } from '@core/api'
import { defaultFilters, type FilterState } from '@core/filters'
import type { ChangeSet, RepoInfo } from '@core/gitTypes'
import type { ParsedSession } from '@core/types'

export type Tab = 'process' | 'changes'
export type CameraMode = 'overview' | 'follow' | 'inspect'
export type CenterView = 'scene' | 'list'
export type LeftTab = 'files' | 'events'
export type MotionSetting = 'system' | 'reduce' | 'full'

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
  leftTab: LeftTab
  filters: FilterState
  motion: MotionSetting
  perfHud: boolean
  evidenceOpen: boolean
  dialog: null | 'report' | 'help' | 'sessions'

  selected: number | null
  pos: number
  playing: boolean
  speed: number

  changes: ChangesState
  /** Path filter for the changed-files list in "Final changes". */
  changesQuery: string
  announce: string
}

export const useTrace = create<TraceState>(() => ({
  session: null,
  handle: null,
  repoHint: false,
  load: { status: 'idle' },
  sessions: null,
  sessionsError: null,

  tab: 'process',
  centerView: 'scene',
  cameraMode: 'overview',
  leftTab: 'files',
  filters: defaultFilters(),
  motion: 'system',
  perfHud: false,
  evidenceOpen: true,
  dialog: null,

  selected: null,
  pos: 0,
  playing: false,
  speed: 1,

  changes: emptyChanges(),
  changesQuery: '',
  announce: ''
}))

export const getState = (): TraceState => useTrace.getState()
export const setState = (patch: Partial<TraceState>): void => useTrace.setState(patch)

export function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
}

export function reducedMotion(motion: MotionSetting): boolean {
  return motion === 'reduce' || (motion === 'system' && prefersReducedMotion())
}
