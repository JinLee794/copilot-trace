// The WebGL view. One React-Three-Fiber canvas, one frame driver. Everything that moves — camera, cards, head, lane tabs —
// is updated from a single useFrame callback, and the canvas only renders on demand: an idle scene costs no frames.
import { Canvas, useFrame, useThree } from '@react-three/fiber'
import { useEffect, useRef, useState, type ReactElement, type RefObject } from 'react'
import { Vector3, type OrthographicCamera } from 'three'
import { formatOffset } from '@core/format'
import { isQuestion } from '@core/playback'
import { BED_DROP, type SceneLayout } from '@core/layout'
import type { TraceStep } from '@core/types'
import { setCameraMode } from '../actions'
import type { Derived } from '../derived'
import { KIND_LABEL, STATUS_LABEL } from '../labels'
import { playhead, seekPos, subscribePlayhead } from '../playhead'
import { minFrameGapMs, useRenderPolicy } from '../renderPolicy'
import { getState, reducedMotion, useTrace } from '../store'
import { AVATAR_HOVER, CameraRig, cameraOffset, halfSpanX, LANE_HALF_FRONT, pathPoint, worldXAtScreen, type Point3 } from './camera'
import type { Mood } from './paint'
import { PaperWorld, type WorldFrame } from './World'

const OFFSET = cameraOffset(80)
const DRAG_THRESHOLD = 5

function moodAt(steps: readonly TraceStep[], layout: SceneLayout, u: number, playing: boolean): Mood {
  const n = layout.order.length
  if (n === 0) return 'idle'
  const pos = Math.min(n - 1, Math.max(0, Math.round(u)))
  const step = steps[layout.order[pos]]
  if (!step) return 'idle'
  if (!playing && isQuestion(step)) return 'wait'
  if (step.status === 'failed') return 'error'
  if (!playing && n > 1 && pos === n - 1) return 'done'
  return 'idle'
}

/** Window-level read-only counters that the end-to-end checks and the optional performance readout use. */
function probe(): Record<string, unknown> {
  return (window.__trace ??= {})
}

export function webglAvailable(): boolean {
  try {
    const canvas = document.createElement('canvas')
    const gl = canvas.getContext('webgl2') ?? canvas.getContext('webgl')
    if (!gl) return false
    gl.getExtension('WEBGL_lose_context')?.loseContext()
    return true
  } catch {
    return false
  }
}

interface SceneProps {
  derived: Derived
  tabs: RefObject<(HTMLElement | null)[]>
  stage: RefObject<HTMLElement | null>
  tip: RefObject<HTMLElement | null>
  onHover: (pos: number) => void
  onContextLost: (lost: boolean) => void
}

