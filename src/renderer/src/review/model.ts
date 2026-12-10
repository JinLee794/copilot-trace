// The review of "Final changes": what changed (Git) and how the session got there (recorded steps), joined by path and
// placed on the board. Built once per (steps, comparison, map) and shared by the board and the panels.
import { useMemo } from 'react'
import { beatAtStep, buildReview, type Review } from '@core/review'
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
}

const EMPTY_STEPS: TraceStep[] = []

/** Null while another tab is showing, so the review is only built for "Final changes". */
export function useReviewModel(enabled: boolean): ReviewModel | null {
  const steps = useTrace((s) => s.session?.steps ?? EMPTY_STEPS)
  const changes = useTrace((s) => s.changes)
  const map = useTrace((s) => s.archMap.map)
  const mapRepo = useTrace((s) => s.archMap.repo)
  const shown = useTrace((s) => s.archMap.shown)
  const mapStatus = useTrace((s) => s.archMap.status)
  const usable = map !== null && changesDescribe(changes, mapRepo, shown) ? map : null
  const set = changes.set
  const prefix = changes.repo?.sessionPrefix ?? null
  const review = useMemo(
    () => (enabled ? buildReview(steps, set, { areaOf: usable ? mapAreaOf(usable) : undefined, sessionPrefix: prefix }) : null),
    [enabled, steps, set, usable, prefix]
  )
  const board = useMemo(() => (review ? layoutBoard(review.areas, usable) : null), [review, usable])
  if (!review || !board) return null
  const placement = usable ? 'map' : set && (mapStatus === 'locating' || mapStatus === 'loading') ? 'map-loading' : 'folders'
  return { review, board, placement }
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
  const { changes, archMap } = getState()
  if (changes.status !== 'ready' || !changes.repo || !changes.set) return
  if (archMap.status === 'idle') void analyzeMap(changes.repo, changes.head)
}
