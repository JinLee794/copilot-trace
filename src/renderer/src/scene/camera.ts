// Pure geometry for the paper world: where the head is on its flight path, and where the camera should stand. Kept free
// of three.js so it can be unit-tested and reused by the list/timeline views.
import { LANE_PITCH, LANE_RISE, X_STEP, type SceneLayout } from '@core/layout'

export interface Point3 {
  x: number
  y: number
  z: number
}

/** Fixed oblique viewing angle: shallow enough to read upright cards, high enough to show the terraces. */
export const ELEV = (33 * Math.PI) / 180
export const YAW = (10 * Math.PI) / 180

export const CARD_W = 1.6
export const CARD_H = 2.1
/** A lane's paper runs from `z + LANE_HALF_FRONT` back to the front edge of the next lane (one pitch deeper). */
export const LANE_HALF_FRONT = 1.2
export const LANE_HALF_BACK = LANE_PITCH - LANE_HALF_FRONT
export const AVATAR_SIZE = 1.9
export const AVATAR_HOVER = 2.9
/** The stripes and route run in front of the cards, so the beads read as a path under them. */
export const PATH_DZ = 0.72
export const PATH_DY = 0.05
export const CARD_DZ = -0.2

export const MIN_ZOOM = 14
export const MAX_ZOOM = 160

const smooth = (t: number): number => t * t * (3 - 2 * t)

/**
 * Point on the flight path at fractional position `u`. Progress along the time axis is even; height and depth ease
 * between steps, so the head settles over each card and drifts across terraces in between.
 */
export function pointAt(layout: SceneLayout, u: number, out: Point3 = { x: 0, y: 0, z: 0 }): Point3 {
  const n = layout.order.length
  if (n === 0) {
    out.x = out.y = out.z = 0
    return out
  }
  if (n === 1) {
    out.x = layout.x[0]
    out.y = layout.y[0]
    out.z = layout.z[0]
    return out
  }
  const c = Math.min(Math.max(u, 0), n - 1)
  const i = Math.min(n - 2, Math.floor(c))
  const f = c - i
  const s = smooth(f)
  out.x = layout.x[i] + (layout.x[i + 1] - layout.x[i]) * f
  out.y = layout.y[i] + (layout.y[i + 1] - layout.y[i]) * s
  out.z = layout.z[i] + (layout.z[i + 1] - layout.z[i]) * s
  return out
}

/** Positions whose x lies in [xMin, xMax]; `hi < lo` when there are none. */
export function windowRange(layout: SceneLayout, xMin: number, xMax: number): [number, number] {
  const n = layout.order.length
  if (n === 0) return [0, -1]
  const x = layout.x
  let lo = 0
  let hi = n
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (x[mid] < xMin) lo = mid + 1
    else hi = mid
  }
  const first = lo
  hi = n
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (x[mid] <= xMax) lo = mid + 1
    else hi = mid
  }
  return [first, lo - 1]
}

/** Ground height at depth `z`: lanes step up by LANE_RISE every LANE_PITCH going back. */
export const groundY = (z: number): number => (-z * LANE_RISE) / LANE_PITCH

/** Half the visible span along the time axis, in world units, for a viewport `viewW` pixels wide. */
export const halfSpanX = (viewW: number, zoom: number): number => viewW / 2 / zoom / Math.cos(YAW)

export const clampZoom = (zoom: number): number => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom))

export interface CamGoal extends Point3 {
  zoom: number
}

/** Terraces framed at once in overview, and the steps a page is sized for (plus a margin). Fewer, larger cards read better. */
export const OVERVIEW_LANES = 4
export const OVERVIEW_STEPS = 7

/**
 * First terrace of the overview window. It stays put while the head is on one of the two middle terraces and otherwise
 * moves just far enough to put the head back there, so short trips between neighbouring folders do not shake the frame.
 */
export function laneWindow(first: number, headZ: number, total: number): number {
  const count = Math.min(total, OVERVIEW_LANES)
  const max = total - count
  if (max <= 0) return 0
  const lane = Math.min(total - 1, Math.max(0, Math.round(-headZ / LANE_PITCH)))
  let a = Math.min(Math.max(first, 0), max)
  if (lane < a + 1) a = lane - 1
  else if (lane > a + count - 2) a = lane - (count - 2)
  return Math.min(Math.max(a, 0), max)
}