function Scene({ derived, tabs, stage, tip, onHover, onContextLost }: SceneProps): ReactElement {
  const gl = useThree((s) => s.gl)
  const camera = useThree((s) => s.camera) as OrthographicCamera
  const scene = useThree((s) => s.scene)
  const invalidate = useThree((s) => s.invalidate)
  const [world] = useState(() => new PaperWorld())
  const [rig] = useState(() => new CameraRig())

  const hover = useRef(-1)
  const hoverCallback = useRef(onHover)
  hoverCallback.current = onHover
  const lostCallback = useRef(onContextLost)
  lostCallback.current = onContextLost

  // Scratch state for the driver; nothing here is allocated per frame.
  const driver = useRef({
    head: { x: 0, y: 0, z: 0 } as Point3,
    projected: new Vector3(),
    frame: { u: 0, camX: 0, half: 10, camera, now: 0, reduced: false, playing: false, selectedPos: -1, hoverPos: -1, focusPos: 0, mood: 'idle' } as WorldFrame,
    width: 0,
    height: 0,
    frames: 0,
    lastAt: 0,
    interval: 0,
    cost: 0,
    parallax: Number.NaN,
    tabShown: [] as boolean[],
    headOff: '',
    /** A follow-up frame waiting out the frame-rate cap. */
    capTimer: 0
  })

  // A scene that is gone must not leave its counters behind: a new scene counts its frames from 1, so stale numbers would read as a stall.
  useEffect(
    () => () => {
      world.dispose()
      delete probe().perf
      if (driver.current.capTimer) window.clearTimeout(driver.current.capTimer)
    },
    [world]
  )

  // Coming back from a hidden panel: the canvas drew nothing while suspended, so draw the current state once.
  const suspended = useRenderPolicy((p) => p.suspended)
  useEffect(() => {
    if (!suspended) invalidate()
  }, [suspended, invalidate])

  // New data: rebuild the world from the layout this component was handed and forget the old framing.
  useEffect(() => {
    world.setData(derived.steps, derived.layout)
    rig.reset()
    if (hover.current !== -1) {
      hover.current = -1
      hoverCallback.current(-1)
    }
    invalidate()
  }, [world, rig, derived.steps, derived.layout, invalidate])

  // A theme switch repaints the paper in place, on the same textures and materials: nothing is re-parsed or re-allocated.
  const scheme = useTrace((s) => s.scheme)
  useEffect(() => {
    world.applyTheme()
    invalidate()
  }, [world, scheme, invalidate])

  // Anything that can change what is drawn asks for a frame; otherwise the scene sits idle.
  useEffect(() => {
    const unsubscribePlayhead = subscribePlayhead(() => invalidate())
    const unsubscribeStore = useTrace.subscribe((s, prev) => {
      if (s.selected !== prev.selected || s.cameraMode !== prev.cameraMode || s.motion !== prev.motion || s.playing !== prev.playing || s.pos !== prev.pos) invalidate()
    })
    return () => {
      unsubscribePlayhead()
      unsubscribeStore()
    }
  }, [invalidate])

  useEffect(() => {
    const el = gl.domElement
    el.setAttribute('role', 'img')
    el.setAttribute('aria-label', 'Paper diorama of the session. Use the timeline, the event list or the keyboard shortcuts to move through it.')
    const lost = (event: Event): void => {
      event.preventDefault()
      lostCallback.current(true)
    }
    const restored = (): void => {
      lostCallback.current(false)
      invalidate()
    }
    el.addEventListener('webglcontextlost', lost)
    el.addEventListener('webglcontextrestored', restored)
    return () => {
      el.removeEventListener('webglcontextlost', lost)
      el.removeEventListener('webglcontextrestored', restored)
    }
  }, [gl, invalidate])

  // Pointer and wheel: click a card to move the head there, drag to look around, wheel to travel along the time axis.
  useEffect(() => {
    const el = gl.domElement
    let drag: { id: number; startX: number; startY: number; lastX: number; lastY: number; moved: boolean } | null = null
    let pointer: { x: number; y: number } | null = null
    let raf = 0

    const ndc = (clientX: number, clientY: number): [number, number, DOMRect] => {
      const rect = el.getBoundingClientRect()
      return [((clientX - rect.left) / rect.width) * 2 - 1, -(((clientY - rect.top) / rect.height) * 2 - 1), rect]
    }
    const applyCursor = (): void => {
      el.style.cursor = drag?.moved ? 'grabbing' : hover.current >= 0 ? 'pointer' : getState().cameraMode === 'inspect' ? 'grab' : 'default'
    }
    const setHover = (pos: number): void => {
      if (pos === hover.current) return
      hover.current = pos
      hoverCallback.current(pos)
      applyCursor()
      invalidate()
    }
    const hoverFrame = (): void => {
      raf = 0
      if (!pointer || drag) return
      const [x, y, rect] = ndc(pointer.x, pointer.y)
      setHover(world.pick(x, y, camera))
      const tooltip = tip.current
      if (tooltip) tooltip.style.transform = `translate3d(${Math.round(Math.min(pointer.x - rect.left + 16, rect.width - 280))}px, ${Math.round(pointer.y - rect.top + 18)}px, 0)`
    }

    const onDown = (e: PointerEvent): void => {
      if (e.button !== 0) return
      el.setPointerCapture(e.pointerId)
      drag = { id: e.pointerId, startX: e.clientX, startY: e.clientY, lastX: e.clientX, lastY: e.clientY, moved: false }
    }
    const onMove = (e: PointerEvent): void => {
      if (drag && e.pointerId === drag.id) {
        if (!drag.moved && Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) > DRAG_THRESHOLD) {
          drag.moved = true
          setHover(-1)
          if (getState().cameraMode !== 'inspect') setCameraMode('inspect')
          applyCursor()
        }
        if (drag.moved) {
          const layout = world.currentLayout
          if (layout) rig.panBy(e.clientX - drag.lastX, e.clientY - drag.lastY, layout)
          invalidate()
        }
        drag.lastX = e.clientX
        drag.lastY = e.clientY
        return
      }
      pointer = { x: e.clientX, y: e.clientY }
      if (!raf) raf = requestAnimationFrame(hoverFrame)
    }
    const onUp = (e: PointerEvent): void => {
      if (!drag || e.pointerId !== drag.id) return
      const wasClick = !drag.moved && e.type === 'pointerup'
      if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId)
      drag = null
      if (wasClick) {
        const [x, y] = ndc(e.clientX, e.clientY)
        const pos = world.pick(x, y, camera)
        if (pos >= 0) seekPos(pos)
      }
      pointer = { x: e.clientX, y: e.clientY }
      applyCursor()
      if (!raf) raf = requestAnimationFrame(hoverFrame)
    }
    const onLeave = (): void => {
      pointer = null
      if (!drag) setHover(-1)
    }
    const onWheel = (e: WheelEvent): void => {
      const layout = world.currentLayout
      if (!layout) return
      e.preventDefault()
      if (getState().cameraMode !== 'inspect') setCameraMode('inspect')
      if (e.ctrlKey || e.metaKey) rig.zoomBy(Math.exp(-e.deltaY * 0.01), layout)
      else rig.scrollBy(Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY, layout)
      invalidate()
    }

    el.addEventListener('pointerdown', onDown)
    el.addEventListener('pointermove', onMove)
    el.addEventListener('pointerup', onUp)
    el.addEventListener('pointercancel', onUp)
    el.addEventListener('pointerleave', onLeave)
    el.addEventListener('wheel', onWheel, { passive: false })
    const unsubscribe = useTrace.subscribe((s, prev) => {
      if (s.cameraMode !== prev.cameraMode) applyCursor()
    })
    applyCursor()
    return () => {
      el.removeEventListener('pointerdown', onDown)
      el.removeEventListener('pointermove', onMove)
      el.removeEventListener('pointerup', onUp)
      el.removeEventListener('pointercancel', onUp)
      el.removeEventListener('pointerleave', onLeave)
      el.removeEventListener('wheel', onWheel)
      unsubscribe()
      if (raf) cancelAnimationFrame(raf)
    }
  }, [gl, camera, world, rig, invalidate, tip])

  // Test hook: where a step's card is on screen, so end-to-end checks can click real pixels. Read-only.
  useEffect(() => {
    const point = new Vector3()
    const data = probe()
    data.screenOf = (pos: number): { x: number; y: number } | null => {
      const layout = world.currentLayout
      if (!layout || pos < 0 || pos >= layout.order.length) return null
      const rect = gl.domElement.getBoundingClientRect()
      point.set(layout.x[pos], layout.y[pos] + 1.1, layout.z[pos] - 0.2).project(camera)
      return { x: rect.left + (point.x * 0.5 + 0.5) * rect.width, y: rect.top + (-point.y * 0.5 + 0.5) * rect.height }
    }
    return () => {
      delete data.screenOf
    }
  }, [gl, camera, world])

  // The draw counters are only complete once a frame has been drawn, which is after the driver below returns.
  useEffect(() => {
    const previous = scene.onAfterRender
    scene.onAfterRender = (renderer) => {
      const perf = probe().perf as { drawCalls: number; triangles: number; textures: number } | undefined
      if (!perf) return
      perf.drawCalls = renderer.info.render.calls
      perf.triangles = renderer.info.render.triangles
      perf.textures = renderer.info.memory.textures
    }
    return () => {
      scene.onAfterRender = previous
    }
  }, [scene])

  useFrame((state, delta) => {
    const started = performance.now()
    const layout = world.currentLayout
    if (!layout) return
    const d = driver.current
    const store = getState()
    const { size } = state
    const reduced = reducedMotion(store.motion)
    const n = layout.order.length
    const maxU = Math.max(0, n - 1)
    const u = Math.min(maxU, Math.max(0, playhead.u))
    const pos = Math.min(maxU, Math.floor(u + 1e-6))

    pathPoint(layout, u, d.head)
    const resized = size.width !== d.width || size.height !== d.height
    d.width = size.width
    d.height = size.height
    const dt = delta > 0.25 ? 1 / 60 : Math.min(delta, 0.05)
    const moving = rig.step(dt, { mode: store.cameraMode, head: d.head, layout, viewW: size.width, viewH: size.height, snap: reduced || resized })

    camera.zoom = rig.zoom
    camera.position.set(rig.x + OFFSET.x, rig.y + OFFSET.y, rig.z + OFFSET.z)
    camera.lookAt(rig.x, rig.y, rig.z)
    camera.updateProjectionMatrix()
    camera.updateMatrixWorld()

    const f = d.frame
    f.u = u
    f.camX = rig.x
    f.half = halfSpanX(size.width, rig.zoom)
    f.camera = camera
    f.now = started
    f.reduced = reduced
    f.playing = store.playing
    f.selectedPos = store.selected !== null && layout.order[store.pos] === store.selected ? store.pos : -1
    f.hoverPos = hover.current
    f.focusPos = pos
    f.mood = moodAt(world.currentSteps, layout, u, store.playing)
    const pending = world.update(f)

    placeTabs(tabs.current, d, layout, rig, camera, size.width, size.height)

    const stageEl = stage.current
    if (stageEl) {
      const parallax = Math.round(rig.x * rig.zoom * 0.97)
      if (parallax !== d.parallax) {
        d.parallax = parallax
        stageEl.style.setProperty('--cam-x', String(parallax))
      }
      d.projected.set(d.head.x, d.head.y + AVATAR_HOVER, d.head.z).project(camera)
      const off = n > 0 && (Math.abs(d.projected.x) > 1.02 || Math.abs(d.projected.y) > 1.02) ? 'true' : 'false'
      if (off !== d.headOff) {
        d.headOff = off
        stageEl.dataset.headOff = off
      }
    }

    d.frames++
    if (d.lastAt && started - d.lastAt < 120) d.interval = d.interval === 0 ? started - d.lastAt : d.interval * 0.9 + (started - d.lastAt) * 0.1
    d.lastAt = started
    d.cost = d.cost * 0.9 + (performance.now() - started) * 0.1
    // Seeded from the previous draw; the after-render hook above replaces these three with this frame's own numbers.
    const info = state.gl.info
    probe().perf = {
      frames: d.frames,
      driverMs: Number(d.cost.toFixed(2)),
      intervalMs: Number(d.interval.toFixed(2)),
      drawCalls: info.render.calls,
      triangles: info.render.triangles,
      textures: info.memory.textures,
      cards: world.visibleCards,
      cardTextures: world.textures.size,
      pending,
      zoom: Number(rig.zoom.toFixed(2)),
      cameraX: Number(rig.x.toFixed(2))
    }

    if (moving || pending) {
      const gap = minFrameGapMs()
      if (gap <= 0) state.invalidate()
      else if (!d.capTimer) {
        d.capTimer = window.setTimeout(() => {
          d.capTimer = 0
          state.invalidate()
        }, Math.max(0, gap - (performance.now() - started)))
      }
    }
  })

  return <primitive object={world.root} />
}

