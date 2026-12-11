// Horizontal axis for the bottom timeline. Real sessions are bursts of activity separated by long silences, so a linear
// clock would squeeze every burst into a few pixels. This axis is sequence-based: each step gets a width that grows
// with its recorded duration, short gaps are drawn as narrow gaps, and gaps over BREAK_MS collapse to a marked break.
import type { StepGroup } from './groups'
import { isQuestion } from './playback'
import type { StepKind, TraceStep } from './types'

export const BREAK_MS = 30_000
const BREAK_WIDTH = 1.1

export interface AxisBreak {
  /** Position (in visible order) of the first step after the break. */
  pos: number
  ms: number
}

export interface TimelineAxis {
  /** Float64 because a collapsed group packs thousands of steps into a few units, which Float32 cannot keep apart. */
  left: Float64Array
  width: Float64Array
  total: number
  breaks: AxisBreak[]
}

export function spanWidth(ms: number): number {
  const d = Math.max(0, ms)
  return 1 + Math.min(3.5, Math.log2(1 + d / 2000) * 0.55)
}

export function gapWidth(ms: number): number {
  if (ms <= 0) return 0
  if (ms > BREAK_MS) return BREAK_WIDTH
  if (ms < 2000) return 0.1
  return Math.min(0.1 + Math.log2(ms / 2000) * 0.12, 0.7)
}

export function buildAxis(steps: readonly TraceStep[], order: readonly number[]): TimelineAxis {
  const n = order.length
  const left = new Float64Array(n)
  const width = new Float64Array(n)
  const breaks: AxisBreak[] = []
  let cursor = 0
  let prevEnd = Number.NEGATIVE_INFINITY
  for (let pos = 0; pos < n; pos++) {
    const step = steps[order[pos]]
    if (pos > 0) {
      const gap = step.t0 - prevEnd
      if (gap > BREAK_MS) breaks.push({ pos, ms: gap })
      cursor += gapWidth(gap)
    }
    left[pos] = cursor
    width[pos] = spanWidth(step.t1 - step.t0)
    cursor += width[pos]
    prevEnd = Math.max(prevEnd, step.t1)
  }
  return { left, width, total: cursor, breaks }
}

/** Position whose span contains `u` (axis units), clamped to the ends. Binary search over `left`. */
export function positionAtAxis(axis: TimelineAxis, u: number): number {
  const n = axis.left.length
  if (n === 0) return 0
  let lo = 0
  let hi = n - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (axis.left[mid] <= u) lo = mid
    else hi = mid - 1
  }
  return lo
}

export type TrackId = 'files' | 'tools' | 'skills' | 'input'

export const TRACKS: ReadonlyArray<{ id: TrackId; label: string }> = [
  { id: 'files', label: 'Files' },
  { id: 'tools', label: 'Tools' },
  { id: 'skills', label: 'Skills' },
  { id: 'input', label: 'Input' }
]

export function trackOf(step: TraceStep): TrackId {
  switch (step.kind) {
    case 'read':
    case 'edit':
      return 'files'
    case 'skill':
      return 'skills'
    case 'input':
    case 'prompt':
    case 'reply':
      return 'input'
    default:
      return 'tools'
  }
}

/** Room a collapsed group keeps on the axis, in the same units as a step's width. */
export const COLLAPSED_WIDTH = 4

/** Axis range `[start, end)` that positions `from..to` occupy. */
export function axisSpan(axis: TimelineAxis, from: number, to: number): [number, number] {
  return [axis.left[from], axis.left[to] + axis.width[to]]
}

/**
 * The axis with every group except `keep` squeezed to `COLLAPSED_WIDTH` units (or left alone if it was already
 * smaller). Steps keep their order and their share of the group, so positions and the playhead map as before; only the
 * room they get changes. The gaps between groups are kept as they were. `keep < 0` collapses every group.
 */
