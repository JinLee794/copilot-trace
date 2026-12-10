// Horizontal axis for the bottom timeline. Real sessions are bursts of activity separated by long silences, so a linear
// clock would squeeze every burst into a few pixels. This axis is sequence-based: each step gets a width that grows
// with its recorded duration, short gaps are drawn as narrow gaps, and gaps over BREAK_MS collapse to a marked break.
import type { TraceStep } from './types'

export const BREAK_MS = 30_000
const BREAK_WIDTH = 1.1

export interface AxisBreak {
  /** Position (in visible order) of the first step after the break. */
  pos: number
  ms: number
}

export interface TimelineAxis {
  left: Float32Array
  width: Float32Array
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
  const left = new Float32Array(n)
  const width = new Float32Array(n)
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
