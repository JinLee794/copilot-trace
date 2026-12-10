// Tests for the pure camera maths: where the head is on its path, when the overview pages, and which terraces it frames.
import { describe, expect, it } from 'vitest'
import { buildLayout, LANE_PITCH, type SceneLayout } from '@core/layout'
import {
  CameraRig,
  CARD_W,
  LANE_HALF_BACK,
  LANE_HALF_FRONT,
  MAX_ZOOM,
  MIN_ZOOM,
  OVERVIEW_LANES,
  PATH_DY,
  PATH_DZ,
  damp,
  firstPage,
  followZoom,
  laneWindow,
  overviewFrame,
  pageGoal,
  pathPoint,
  pointAt,
  screenX,
  windowRange,
  worldXAtScreen,
  type RigInput,
  type RigMode
} from '../src/renderer/src/scene/camera'
import { importLog, LogBuilder } from './helpers'

/** One step per entry: a folder name is a file read in that folder, null is a command (which stands in the Session lane). */
function layoutOf(dirs: Array<string | null>): SceneLayout {
  const log = new LogBuilder().start()
  dirs.forEach((dir, i) => {
    if (dir === null) log.tool(`c${i}`, 'bash', { command: `npm run step${i}` }, { text: 'ok', exitCode: 0 })
    else log.tool(`c${i}`, 'view', { path: `/workspace/acme-portal/${dir}/file${i}.ts` }, { text: 'x' })
  })
  const steps = importLog(log, { cwd: '/workspace/acme-portal' }).steps
  // The importer adds a "Session started" step first; leave it out so positions match the entries above.
  const order = steps.flatMap((s, i) => (s.op === 'start' ? [] : [i]))
  return buildLayout(steps, order)
}

/** Session + five folders + the "other folders" overflow terrace: more than the overview frames at once. */
const TALL = layoutOf([null, 'a', 'b', 'c', 'd', 'e', 'f', 'a', 'b', 'c', 'd', 'e', null])
const SHORT = layoutOf([null, 'a', 'b', 'a'])

describe('windowRange', () => {
  const layout = layoutOf([null, 'a', 'a', 'b', 'b', null])

  it('returns the inclusive range of positions whose x lies in the window', () => {
    const x = layout.x
    expect(windowRange(layout, x[1], x[3])).toEqual([1, 3])
    expect(windowRange(layout, x[1] + 0.01, x[3] - 0.01)).toEqual([2, 2])
  })

  it('is empty (hi < lo) when nothing is in view and for an empty layout', () => {
    const [lo, hi] = windowRange(layout, layout.maxX + 5, layout.maxX + 9)
    expect(hi).toBeLessThan(lo)
    expect(windowRange(buildLayout([], []), 0, 10)).toEqual([0, -1])
  })
})

describe('pointAt and pathPoint', () => {
  const layout = layoutOf([null, 'a', 'b', null])

  it('lands exactly on a step at whole positions and clamps outside the path', () => {
    for (let i = 0; i < layout.order.length; i++) {
      const p = pointAt(layout, i)
      expect([p.x, p.y, p.z]).toEqual([layout.x[i], layout.y[i], layout.z[i]])
    }
    const last = layout.order.length - 1
    expect(pointAt(layout, -3).x).toBe(layout.x[0])
    expect(pointAt(layout, 99).x).toBe(layout.x[last])
  })

  it('moves evenly along time but eases between terraces', () => {
    const mid = pointAt(layout, 0.5)
    expect(mid.x).toBeCloseTo((layout.x[0] + layout.x[1]) / 2)
    expect(mid.z).toBeCloseTo((layout.z[0] + layout.z[1]) / 2)
    const early = pointAt(layout, 0.25)
    expect(early.x).toBeCloseTo(layout.x[0] + (layout.x[1] - layout.x[0]) * 0.25)
    const linearZ = layout.z[0] + (layout.z[1] - layout.z[0]) * 0.25
    expect(Math.abs(early.z - layout.z[0])).toBeLessThan(Math.abs(linearZ - layout.z[0]))
  })

  it('stays put for a single step and at the origin for no steps', () => {
    const one = layoutOf(['a'])
    expect(pointAt(one, 0.7)).toEqual({ x: one.x[0], y: one.y[0], z: one.z[0] })
    expect(pointAt(buildLayout([], []), 3)).toEqual({ x: 0, y: 0, z: 0 })
  })

  it('draws the ribbon a little above and in front of the head path', () => {
    const p = pointAt(layout, 1.3)
    const r = pathPoint(layout, 1.3)
    expect(r.x).toBeCloseTo(p.x)
    expect(r.y).toBeCloseTo(p.y + PATH_DY)
    expect(r.z).toBeCloseTo(p.z + PATH_DZ)
  })
})

