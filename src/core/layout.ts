// Where each step stands in the paper scene. Shared time axis (x), one lane per directory (z), one front lane for
// everything that is not a file touch. Lanes never claim that a command "belongs" to a folder.
import { dirname } from './paths'
import type { TraceStep } from './types'

export const X_STEP = 2.0
export const LANE_PITCH = 3.1
export const LANE_RISE = 0.36
export const MAX_DIR_LANES = 5

export type LaneHue = 'sand' | 'lavender' | 'cornflower' | 'sage' | 'rose' | 'butter'

export interface LaneInfo {
  id: string
  label: string
  kind: 'session' | 'dir' | 'other'
  hue: LaneHue
  z: number
  /** Ground height of the lane. Lanes further back stand higher, like terraces. */
  y: number
  count: number
}

export interface SceneLayout {
  lanes: LaneInfo[]
  /** Step index for each visible position. */
  order: number[]
  x: Float32Array
  y: Float32Array
  z: Float32Array
  lane: Uint8Array
  minX: number
  maxX: number
  minZ: number
  maxZ: number
}

const DIR_HUES: LaneHue[] = ['lavender', 'cornflower', 'sage', 'rose', 'butter']
const FILE_KINDS = new Set(['read', 'edit'])

export function laneLabel(dir: string): string {
  if (!dir || dir === '.') return 'root'
  const parts = dir.split('/').filter(Boolean)
  return parts.slice(-2).join('/') || dir
}

function spacing(step: TraceStep): number {
  if (step.kind === 'quiet') return X_STEP * 0.8
  if (step.kind === 'input' && step.op === 'question') return X_STEP * 1.15
  return X_STEP
}

export function buildLayout(steps: readonly TraceStep[], order: readonly number[], maxDirLanes = MAX_DIR_LANES): SceneLayout {
  const dirOf = (s: TraceStep): string | undefined => (FILE_KINDS.has(s.kind) && s.primaryPath ? dirname(s.primaryPath) : undefined)

  const counts = new Map<string, { count: number; first: number }>()
  order.forEach((index, pos) => {
    const dir = dirOf(steps[index])
    if (dir === undefined) return
    const hit = counts.get(dir)
    if (hit) hit.count++
    else counts.set(dir, { count: 1, first: pos })
  })

  const keep = [...counts.entries()]
    .sort((a, b) => b[1].count - a[1].count || a[1].first - b[1].first)
    .slice(0, maxDirLanes)
    .sort((a, b) => a[1].first - b[1].first)
    .map(([dir]) => dir)
  const hasOverflow = counts.size > keep.length

  const lanes: LaneInfo[] = [{ id: 'session', label: 'Session', kind: 'session', hue: 'sand', z: 0, y: 0, count: 0 }]
  const laneOfDir = new Map<string, number>()
  keep.forEach((dir, i) => {
    laneOfDir.set(dir, lanes.length)
    lanes.push({ id: `dir:${dir}`, label: laneLabel(dir), kind: 'dir', hue: DIR_HUES[i % DIR_HUES.length], z: 0, y: 0, count: 0 })
  })
  const overflowLane = hasOverflow ? lanes.length : -1
  if (hasOverflow) lanes.push({ id: 'other-folders', label: 'other folders', kind: 'other', hue: 'sand', z: 0, y: 0, count: 0 })
  lanes.forEach((lane, i) => {
    lane.z = i === 0 ? 0 : -i * LANE_PITCH
    lane.y = i * LANE_RISE
  })

  const n = order.length
  const x = new Float32Array(n)
  const y = new Float32Array(n)
  const z = new Float32Array(n)
  const laneIdx = new Uint8Array(n)
  let cursor = 0
  for (let pos = 0; pos < n; pos++) {
    const step = steps[order[pos]]
    const dir = dirOf(step)
    const lane = dir === undefined ? 0 : (laneOfDir.get(dir) ?? overflowLane)
    if (pos > 0) cursor += (spacing(steps[order[pos - 1]]) + spacing(step)) / 2
    x[pos] = cursor
    z[pos] = lanes[lane].z
    y[pos] = lanes[lane].y
    laneIdx[pos] = lane
    lanes[lane].count++
  }

  const maxZ = 0
  const minZ = lanes[lanes.length - 1].z
  return { lanes, order: [...order], x, y, z, lane: laneIdx, minX: 0, maxX: n > 0 ? x[n - 1] : 0, minZ, maxZ }
}
