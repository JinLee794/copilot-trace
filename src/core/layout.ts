// Where each step stands in the paper scene. Shared time axis (x), one lane per directory (z), one front lane for
// everything that is not a file touch. Lanes never claim that a command "belongs" to a folder. Within a lane, steps that
// happened close together share a paper island; island heights are a fixed decorative rhythm and carry no meaning.
import { dirname } from './paths'
import type { TraceStep } from './types'

export const X_STEP = 2.0
export const LANE_PITCH = 3.1
export const LANE_RISE = 0.36
export const MAX_DIR_LANES = 5
/** Consecutive steps of one lane share a paper island while they are at most this far apart in x. */
export const ISLAND_REACH = X_STEP * 3.2
/** Lane beds sit this far below the islands that stand on them. */
export const BED_DROP = 0.34
/** How far an island reaches past its first and last card. */
export const ISLAND_PAD = 0.95
/** Smallest gap between two islands that are bridged, so their edges never merge. */
const BRIDGE_GAP = 0.36
/**
 * Island heights above the lane, cycled per lane. Decorative rhythm only: a taller island means nothing about the steps on it.
 * Adjacent values always differ, so neighbouring islands of one run read as separate ledges.
 */
const LIFTS = [0, 0.16, 0.07, 0.24, 0.04, 0.19]

export type LaneHue = 'sand' | 'lavender' | 'cornflower' | 'sage'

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

/** A paper platform: a short run of one lane's steps that happened close together in time. */
export interface Island {
  lane: number
  /** First and last position on the island. */
  from: number
  to: number
  x0: number
  x1: number
  /** Height of the island's top surface. */
  y: number
  /** Island this one is bridged to: the next island of the same run of nearby steps, split only for rhythm. -1 for none. */
  bridgeTo: number
}

export interface SceneLayout {
  lanes: LaneInfo[]
  /** Islands sorted by their first position. */
  islands: Island[]
  /** Island index for each visible position. */
  island: Int32Array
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

const DIR_HUES: LaneHue[] = ['lavender', 'cornflower', 'sage']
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
  const islandIdx = new Int32Array(n)
  const islands: Island[] = []
  const members: number[] = []
  const capacity: number[] = []
  const open = new Int32Array(lanes.length).fill(-1)
  const made = new Int32Array(lanes.length)
  const startIsland = (lane: number, pos: number, previous: number): number => {
    const k = made[lane]++
    const id = islands.length
    islands.push({ lane, from: pos, to: pos, x0: 0, x1: 0, y: lanes[lane].y + LIFTS[(lane * 2 + k) % LIFTS.length], bridgeTo: -1 })
    members.push(1)
    capacity.push(3 + ((lane * 5 + k * 2) % 3))
    if (previous >= 0) islands[previous].bridgeTo = id
    open[lane] = id
    return id
  }

  let cursor = 0
  for (let pos = 0; pos < n; pos++) {
    const step = steps[order[pos]]
    const dir = dirOf(step)
    const lane = dir === undefined ? 0 : (laneOfDir.get(dir) ?? overflowLane)
    if (pos > 0) cursor += (spacing(steps[order[pos - 1]]) + spacing(step)) / 2
    x[pos] = cursor
    z[pos] = lanes[lane].z
    laneIdx[pos] = lane
    lanes[lane].count++

    const current = open[lane]
    let id: number
    if (current < 0 || cursor - x[islands[current].to] > ISLAND_REACH) id = startIsland(lane, pos, -1)
    else if (members[current] >= capacity[current]) id = startIsland(lane, pos, current)
    else {
      id = current
      islands[id].to = pos
      members[id]++
    }
    islandIdx[pos] = id
    y[pos] = islands[id].y
  }

  for (const island of islands) {
    island.x0 = x[island.from] - ISLAND_PAD
    island.x1 = x[island.to] + ISLAND_PAD
  }
  for (const island of islands) {
    if (island.bridgeTo < 0) continue
    const after = islands[island.bridgeTo]
    const mid = (x[island.to] + x[after.from]) / 2
    island.x1 = Math.min(island.x1, mid - BRIDGE_GAP / 2)
    after.x0 = Math.max(after.x0, mid + BRIDGE_GAP / 2)
  }

  const maxZ = 0
  const minZ = lanes[lanes.length - 1].z
  return { lanes, islands, island: islandIdx, order: [...order], x, y, z, lane: laneIdx, minX: 0, maxX: n > 0 ? x[n - 1] : 0, minZ, maxZ }
}