describe('pageGoal', () => {
  const half = 7

  it('holds still while the head is inside the page', () => {
    expect(pageGoal(0, 0, half)).toBe(0)
    expect(pageGoal(0, 4, half)).toBe(0)
    expect(pageGoal(0, -5.9, half)).toBe(0)
  })

  it('flips forward so the head lands a fifth in from the left, and is then stable', () => {
    const next = pageGoal(0, 6, half)
    expect(next).toBeGreaterThan(0)
    expect((6 - (next - half)) / (2 * half)).toBeCloseTo(0.2)
    expect(pageGoal(next, 6, half)).toBe(next)
  })

  it('flips back when the head is at or past the left edge, landing it well short of the forward threshold', () => {
    const next = pageGoal(0, -7.5, half)
    expect(next).toBeLessThan(0)
    expect((-7.5 - (next - half)) / (2 * half)).toBeCloseTo(0.6)
    expect(pageGoal(next, -7.5, half)).toBe(next)
    // One step on from the landing spot must not flip the page straight back.
    expect(pageGoal(next, -7.5 + 2, half)).toBe(next)
  })

  it('puts the head a fifth in on the very first page too', () => {
    expect((3 - (firstPage(3, half) - half)) / (2 * half)).toBeCloseTo(0.2)
  })
})

describe('laneWindow', () => {
  const z = (lane: number): number => -lane * LANE_PITCH

  it('frames everything when there are no more terraces than the window', () => {
    expect(laneWindow(0, z(2), 3)).toBe(0)
    expect(laneWindow(0, z(3), OVERVIEW_LANES)).toBe(0)
  })

  it('keeps the window while the head stays on its two middle terraces', () => {
    expect(laneWindow(0, z(1), 7)).toBe(0)
    expect(laneWindow(0, z(2), 7)).toBe(0)
    expect(laneWindow(2, z(3), 7)).toBe(2)
  })

  it('moves only as far as needed to bring the head back to a middle terrace', () => {
    expect(laneWindow(0, z(3), 7)).toBe(1)
    expect(laneWindow(0, z(6), 7)).toBe(3)
    expect(laneWindow(3, z(3), 7)).toBe(2)
    expect(laneWindow(3, z(0), 7)).toBe(0)
  })

  it('never leaves the valid range, even for a head outside the terraces', () => {
    expect(laneWindow(0, z(40), 7)).toBe(3)
    expect(laneWindow(5, -z(5), 7)).toBe(0)
    expect(laneWindow(99, z(2), 7)).toBe(1)
  })
})

describe('overviewFrame', () => {
  const W = 780
  const H = 570

  it('frames a window of terraces so that the cards stay readable on a tall session', () => {
    expect(TALL.lanes.length).toBeGreaterThan(OVERVIEW_LANES)
    expect(overviewFrame(W, H, TALL).zoom * CARD_W).toBeGreaterThanOrEqual(60)
  })

  it('frames every terrace when the session has no more than the window', () => {
    expect(SHORT.lanes.length).toBeLessThanOrEqual(OVERVIEW_LANES)
    const f = overviewFrame(W, H, SHORT)
    const frontZ = SHORT.lanes[0].z + LANE_HALF_FRONT
    const backZ = SHORT.lanes[SHORT.lanes.length - 1].z - LANE_HALF_BACK
    expect(f.z).toBeCloseTo((frontZ + backZ) / 2)
  })

  it('moves the target back and up with the window without changing the zoom', () => {
    const a = overviewFrame(W, H, TALL, 0)
    const b = overviewFrame(W, H, TALL, 3)
    expect(b.z).toBeLessThan(a.z)
    expect(b.y).toBeGreaterThan(a.y)
    expect(b.zoom).toBeCloseTo(a.zoom)
  })

  it('keeps the zoom inside its limits', () => {
    expect(overviewFrame(90, 90, TALL).zoom).toBe(MIN_ZOOM)
    expect(overviewFrame(6000, 6000, SHORT).zoom).toBe(MAX_ZOOM)
  })
})

