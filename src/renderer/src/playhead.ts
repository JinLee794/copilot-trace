// The playhead: one mutable position that the avatar, camera, timeline and inspector all follow. It is driven by its own
// animation-frame loop that only runs while playing, so a paused app does no work.
import { advance, clampU, MIN_DWELL_MS, SPEEDS, stepBy as stepPlayState, type PlayState, type Track } from '@core/playback'
import { positionAtOrAfter } from '@core/filters'
import type { TraceStep } from '@core/types'
import { minFrameGapMs, renderPolicy, useRenderPolicy } from './renderPolicy'
import { getState, setState } from './store'

export const playhead = {
  /** Fractional position in the visible order. */
  u: 0,
  playing: false,
  speed: 1,
  length: 0,
  order: [] as number[],
  steps: [] as TraceStep[]
}

let track: Track = { length: 0, dwell: () => MIN_DWELL_MS, stop: () => false }
const listeners = new Set<() => void>()
let raf = 0
let last = 0

export function subscribePlayhead(fn: () => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

function notify(): void {
  for (const fn of listeners) fn()
}

export const posOf = (u: number): number => (playhead.length === 0 ? 0 : Math.min(playhead.length - 1, Math.max(0, Math.floor(u + 1e-6))))

/** Visible position of a step index, or the next visible one when it is filtered out. */
export const posOfStep = (index: number): number => positionAtOrAfter(playhead.order, index)

function commit(next: PlayState): void {
  playhead.u = next.u
  playhead.playing = next.playing
  const pos = posOf(next.u)
  const state = getState()
  const patch: Parameters<typeof setState>[0] = {}
  if (state.playing !== next.playing) patch.playing = next.playing
  if (state.pos !== pos) {
    patch.pos = pos
    patch.selected = playhead.order[pos] ?? null
    if (state.evidenceStep !== null) patch.evidenceStep = null
  }
  if (Object.keys(patch).length > 0) setState(patch)
  notify()
}

function frame(now: number): void {
  raf = 0
  if (!playhead.playing) return
  // Under a frame-rate cap, frames that come too soon are skipped; the time still counts at the next one.
  if (now - last < minFrameGapMs() - 1) {
    raf = requestAnimationFrame(frame)
    return
  }
  const dt = Math.min(100, now - last)
  last = now
  commit(advance({ u: playhead.u, playing: true, speed: playhead.speed }, dt, track))
  if (playhead.playing) raf = requestAnimationFrame(frame)
}

export function play(): void {
  if (playhead.length < 2 || renderPolicy().suspended) return
  const from = playhead.u >= playhead.length - 1 ? 0 : playhead.u
  commit({ u: from, playing: true, speed: playhead.speed })
  if (!raf) {
    last = performance.now()
    raf = requestAnimationFrame(frame)
  }
}

export function pause(): void {
  if (!playhead.playing) return
  if (raf) cancelAnimationFrame(raf)
  raf = 0
  commit({ u: playhead.u, playing: false, speed: playhead.speed })
}

export function togglePlay(): void {
  if (playhead.playing) pause()
  else play()
}

/** Moves the playhead to a visible position and pauses there. */
export function seekPos(pos: number): void {
  pause()
  commit({ u: clampU(pos, playhead.length), playing: false, speed: playhead.speed })
}

/** Scrubbing lands on fractional positions so the avatar glides under the pointer. */
export function scrubTo(u: number): void {
  pause()
  commit({ u: clampU(u, playhead.length), playing: false, speed: playhead.speed })
}

export function seekStep(index: number): void {
  seekPos(posOfStep(index))
}

/** One displayed step either way, counted from the step the timeline shows, even when paused mid-flight. */
export function stepBy(delta: number): void {
  seekPos(stepPlayState({ u: playhead.u, playing: false, speed: playhead.speed }, delta, playhead.length).u)
}

export function setSpeed(speed: number): void {
  playhead.speed = speed
  setState({ speed })
}

export function cycleSpeed(dir: 1 | -1): void {
  const at = SPEEDS.indexOf(playhead.speed as (typeof SPEEDS)[number])
  setSpeed(SPEEDS[Math.min(SPEEDS.length - 1, Math.max(0, (at < 0 ? 1 : at) + dir))])
}

/**
 * Called when the visible order changes (filters, tab, session). Keeps the playhead on the same recorded step when that
 * step is still visible, or on the next visible one; a different session starts from the beginning.
 */
export function configurePlayhead(steps: TraceStep[], order: number[], nextTrack: Track): void {
  const sameSession = playhead.steps === steps
  const anchor = getState().selected
  if (playhead.playing && order.length < 2) pause()
  playhead.steps = steps
  playhead.order = order
  playhead.length = order.length
  track = nextTrack
  let pos = 0
  if (order.length > 0 && sameSession) pos = anchor !== null ? positionAtOrAfter(order, anchor) : clampU(Math.floor(playhead.u), order.length)
  playhead.u = pos
  setState({ pos, selected: order[pos] ?? null })
  notify()
}

// A hidden view does not keep playing: nobody can see it, and the frames would be wasted.
useRenderPolicy.subscribe((policy, previous) => {
  if (policy.suspended && !previous.suspended) pause()
})

export function resetPlayhead(): void {
  pause()
  playhead.u = 0
  playhead.length = 0
  playhead.order = []
  playhead.steps = []
  setState({ pos: 0, selected: null, evidenceStep: null, playing: false })
}