/**
 * Overview framing: a page sized for seven steps plus a margin, and up to four terraces starting at `first` (all of them
 * when the session has no more). Returns the zoom (pixels per world unit) and the vertical/depth part of the camera
 * target; the horizontal part pages with the playhead.
 */
export function overviewFrame(viewW: number, viewH: number, layout: SceneLayout, first = 0): { zoom: number; y: number; z: number } {
  const total = layout.lanes.length
  const count = Math.min(total, OVERVIEW_LANES)
  const a = Math.min(Math.max(first, 0), total - count)
  const b = a + count - 1
  const frontZ = layout.lanes[a].z + LANE_HALF_FRONT
  const backZ = layout.lanes[b].z - LANE_HALF_BACK
  const depth = frontZ - backZ
  const rise = (b - a) * LANE_RISE
  const stack = depth * Math.sin(ELEV) + (rise + CARD_H + AVATAR_SIZE) * Math.cos(ELEV) + 1.2
  const across = OVERVIEW_STEPS * X_STEP + 4
  const zoom = clampZoom(Math.min(viewW / across, viewH / stack))
  const z = (frontZ + backZ) / 2
  return { zoom, z, y: groundY(z) + 1.3 }
}

/** Follow framing: roughly five steps across, centred on the lane the head is flying over. */
export const followZoom = (viewW: number): number => clampZoom(viewW / (5 * X_STEP))

/** Overview paging thresholds, as fractions of the page width counted from its left edge. */
const PAGE_FORWARD_AT = 0.8
const PAGE_BACK_AT = 0.07
const LAND_AFTER_FORWARD = 0.2
const LAND_AFTER_BACK = 0.6

/** Camera x that puts the head `at` of the way across a page that is `2 * half` wide. */
const pageWith = (headX: number, half: number, at: number): number => headX - 2 * half * at + half

/** Where the very first page puts the head: a fifth in, so the path ahead is in view. */
export const firstPage = (headX: number, half: number): number => pageWith(headX, half, LAND_AFTER_FORWARD)

/**
 * Overview paging. The camera holds still while the head moves across the page and flips to a new page when the head
 * nears the right edge (or has been scrubbed out of view to the left). The two landing spots sit well inside the two
 * thresholds, so a flip is never undone by the next step. Returns the new camera x goal.
 */
export function pageGoal(goalX: number, headX: number, half: number): number {
  const f = (headX - (goalX - half)) / (2 * half)
  if (f > PAGE_FORWARD_AT) return pageWith(headX, half, LAND_AFTER_FORWARD)
  if (f < PAGE_BACK_AT) return pageWith(headX, half, LAND_AFTER_BACK)
  return goalX
}

/** Frame-rate independent exponential smoothing. `lambda` is 1/seconds. */
export function damp(current: number, target: number, lambda: number, dtSeconds: number): number {
  return current + (target - current) * (1 - Math.exp(-lambda * dtSeconds))
}

/** Camera position for a target: look down the fixed oblique direction from `distance` away. */
export function cameraOffset(distance = 80): Point3 {
  return { x: Math.sin(YAW) * Math.cos(ELEV) * distance, y: Math.sin(ELEV) * distance, z: Math.cos(YAW) * Math.cos(ELEV) * distance }
}

/** Horizontal screen coordinate (in world units) of a point relative to the camera target. */
export const screenX = (p: Point3, target: Point3): number => (p.x - target.x) * Math.cos(YAW) - (p.z - target.z) * Math.sin(YAW)

/** World x at which something at depth `z` appears `sx` world units from the screen centre. */
export const worldXAtScreen = (sx: number, z: number, target: Point3): number => target.x + (sx + (z - target.z) * Math.sin(YAW)) / Math.cos(YAW)

/** Where the route (and the head's ground shadow) is at fractional position `u`. */
export function pathPoint(layout: SceneLayout, u: number, out: Point3 = { x: 0, y: 0, z: 0 }): Point3 {
  pointAt(layout, u, out)
  out.y += PATH_DY
  out.z += PATH_DZ
  return out
}

