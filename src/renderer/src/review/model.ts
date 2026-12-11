// The review of "Final changes": what changed (Git) and how the session got there (recorded steps), joined by path and
// placed on the board. Built once per (steps, comparison, map) and shared by the board and the panels.
import { useMemo } from 'react'
import type { CodebaseMap } from '@core/arch/types'
import { beatAtStep, buildReview, directoryArea, type AreaOf, type Review } from '@core/review'
import { layoutBoard, mapAreaOf, type Board } from '@core/reviewBoard'
import type { TraceStep } from '@core/types'
import { changesDescribe } from '../arch/model'
import { analyzeMap } from '../mapActions'
import { pause, playhead, seekStep } from '../playhead'
import { getState, setState, useTrace, type ReviewCenter, type ReviewPick } from '../store'

export interface ReviewModel {
  review: Review
  board: Board
  /** `map`: placed by an architecture map of the compared head. `map-loading`: folders until that map is read. */
  placement: 'map' | 'map-loading' | 'folders'
  /** Groups a path into the same area the board draws. A pull request brief uses it so its areas are the board's islands. */
  areaOf: AreaOf
  /** The architecture map of the compared head when it is the one placing the board; null otherwise. */
  map: CodebaseMap | null
}

const EMPTY_STEPS: TraceStep[] = []

/** Null while another tab is showing, so the review is only built for "Final changes". */
export function useReviewModel(enabled: boolean): ReviewModel | null {
  // A pull request revision has no recorded steps: the review is built from its changed files alone, never from the open session.
  const prMode = useTrace((s) => s.pr.opened !== null)
  const sessionSteps = useTrace((s) => s.session?.steps ?? EMPTY_STEPS)
  const steps = prMode ? EMPTY_STEPS : sessionSteps
  const changes = useTrace((s) => s.changes)
  const map = useTrace((s) => s.archMap.map)
  const mapRepo = useTrace((s) => s.archMap.repo)
  const shown = useTrace((s) => s.archMap.shown)
  const mapStatus = useTrace((s) => s.archMap.status)
  const usable = map !== null && changesDescribe(changes, mapRepo, shown) ? map : null
  const set = changes.set
  const prefix = prMode ? null : (changes.repo?.sessionPrefix ?? null)
  const areaOf = useMemo<AreaOf>(() => (usable ? mapAreaOf(usable) : directoryArea), [usable])
  const review = useMemo(() => (enabled ? buildReview(steps, set, { areaOf, sessionPrefix: prefix }) : null), [enabled, steps, set, areaOf, prefix])
  const board = useMemo(() => (review ? layoutBoard(review.areas, usable) : null), [review, usable])
  if (!review || !board) return null
  const placement = usable ? 'map' : set && (mapStatus === 'locating' || mapStatus === 'loading') ? 'map-loading' : 'folders'
  return { review, board, placement, areaOf, map: usable }
}

/** The beat under the playhead, or -1. */
export function useCurrentBeat(review: Review): number {
  const selected = useTrace((s) => s.selected)
  return useMemo(() => (selected === null ? -1 : beatAtStep(review.beats, selected)), [review, selected])
}

export function pickReview(pick: ReviewPick | null): void {
  setState({ reviewPick: pick })
}

/** Selects a beat and moves the playhead to its first step, so the timeline, board and panel agree. */
export function pickBeat(review: Review, index: number): void {
  const beat = review.beats[index]
  if (!beat) return
  setState({ reviewPick: { kind: 'beat', index } })
  seekStep(beat.steps[0])
}

export function setReviewCenter(center: ReviewCenter): void {
  if (center === 'board' && playhead.playing) pause()
  setState({ reviewCenter: center })
}

/**
 * Reads the architecture of the compared head once, so the board can place areas the way the Architecture tab does.
 * A map the person is already looking at is never replaced; the board then groups by folder.
 */
export function ensureReviewMap(): void {
  const { changes, archMap, pr } = getState()
  // A pull request reads its own map when it opens, and only when a local clone can supply the files.
  if (pr.opened) return
  if (changes.status !== 'ready' || !changes.repo || !changes.set) return
  if (archMap.status === 'idle') void analyzeMap(changes.repo, changes.head)
}