describe('camera transforms', () => {
  it('damping does not depend on the frame rate', () => {
    let fast = 0
    for (let i = 0; i < 60; i++) fast = damp(fast, 10, 5, 1 / 60)
    expect(fast).toBeCloseTo(damp(0, 10, 5, 1), 6)
    expect(damp(3, 3, 5, 0.1)).toBe(3)
  })

  it('maps world to screen and back for any depth', () => {
    const target = { x: 12, y: 1, z: -6 }
    for (const depth of [0, -3.1, -9.3]) {
      const x = worldXAtScreen(2.5, depth, target)
      expect(screenX({ x, y: 0, z: depth }, target)).toBeCloseTo(2.5)
    }
  })
})

describe('CameraRig', () => {
  const W = 780
  const H = 570
  const input = (mode: RigMode, pos: number, snap = false): RigInput => ({ mode, head: pointAt(TALL, pos), layout: TALL, viewW: W, viewH: H, snap })
  const lastPos = TALL.order.length - 1

  it('starts on its goal instead of gliding in from nowhere', () => {
    const rig = new CameraRig()
    expect(rig.step(1 / 60, input('overview', 0))).toBe(false)
    const frame = overviewFrame(W, H, TALL, 0)
    expect(rig.zoom).toBeCloseTo(frame.zoom)
    expect(rig.z).toBeCloseTo(frame.z)
    expect(rig.y).toBeCloseTo(frame.y)
  })

  it('follow glides to the head and settles there', () => {
    const rig = new CameraRig()
    rig.step(1 / 60, input('overview', 0))
    const target = pointAt(TALL, 4)
    let moving = true
    let frames = 0
    while (moving && frames < 900) {
      moving = rig.step(1 / 60, input('follow', 4))
      frames++
    }
    expect(moving).toBe(false)
    expect(frames).toBeGreaterThan(1)
    expect(rig.x).toBeCloseTo(target.x, 1)
    expect(rig.zoom).toBeCloseTo(followZoom(W), 0)
  })

  it('snaps straight to the goal when asked to, as reduced motion does', () => {
    const rig = new CameraRig()
    rig.step(1 / 60, input('overview', 0))
    expect(rig.step(1 / 60, input('follow', 6, true))).toBe(false)
    expect(rig.x).toBeCloseTo(pointAt(TALL, 6).x)
    expect(rig.zoom).toBeCloseTo(followZoom(W))
  })

  it('inspect leaves the camera wherever the user put it', () => {
    const rig = new CameraRig()
    rig.step(1 / 60, input('overview', 0))
    rig.panBy(-300, 0, TALL)
    const { x, y, z, zoom } = rig
    expect(rig.step(1 / 60, input('inspect', lastPos))).toBe(false)
    expect([rig.x, rig.y, rig.z, rig.zoom]).toEqual([x, y, z, zoom])
  })

  it('overview moves its window of terraces with the head and starts over on reset', () => {
    const rig = new CameraRig()
    const deepest = TALL.order.findIndex((_, p) => TALL.lane[p] === TALL.lanes.length - 1)
    expect(deepest).toBeGreaterThan(0)
    rig.step(1 / 60, input('overview', 0, true))
    rig.step(1 / 60, input('overview', deepest, true))
    expect(rig.z).toBeCloseTo(overviewFrame(W, H, TALL, TALL.lanes.length - OVERVIEW_LANES).z)
    rig.reset()
    rig.step(1 / 60, input('overview', 0))
    expect(rig.z).toBeCloseTo(overviewFrame(W, H, TALL, 0).z)
  })

  it('keeps dragging and zooming inside the scene', () => {
    const rig = new CameraRig()
    rig.step(1 / 60, input('overview', 0))
    rig.panBy(1e6, 1e6, TALL)
    expect(rig.x).toBe(TALL.minX - 8)
    expect(rig.z).toBe(TALL.lanes[TALL.lanes.length - 1].z - LANE_HALF_BACK)
    rig.panBy(-1e6, -1e6, TALL)
    expect(rig.x).toBe(TALL.maxX + 8)
    expect(rig.z).toBe(LANE_HALF_FRONT + 1)
    rig.zoomBy(1e9, TALL)
    expect(rig.zoom).toBe(MAX_ZOOM)
    rig.zoomBy(1e-9, TALL)
    expect(rig.zoom).toBe(MIN_ZOOM)
  })
})