export type RigMode = 'overview' | 'follow' | 'inspect'

export interface RigInput {
  mode: RigMode
  /** Ground point under the head. */
  head: Point3
  layout: SceneLayout
  viewW: number
  viewH: number
  /** Jump straight to the goal (reduced motion, first frame). */
  snap: boolean
}

const SETTLE = 0.004

/**
 * The camera's state and its three framings. Overview pages with the head, follow tracks it, inspect is driven by the
 * user's drag and wheel. Movement is exponentially damped so that frame rate does not change how it feels.
 */
export class CameraRig {
  x = 0
  y = 0
  z = 0
  zoom = 40
  private pageX = 0
  private firstLane = 0
  private ready = false

  /** Forget the framing (new session or layout): the next step starts from the goal. */
  reset(): void {
    this.ready = false
    this.firstLane = 0
  }

  /** Advances toward the goal for `mode`; returns true while the camera is still moving. */
  step(dtSeconds: number, input: RigInput): boolean {
    const { mode, head, layout, viewW, viewH } = input
    if (mode === 'inspect' && this.ready) return false
    let goal: CamGoal
    let lambdaX = 5
    if (mode === 'follow') {
      goal = { x: head.x, y: head.y + 1.7, z: head.z - 0.3, zoom: followZoom(viewW) }
      lambdaX = 9
    } else {
      this.firstLane = laneWindow(this.firstLane, head.z, layout.lanes.length)
      const frame = overviewFrame(viewW, viewH, layout, this.firstLane)
      const half = halfSpanX(viewW, frame.zoom)
      // Judge the head by where it lands on screen: deeper lanes are shifted sideways by the camera yaw.
      const eff = head.x - (head.z - frame.z) * Math.tan(YAW)
      this.pageX = this.ready ? pageGoal(this.pageX, eff, half) : firstPage(eff, half)
      goal = { x: this.pageX, y: frame.y, z: frame.z, zoom: frame.zoom }
    }
    if (!this.ready || input.snap) {
      this.x = goal.x
      this.y = goal.y
      this.z = goal.z
      this.zoom = goal.zoom
      this.ready = true
      return false
    }
    this.x = damp(this.x, goal.x, lambdaX, dtSeconds)
    this.y = damp(this.y, goal.y, 5, dtSeconds)
    this.z = damp(this.z, goal.z, 5, dtSeconds)
    this.zoom = damp(this.zoom, goal.zoom, 5.5, dtSeconds)
    return (
      Math.abs(goal.x - this.x) > SETTLE ||
      Math.abs(goal.y - this.y) > SETTLE ||
      Math.abs(goal.z - this.z) > SETTLE ||
      Math.abs(goal.zoom - this.zoom) > SETTLE * 20
    )
  }

  /** Drag in inspect mode: the paper follows the pointer. */
  panBy(dxPx: number, dyPx: number, layout: SceneLayout): void {
    const cosYaw = Math.cos(YAW)
    this.x -= dxPx / (this.zoom * cosYaw)
    // Screen-up per unit of depth on the terraces (ground rises as it recedes).
    const perDepth = cosYaw * Math.sin(ELEV) + (LANE_RISE / LANE_PITCH) * Math.cos(ELEV)
    this.z -= dyPx / this.zoom / perDepth
    this.clampTo(layout)
  }

  zoomBy(factor: number, layout: SceneLayout): void {
    this.zoom = clampZoom(this.zoom * factor)
    this.clampTo(layout)
  }

  /** Move along the time axis (wheel / trackpad scroll) by screen pixels. */
  scrollBy(dxPx: number, layout: SceneLayout): void {
    this.x += dxPx / (this.zoom * Math.cos(YAW))
    this.clampTo(layout)
  }

  private clampTo(layout: SceneLayout): void {
    const lanes = layout.lanes
    const backZ = lanes[lanes.length - 1].z - LANE_HALF_BACK
    this.x = Math.min(layout.maxX + 8, Math.max(layout.minX - 8, this.x))
    this.z = Math.min(LANE_HALF_FRONT + 1, Math.max(backZ, this.z))
    this.y = groundY(this.z) + 1.3
  }
}