/** Pins each lane's label to the left edge of the view, on that lane's front edge. */
function placeTabs(tabs: (HTMLElement | null)[], d: { projected: Vector3; tabShown: boolean[] }, layout: SceneLayout, rig: CameraRig, camera: OrthographicCamera, width: number, height: number): void {
  const lanes = layout.lanes
  const inset = -width / 2 / rig.zoom + 12 / rig.zoom
  for (let i = 0; i < lanes.length; i++) {
    const el = tabs[i]
    if (!el) continue
    const lane = lanes[i]
    const z = lane.z + LANE_HALF_FRONT
    const x = Math.min(layout.maxX + 3, Math.max(layout.minX - 5.6, worldXAtScreen(inset, z, rig as Point3)))
    d.projected.set(x, lane.y - BED_DROP, z).project(camera)
    const px = (d.projected.x * 0.5 + 0.5) * width
    const py = (-d.projected.y * 0.5 + 0.5) * height
    const shown = px > -240 && px < width + 40 && py > -40 && py < height + 80
    if (shown) el.style.transform = `translate3d(${px.toFixed(1)}px, ${py.toFixed(1)}px, 0)`
    if (shown !== d.tabShown[i]) {
      d.tabShown[i] = shown
      el.style.visibility = shown ? 'visible' : 'hidden'
    }
  }
}

