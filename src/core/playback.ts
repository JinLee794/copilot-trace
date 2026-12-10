// Playback of the recorded sequence. The playhead is a fractional position `u` in the list of visible steps; this module
// only moves it, so the avatar, camera, timeline and inspector can all read the same value.
import type { TraceStep } from './types'

export const SPEEDS = [0.5, 1, 2, 4, 8] as const

export interface PlayState {
  /** Fractional position in visible order. The integer part is the step the playhead has reached. */
  u: number
  playing: boolean
  speed: number
}

export interface Track {
  length: number
  /** Milliseconds, at 1x, that the playhead takes to travel from `pos` to `pos + 1`. */
  dwell(pos: number): number
  /** True when the playhead must stop on arriving at `pos`. */
  stop(pos: number): boolean
}

export function initialPlayState(): PlayState {
  return { u: 0, playing: false, speed: 1 }
}

export const MIN_DWELL_MS = 320
export const MAX_DWELL_MS = 1500

/** Replay pacing. It is not the recorded timing: quiet stretches and slow commands are shortened on purpose. */
export function dwellFor(step: TraceStep): number {
  switch (step.kind) {
    case 'quiet':
      return 520
    case 'prompt':
    case 'reply':
      return 900
    case 'input':
      return 1100
    case 'command':
      return Math.min(MAX_DWELL_MS, 720 + Math.min(700, (step.t1 - step.t0) / 40))
    case 'edit':
      return 820
    default:
      return 640
  }
}

/** A recorded question: playback stops here so the stop is seen, and resumes only when the user asks. */
export function isQuestion(step: TraceStep): boolean {
  return step.kind === 'input' && step.op === 'question'
}

export function trackOf(steps: readonly TraceStep[], order: readonly number[]): Track {
  return {
    length: order.length,
    dwell: (pos) => dwellFor(steps[order[pos]]),
    stop: (pos) => isQuestion(steps[order[pos]])
  }
}

export function clampU(u: number, length: number): number {
  if (!Number.isFinite(u) || length <= 0) return 0
  return Math.min(Math.max(u, 0), length - 1)
}

/**
 * Advances the playhead by `dtMs` of wall-clock time. Returns the same object when nothing changed, so callers can
 * skip work while paused. Stops on arrival at a question and at the end.
 */
export function advance(state: PlayState, dtMs: number, track: Track): PlayState {
  if (!state.playing || track.length < 2 || dtMs <= 0) return state
  const last = track.length - 1
  let u = clampU(state.u, track.length)
  if (u >= last) return { ...state, u: last, playing: false }
  let budget = dtMs * state.speed
  let playing = true
  while (budget > 0) {
    const pos = Math.floor(u)
    const travel = Math.max(1, track.dwell(pos))
    const remaining = (1 - (u - pos)) * travel
    if (budget < remaining) {
      u += budget / travel
      budget = 0
    } else {
      budget -= remaining
      u = pos + 1
      if (u >= last) {
        playing = false
        break
      }
      if (track.stop(u)) {
        playing = false
        break
      }
    }
  }
  return { ...state, u: clampU(u, track.length), playing }
}

/** Starting playback from the end restarts from the beginning. */
export function play(state: PlayState, length: number): PlayState {
  if (length < 2) return state
  return { ...state, playing: true, u: state.u >= length - 1 ? 0 : state.u }
}

export function pause(state: PlayState): PlayState {
  return state.playing ? { ...state, playing: false } : state
}

export function seek(state: PlayState, u: number, length: number): PlayState {
  return { ...state, u: clampU(u, length) }
}

/** Whole-step move that lands exactly on a step, counted from the step the playhead has reached (the integer part of `u`). */
export function stepBy(state: PlayState, delta: number, length: number): PlayState {
  const here = Math.floor(state.u + 1e-6)
  return { ...state, playing: false, u: clampU(here + delta, length) }
}

/** Position of the next (or previous) visible step satisfying `match`, or -1. */
export function findStep(order: readonly number[], steps: readonly TraceStep[], from: number, dir: 1 | -1, match: (s: TraceStep) => boolean): number {
  for (let p = from + dir; p >= 0 && p < order.length; p += dir) if (match(steps[order[p]])) return p
  return -1
}