export function collapseAxis(axis: TimelineAxis, groups: readonly StepGroup[], keep: number): TimelineAxis {
  if (groups.length === 0) return axis
  const n = axis.left.length
  const left = new Float64Array(n)
  const width = new Float64Array(n)
  let cursor = axis.left[groups[0].from]
  for (let g = 0; g < groups.length; g++) {
    const { from, to } = groups[g]
    const [start, end] = axisSpan(axis, from, to)
    const span = end - start
    const factor = g === keep || span <= COLLAPSED_WIDTH ? 1 : COLLAPSED_WIDTH / span
    for (let p = from; p <= to; p++) {
      left[p] = cursor + (axis.left[p] - start) * factor
      width[p] = axis.width[p] * factor
    }
    cursor += span * factor
    if (g + 1 < groups.length) cursor += axis.left[groups[g + 1].from] - end
  }
  return { left, width, total: cursor, breaks: axis.breaks }
}

const TRACK_COUNT = TRACKS.length

const KIND_LIST: readonly StepKind[] = ['read', 'edit', 'command', 'search', 'skill', 'input', 'prompt', 'reply', 'error', 'quiet', 'agent', 'other']
const KIND_CODE = new Map<StepKind, number>(KIND_LIST.map((k, i) => [k, i]))

/** Steps that are too narrow to draw as chips, counted per pixel column and lane. */
export interface ColumnBins {
  cols: number
  /** Index `lane * cols + col`. */
  count: Uint32Array
  /** The kind most steps in the column have. */
  kind: Uint8Array
  /** Failed steps in the column, so a few failures among thousands can be drawn smaller than a run of them. */
  failed: Uint16Array
  asked: Uint8Array
  /** Largest `count` in each lane, to scale density. */
  max: number[]
  kinds: readonly StepKind[]
}

/**
 * Bins the steps at positions `from..to` whose drawn width is under `minPx` into pixel columns. `unit0` is the axis
 * unit at the left edge of the plot and `scale` is pixels per axis unit. Used when a view is too zoomed out for
 * one chip per step, so a 100,000-step session is a density strip, not a smear of overpainted rectangles.
 */
export function binColumns(
  steps: readonly TraceStep[],
  order: readonly number[],
  axis: TimelineAxis,
  from: number,
  to: number,
  unit0: number,
  scale: number,
  cols: number,
  minPx: number
): ColumnBins {
  const count = new Uint32Array(TRACK_COUNT * cols)
  const kind = new Uint8Array(TRACK_COUNT * cols)
  const failed = new Uint16Array(TRACK_COUNT * cols)
  const asked = new Uint8Array(TRACK_COUNT * cols)
  const byKind = new Map<number, Uint16Array>()
  const max = new Array<number>(TRACK_COUNT).fill(0)
  const laneIndex: Record<TrackId, number> = { files: 0, tools: 1, skills: 2, input: 3 }

  for (let p = Math.max(0, from); p <= to && p < order.length; p++) {
    if (axis.width[p] * scale >= minPx) continue
    const col = Math.floor((axis.left[p] - unit0) * scale)
    if (col < 0 || col >= cols) continue
    const step = steps[order[p]]
    const at = laneIndex[trackOf(step)] * cols + col
    const c = ++count[at]
    const lane = (at / cols) | 0
    if (c > max[lane]) max[lane] = c
    if (step.status === 'failed') failed[at]++
    if (isQuestion(step)) asked[at] = 1
    let kinds = byKind.get(at)
    if (!kinds) byKind.set(at, (kinds = new Uint16Array(KIND_LIST.length)))
    kinds[KIND_CODE.get(step.kind) ?? KIND_LIST.length - 1]++
  }
  for (const [at, kinds] of byKind) {
    let best = 0
    for (let k = 1; k < kinds.length; k++) if (kinds[k] > kinds[best]) best = k
    kind[at] = best
  }
  return { cols, count, kind, failed, asked, max, kinds: KIND_LIST }
}