export interface DioramaProps {
  derived: Derived
  stage: RefObject<HTMLElement | null>
  onContextLost: (lost: boolean) => void
}

export function Diorama({ derived, stage, onContextLost }: DioramaProps): ReactElement {
  const tabs = useRef<(HTMLElement | null)[]>([])
  const tip = useRef<HTMLDivElement | null>(null)
  const [hover, setHover] = useState(-1)
  const maxDpr = useRenderPolicy((p) => p.maxDpr)
  const suspended = useRenderPolicy((p) => p.suspended)
  const lanes = derived.layout.lanes
  const hoverStep = hover >= 0 ? derived.steps[derived.order[hover]] : undefined

  return (
    <div className="diorama">
      <Canvas
        orthographic
        flat
        frameloop={suspended ? 'never' : 'demand'}
        dpr={[1, maxDpr]}
        gl={{ antialias: true, alpha: true, powerPreference: 'low-power' }}
        camera={{ near: 1, far: 300, zoom: 40, position: [0, 0, 100] }}
        style={{ touchAction: 'none' }}
        onCreated={({ gl }) => gl.setClearColor(0x000000, 0)}
      >
        <Scene derived={derived} tabs={tabs} stage={stage} tip={tip} onHover={setHover} onContextLost={onContextLost} />
      </Canvas>
      <div className="lane-tabs" aria-hidden="true">
        {lanes.map((lane, i) => (
          <div
            key={lane.id}
            className="lane-tab"
            ref={(el) => {
              tabs.current[i] = el
            }}
            style={{ '--tab-top': `var(--lane-${lane.hue}-top)`, '--tab-edge': `var(--lane-${lane.hue}-riser)`, '--tab-ink': `var(--lane-${lane.hue}-ink)`, visibility: 'hidden' } as React.CSSProperties}
          >
            <span className="lane-tab-name">{lane.label}</span>
            <span className="lane-tab-count">{lane.count}</span>
          </div>
        ))}
      </div>
      <div className="hover-card" ref={tip} hidden={!hoverStep}>
        {hoverStep && (
          <>
            <strong>{hoverStep.title}</strong>
            <span>
              {KIND_LABEL[hoverStep.kind]} · {STATUS_LABEL[hoverStep.status]} · {formatOffset(hoverStep.t0 - derived.t0)}
            </span>
          </>
        )}
      </div>
    </div>
  )
}
