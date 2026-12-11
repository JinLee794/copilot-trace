// Bottom panel: transport controls and the scrubbable timeline.
//
// The timeline is two canvases. The lower one (chips, ruler, breaks) only redraws when the view, the data or the size
// changes; the upper one (needle, progress, selection) redraws on every playhead tick. Chips narrower than a few
// pixels are merged per pixel column, so a 15,000-step session costs a few thousand rectangles, not 15,000 objects.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactElement } from 'react'
import { formatDuration, formatOffset } from '@core/format'
import { basename } from '@core/paths'
import { isQuestion, SPEEDS } from '@core/playback'
import { positionAtAxis, TRACKS, trackOf, type TrackId } from '@core/timeline'
import type { StepKind, TraceStep } from '@core/types'
import { jumpNotable, toggleFollow } from '../actions'
import type { Derived } from '../derived'
import { stepLabel, STATUS_LABEL } from '../labels'
import { playhead, scrubTo, seekPos, setSpeed, stepBy, subscribePlayhead, togglePlay } from '../playhead'
import { cappedDpr } from '../renderPolicy'
import { CHIP_ALPHA, FONT, MONO, readableOn, rgbToHex, type Scheme } from '../scene/theme'
import { useTrace } from '../store'
import { Glyph } from './glyphs'

const GUTTER = 66
const PAD = 14
const RULER = 24
const ROW = 22
const ROW_GAP = 4
const LANES_TOP = RULER + 4
const MAX_PX_PER_UNIT = 96

const TRACK_INDEX: Record<TrackId, number> = { files: 0, tools: 1, skills: 2, input: 3 }

/** The custom property that holds each step kind's colour; chips, lists and the inspector all read the same ones. */
const KIND_TOKEN: Record<StepKind, string> = {
  read: '--k-read',
  edit: '--k-edit',
  command: '--k-command',
  search: '--k-search',
  skill: '--k-skill',
  input: '--k-input',
  prompt: '--k-prompt',
  reply: '--k-reply',
  error: '--k-error',
  quiet: '--k-quiet',
  agent: '--k-agent',
  other: '--k-other'
}

interface Theme {
  lane: string
  line: string
  muted: string
  text: string
  accent: string
  amber: string
  /** The panel the timeline sits on, which a mark knocked out of an amber or kind-coloured shape shows through to. */
  surface: string
  kinds: Record<StepKind, string>
  /** Text on each kind's chip: white or near-black, whichever reads better on that fill. */
  kindInk: Record<StepKind, string>
}

/**
 * The timeline's colours, resolved to concrete values for the canvas. Tokens hold `light-dark()`, which getComputedStyle returns unresolved for a
 * custom property, so each one is read as the computed `color` of a throwaway element, which the browser has already resolved for the active theme.
 */
function readTheme(el: Element): Theme {
  const probe = document.createElement('span')
  probe.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none'
  el.appendChild(probe)
  const color = (token: string): string => {
    probe.style.color = `var(${token})`
    return getComputedStyle(probe).color
  }
  const kinds = {} as Record<StepKind, string>
  const kindInk = {} as Record<StepKind, string>
  for (const kind of Object.keys(KIND_TOKEN) as StepKind[]) {
    kinds[kind] = color(KIND_TOKEN[kind])
    kindInk[kind] = readableOn(rgbToHex(kinds[kind]) ?? '#808080')
  }
  const theme: Theme = {
    lane: color('--well'),
    line: color('--line'),
    muted: color('--muted'),
    text: color('--text'),
    accent: color('--accent'),
    amber: color('--amber'),
    surface: color('--desk'),
    kinds,
    kindInk
  }
  probe.remove()
  return theme
}

/** A ruler label. The base layer measures them; the top layer draws them so it can step aside for the needle. */
interface RulerLabel {
  x: number
  w: number
  text: string
  center: boolean
  alpha: number
}

/** Clearance between the needle's marker and a ruler label, in pixels. */
const NEEDLE_CLEAR = 10

interface Model {
  derived: Derived
  /** Zoom relative to "fit everything", and the axis unit at the left edge of the plot. */
  z: number
  x0: number
  w: number
  h: number
  dpr: number
  hover: number
  /** Auto-scroll is paused until this time so a manual pan or zoom is not undone by the playhead. */
  hold: number
  theme: Theme
  /** The scheme the theme was read under, so a change of scheme is noticed. */
  scheme: Scheme
  labels: RulerLabel[]
  base: CanvasRenderingContext2D | null
  top: CanvasRenderingContext2D | null
  frame: number
  dirty: number
}

const plotLeft = GUTTER + PAD
const laneY = (track: number): number => LANES_TOP + track * (ROW + ROW_GAP)
const plotWidth = (m: Model): number => Math.max(1, m.w - plotLeft - PAD)
const fitScale = (m: Model): number => (m.derived.axis.total > 0 ? plotWidth(m) / m.derived.axis.total : 1)
const scale = (m: Model): number => fitScale(m) * m.z
const toX = (m: Model, unit: number): number => plotLeft + (unit - m.x0) * scale(m)
const toUnit = (m: Model, x: number): number => m.x0 + (x - plotLeft) / scale(m)

function clampView(m: Model): void {
  m.z = Math.min(Math.max(1, MAX_PX_PER_UNIT / fitScale(m)), Math.max(1, m.z))
  const span = plotWidth(m) / scale(m)
  m.x0 = Math.max(0, Math.min(m.derived.axis.total - span, m.x0))
}

/** Axis unit of a (fractional) playhead position. */
function unitOf(m: Model, u: number): number {
  const { left, width } = m.derived.axis
  const n = left.length
  if (n === 0) return 0
  const p = Math.min(n - 1, Math.max(0, Math.floor(u + 1e-6)))
  return left[p] + Math.min(1, Math.max(0, u - p)) * width[p]
}

function posAtX(m: Model, x: number): number {
  return positionAtAxis(m.derived.axis, toUnit(m, x))
}

/** Fractional playhead position under an x coordinate, for scrubbing. */
function uAtX(m: Model, x: number): number {
  const { axis } = m.derived
  const unit = Math.max(0, Math.min(axis.total, toUnit(m, x)))
  const p = positionAtAxis(axis, unit)
  return p + Math.min(1, Math.max(0, (unit - axis.left[p]) / axis.width[p]))
}

function request(m: Model, flags: number): void {
  m.dirty |= flags
  if (m.frame) return
  m.frame = requestAnimationFrame(() => {
    m.frame = 0
    const dirty = m.dirty
    m.dirty = 0
    if (dirty & 1) drawBase(m)
    drawTop(m)
  })
}

const rank = (s: TraceStep): number => (isQuestion(s) ? 3 : s.status === 'failed' ? 2 : s.kind === 'edit' ? 1 : 0)

function chipText(step: TraceStep): string {
  if (step.kind === 'read' || step.kind === 'edit') return basename(step.primaryPath ?? step.paths[0] ?? step.title)
  if (isQuestion(step)) return 'Input requested'
  return step.title
}

function diamond(ctx: CanvasRenderingContext2D, cx: number, cy: number, r: number): void {
  ctx.beginPath()
  ctx.moveTo(cx, cy - r)
  ctx.lineTo(cx + r, cy)
  ctx.lineTo(cx, cy + r)
  ctx.lineTo(cx - r, cy)
  ctx.closePath()
}

function drawChip(ctx: CanvasRenderingContext2D, m: Model, step: TraceStep, x: number, y: number, w: number): void {
  const { theme } = m
  const question = isQuestion(step)
  const kind = step.status === 'failed' ? 'error' : step.kind
  const color = theme.kinds[kind]
  const unfinished = step.status === 'unfinished'
  ctx.beginPath()
  ctx.roundRect(x, y, w, ROW, 5)
  if (step.kind === 'quiet') {
    ctx.setLineDash([3, 3])
    ctx.strokeStyle = theme.muted
    ctx.globalAlpha = 0.55
    ctx.lineWidth = 1
    ctx.stroke()
    ctx.setLineDash([])
    ctx.globalAlpha = 1
    return
  }
  if (unfinished) {
    ctx.setLineDash([4, 3])
    ctx.strokeStyle = color
    ctx.lineWidth = 1.5
    ctx.stroke()
    ctx.setLineDash([])
  } else {
    ctx.fillStyle = color
    ctx.globalAlpha = question ? CHIP_ALPHA.question : CHIP_ALPHA.fill
    ctx.fill()
    ctx.globalAlpha = 1
  }
  let textX = x + 6
  if (question) {
    // A badge knocked out of the chip: its text colour as the shape, its own colour as the mark. An outline chip has no fill to knock out of.
    diamond(ctx, x + 11, y + ROW / 2, 8)
    ctx.fillStyle = unfinished ? color : theme.kindInk[kind]
    ctx.fill()
    ctx.fillStyle = unfinished ? theme.surface : color
    ctx.font = `700 11px ${FONT}`
    ctx.textAlign = 'center'
    ctx.fillText('?', x + 11, y + ROW / 2 + 0.5)
    ctx.textAlign = 'left'
    textX = x + 24
  }
  const room = Math.floor((w - (textX - x) - 6) / 6.1)
  if (room >= 3) {
    const text = chipText(step)
    ctx.fillStyle = unfinished ? theme.text : theme.kindInk[kind]
    ctx.font = `600 11px ${FONT}`
    ctx.fillText(text.length > room ? `${text.slice(0, Math.max(1, room - 1))}…` : text, textX, y + ROW / 2 + 0.5)
  }
}

function drawBase(m: Model): void {
  const ctx = m.base
  if (!ctx) return
  const { derived: d, theme } = m
  const n = d.order.length
  ctx.setTransform(m.dpr, 0, 0, m.dpr, 0, 0)
  ctx.clearRect(0, 0, m.w, m.h)
  ctx.textBaseline = 'middle'
  ctx.textAlign = 'left'
  m.labels = []

  ctx.font = `600 11px ${FONT}`
  for (let t = 0; t < TRACKS.length; t++) {
    const y = laneY(t)
    ctx.beginPath()
    ctx.roundRect(GUTTER - 6, y, m.w - GUTTER - PAD + 6, ROW, 6)
    ctx.fillStyle = theme.lane
    ctx.fill()
    ctx.fillStyle = theme.muted
    ctx.fillText(TRACKS[t].label, 14, y + ROW / 2 + 0.5)
  }

  if (n === 0) {
    ctx.fillStyle = theme.muted
    ctx.font = `500 12px ${FONT}`
    ctx.fillText('No steps to place on the timeline.', plotLeft, laneY(0) + ROW / 2)
    return
  }

  const sc = scale(m)
  const p0 = Math.max(0, positionAtAxis(d.axis, m.x0) - 1)
  const p1 = Math.min(n - 1, positionAtAxis(d.axis, m.x0 + plotWidth(m) / sc) + 1)

  ctx.save()
  ctx.beginPath()
  ctx.rect(plotLeft - 4, 0, m.w - plotLeft - PAD + 8, m.h)
  ctx.clip()

  // Ruler: the recorded offset at the start of some steps. Spacing is by event, not by clock time.
  ctx.strokeStyle = theme.line
  ctx.lineWidth = 1
  ctx.beginPath()
  ctx.moveTo(plotLeft - 4, RULER - 0.5)
  ctx.lineTo(m.w - PAD + 4, RULER - 0.5)
  ctx.stroke()
  ctx.fillStyle = theme.muted
  ctx.font = `500 10.5px ${MONO}`
  let nextLabel = -Infinity
  for (let p = p0; p <= p1; p++) {
    const x = toX(m, d.axis.left[p])
    if (x < plotLeft - 2 || x > m.w - PAD - 92 || x < nextLabel) continue
    const tick = Math.round(x) + 0.5
    ctx.beginPath()
    ctx.moveTo(tick, RULER - 6)
    ctx.lineTo(tick, RULER - 1)
    ctx.stroke()
    const text = formatOffset(d.steps[d.order[p]].t0 - d.t0)
    m.labels.push({ x: x + 3, w: ctx.measureText(text).width, text, center: false, alpha: 1 })
    nextLabel = x + 64
  }

  const lastCol = [-1, -1, -1, -1]
  const lastRank = [-1, -1, -1, -1]
  ctx.font = `600 11px ${FONT}`
  for (let p = p0; p <= p1; p++) {
    const step = d.steps[d.order[p]]
    const t = TRACK_INDEX[trackOf(step)]
    const x = toX(m, d.axis.left[p])
    const w = d.axis.width[p] * sc
    const y = laneY(t)
    if (w < 3) {
      const col = Math.floor(x)
      const r = rank(step)
      if (col === lastCol[t] && r <= lastRank[t]) continue
      lastCol[t] = col
      lastRank[t] = r
      ctx.fillStyle = step.status === 'failed' ? theme.kinds.error : theme.kinds[step.kind]
      ctx.fillRect(x, y + 3, Math.max(2, w), ROW - 6)
    } else {
      drawChip(ctx, m, step, x, y, Math.max(2, w - 1.5))
    }
  }

  // Breaks: a long silence is collapsed to a marker and its recorded length.
  ctx.strokeStyle = theme.muted
  ctx.fillStyle = theme.muted
  ctx.lineWidth = 1.2
  ctx.globalAlpha = 0.7
  for (const b of d.axis.breaks) {
    const gapStart = d.axis.left[b.pos - 1] + d.axis.width[b.pos - 1]
    const gapEnd = d.axis.left[b.pos]
    const cx = toX(m, (gapStart + gapEnd) / 2)
    if (cx < plotLeft - 8 || cx > m.w - PAD + 8) continue
    ctx.beginPath()
    for (let y = LANES_TOP, flip = 1; y < laneY(TRACKS.length - 1) + ROW; y += 5, flip = -flip) {
      if (y === LANES_TOP) ctx.moveTo(cx + flip * 2.5, y)
      else ctx.lineTo(cx + flip * 2.5, y)
    }
    ctx.stroke()
    if ((gapEnd - gapStart) * sc >= 44 && cx < m.w - PAD - 92) {
      const text = `⋯ ${formatDuration(b.ms)}`
      ctx.font = `500 10.5px ${MONO}`
      m.labels.push({ x: cx, w: ctx.measureText(text).width, text, center: true, alpha: 0.7 })
    }
  }
  ctx.globalAlpha = 1
  ctx.restore()
}

function drawTop(m: Model): void {
  const ctx = m.top
  if (!ctx) return
  const { derived: d, theme } = m
  const n = d.order.length
  ctx.setTransform(m.dpr, 0, 0, m.dpr, 0, 0)
  ctx.clearRect(0, 0, m.w, m.h)
  if (n === 0) return
  const u = Math.min(n - 1, Math.max(0, playhead.u))
  const x = toX(m, unitOf(m, u))
  const right = m.w - PAD
  const sc = scale(m)

  ctx.save()
  ctx.beginPath()
  ctx.rect(plotLeft - 4, 0, m.w - plotLeft - PAD + 8, m.h)
  ctx.clip()

  const reach = Math.min(x, right) - (plotLeft - 4)
  if (reach > 0) {
    ctx.fillStyle = theme.accent
    ctx.globalAlpha = 0.1
    for (let t = 0; t < TRACKS.length; t++) ctx.fillRect(plotLeft - 4, laneY(t), reach, ROW)
    ctx.globalAlpha = 1
  }

  const p = Math.min(n - 1, Math.floor(u + 1e-6))
  const step = d.steps[d.order[p]]
  const outline = (pos: number, color: string, width: number): void => {
    const s = d.steps[d.order[pos]]
    const ox = toX(m, d.axis.left[pos])
    const ow = Math.max(4, d.axis.width[pos] * sc - 1.5)
    ctx.beginPath()
    ctx.roundRect(ox - 1.5, laneY(TRACK_INDEX[trackOf(s)]) - 1.5, ow + 3, ROW + 3, 6)
    ctx.strokeStyle = color
    ctx.lineWidth = width
    ctx.stroke()
  }
  if (m.hover >= 0 && m.hover < n && m.hover !== p) outline(m.hover, theme.text, 1)
  outline(p, theme.accent, 2)

  // Ruler labels step aside for the needle instead of printing underneath it.
  ctx.font = `500 10.5px ${MONO}`
  ctx.textBaseline = 'middle'
  ctx.textAlign = 'left'
  ctx.fillStyle = theme.muted
  for (const label of m.labels) {
    const left = label.center ? label.x - label.w / 2 : label.x
    if (x > left - NEEDLE_CLEAR && x < left + label.w + NEEDLE_CLEAR) continue
    ctx.globalAlpha = label.alpha
    ctx.fillText(label.text, left, RULER - 12)
  }
  ctx.globalAlpha = 1

  const asking = !playhead.playing && isQuestion(step)
  const color = asking ? theme.amber : theme.accent
  if (x >= plotLeft - 4 && x <= right + 4) {
    ctx.strokeStyle = color
    ctx.lineWidth = 2
    ctx.beginPath()
    ctx.moveTo(x, 3)
    ctx.lineTo(x, m.h - 3)
    ctx.stroke()
    ctx.fillStyle = color
    if (asking) {
      diamond(ctx, x, 9, 8)
      ctx.fill()
      ctx.fillStyle = theme.surface
      ctx.font = `700 11px ${FONT}`
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText('?', x, 9.5)
    } else {
      ctx.beginPath()
      ctx.moveTo(x - 6, 2)
      ctx.lineTo(x + 6, 2)
      ctx.lineTo(x, 12)
      ctx.closePath()
      ctx.fill()
    }
  }
  ctx.restore()

  if (x < plotLeft - 4 || x > right + 4) {
    // The playhead is scrolled out of view: show which way it went.
    const side = x < plotLeft ? -1 : 1
    const ex = side < 0 ? plotLeft + 2 : right - 2
    ctx.fillStyle = color
    ctx.beginPath()
    ctx.moveTo(ex + side * 6, m.h / 2)
    ctx.lineTo(ex - side * 4, m.h / 2 - 9)
    ctx.lineTo(ex - side * 4, m.h / 2 + 9)
    ctx.closePath()
    ctx.fill()
  }
}

/** While playing, scroll the view just enough to keep the playhead on screen. */
function ensureVisible(m: Model): void {
  if (performance.now() < m.hold || m.derived.order.length === 0 || m.z <= 1) return
  const unit = unitOf(m, playhead.u)
  const x = toX(m, unit)
  if (x >= plotLeft + 24 && x <= m.w - PAD - 24) return
  const before = m.x0
  m.x0 = unit - (plotWidth(m) / scale(m)) * 0.3
  clampView(m)
  if (m.x0 !== before) drawBase(m)
}

function zoomAt(m: Model, anchorX: number, factor: number): void {
  const unit = toUnit(m, anchorX)
  m.z *= factor
  clampView(m)
  m.x0 = unit - (anchorX - plotLeft) / scale(m)
  clampView(m)
  m.hold = performance.now() + 2500
  request(m, 1)
}

function panBy(m: Model, pixels: number): void {
  m.x0 += pixels / scale(m)
  clampView(m)
  m.hold = performance.now() + 2500
  request(m, 1)
}

function zoomAnchor(m: Model): number {
  const x = toX(m, unitOf(m, playhead.u))
  return x >= plotLeft && x <= m.w - PAD ? x : plotLeft + plotWidth(m) / 2
}

const newModel = (derived: Derived, theme: Theme, scheme: Scheme): Model => ({
  derived,
  z: 1,
  x0: 0,
  w: 0,
  h: 0,
  dpr: 1,
  hover: -1,
  hold: 0,
  theme,
  scheme,
  labels: [],
  base: null,
  top: null,
  frame: 0,
  dirty: 0
})

interface Tip {
  pos: number
  x: number
}

function Timeline({ derived }: { derived: Derived }): ReactElement {
  const box = useRef<HTMLDivElement>(null)
  const baseCanvas = useRef<HTMLCanvasElement>(null)
  const topCanvas = useRef<HTMLCanvasElement>(null)
  const model = useRef<Model | null>(null)
  const drag = useRef<{ id: number; startX: number; moved: boolean } | null>(null)
  const [tip, setTip] = useState<Tip | null>(null)
  const pos = useTrace((s) => s.pos)
  const scheme = useTrace((s) => s.scheme)
  const length = derived.order.length
  const current = length > 0 ? derived.steps[derived.order[Math.min(pos, length - 1)]] : undefined

  useEffect(() => {
    const el = box.current
    const base = baseCanvas.current
    const top = topCanvas.current
    if (!el || !base || !top) return
    const theme = readTheme(el)
    const now = useTrace.getState().scheme
    const m = (model.current ??= newModel(derived, theme, now))
    m.theme = theme
    m.scheme = now
    m.base = base.getContext('2d')
    m.top = top.getContext('2d')
    const resize = (): void => {
      m.w = el.clientWidth
      m.h = el.clientHeight
      m.dpr = cappedDpr()
      for (const canvas of [base, top]) {
        canvas.width = Math.max(1, Math.round(m.w * m.dpr))
        canvas.height = Math.max(1, Math.round(m.h * m.dpr))
      }
      clampView(m)
      drawBase(m)
      drawTop(m)
    }
    const observer = new ResizeObserver(resize)
    observer.observe(el)
    resize()
    const unsubscribe = subscribePlayhead(() => {
      ensureVisible(m)
      drawTop(m)
    })
    const onWheel = (e: WheelEvent): void => {
      if (m.derived.order.length === 0) return
      const rect = el.getBoundingClientRect()
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault()
        zoomAt(m, e.clientX - rect.left, Math.exp(-e.deltaY * 0.01))
      } else if (m.z > 1) {
        e.preventDefault()
        panBy(m, Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY)
      }
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      observer.disconnect()
      unsubscribe()
      el.removeEventListener('wheel', onWheel)
      cancelAnimationFrame(m.frame)
      m.frame = 0
    }
  }, [])

  useEffect(() => {
    const m = model.current
    if (!m) return
    const sameSession = m.derived.steps === derived.steps
    m.derived = derived
    m.hover = -1
    if (!sameSession) {
      m.z = 1
      m.x0 = 0
    }
    clampView(m)
    setTip(null)
    request(m, 1)
  }, [derived])

  // A change of theme repaints in the new colours; the view, the playhead and the data are untouched.
  useEffect(() => {
    const el = box.current
    const m = model.current
    if (!el || !m || m.scheme === scheme) return
    m.scheme = scheme
    m.theme = readTheme(el)
    request(m, 1)
  }, [scheme])

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const m = model.current
    if (!m || e.button !== 0 || length === 0) return
    const x = e.clientX - e.currentTarget.getBoundingClientRect().left
    if (x < GUTTER - 6) return
    e.currentTarget.setPointerCapture(e.pointerId)
    drag.current = { id: e.pointerId, startX: e.clientX, moved: false }
    m.hold = performance.now() + 2500
    seekPos(posAtX(m, x))
  }

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const m = model.current
    if (!m || length === 0) return
    const x = e.clientX - e.currentTarget.getBoundingClientRect().left
    const d = drag.current
    if (d && d.id === e.pointerId) {
      if (!d.moved && Math.abs(e.clientX - d.startX) < 4) return
      d.moved = true
      m.hold = performance.now() + 2500
      scrubTo(uAtX(m, x))
      return
    }
    const over = x >= plotLeft - 4 && x <= m.w - PAD ? posAtX(m, x) : -1
    if (over !== m.hover) {
      m.hover = over
      drawTop(m)
      setTip(over < 0 ? null : { pos: over, x: Math.max(0, Math.min(m.w - 250, toX(m, m.derived.axis.left[over]))) })
    }
  }

  const endDrag = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (drag.current?.id === e.pointerId) {
      drag.current = null
      if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
    }
  }

  const onPointerLeave = (): void => {
    const m = model.current
    if (!m || m.hover < 0) return
    m.hover = -1
    drawTop(m)
    setTip(null)
  }

  const zoomButton = (factor: number | 'fit') => (): void => {
    const m = model.current
    if (!m || length === 0) return
    if (factor === 'fit') {
      m.z = 1
      m.x0 = 0
      request(m, 1)
    } else zoomAt(m, zoomAnchor(m), factor)
  }

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.altKey || e.ctrlKey || e.metaKey) return
    const m = model.current
    switch (e.key) {
      case 'ArrowLeft':
        stepBy(e.shiftKey ? -5 : -1)
        break
      case 'ArrowRight':
        stepBy(e.shiftKey ? 5 : 1)
        break
      case 'PageUp':
        stepBy(-10)
        break
      case 'PageDown':
        stepBy(10)
        break
      case 'Home':
        seekPos(0)
        break
      case 'End':
        seekPos(length - 1)
        break
      case ' ':
        togglePlay()
        break
      case '+':
      case '=':
        if (m) zoomAt(m, zoomAnchor(m), 1.6)
        break
      case '-':
        if (m) zoomAt(m, zoomAnchor(m), 1 / 1.6)
        break
      case '0':
        zoomButton('fit')()
        break
      default:
        return
    }
    e.preventDefault()
  }

  const tipStep = tip ? derived.steps[derived.order[tip.pos]] : undefined
  const valueText = current ? `Step ${pos + 1} of ${length}: ${stepLabel(current)}, ${current.title}` : 'No steps'

  return (
    <div className="timeline-wrap">
      <div
        ref={box}
        className="timeline"
        role="slider"
        tabIndex={0}
        aria-label="Replay position"
        aria-orientation="horizontal"
        aria-valuemin={length > 0 ? 1 : 0}
        aria-valuemax={length}
        aria-valuenow={length > 0 ? pos + 1 : 0}
        aria-valuetext={valueText}
        aria-disabled={length === 0}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onPointerLeave={onPointerLeave}
        onKeyDown={onKeyDown}
      >
        <canvas ref={baseCanvas} aria-hidden="true" />
        <canvas ref={topCanvas} aria-hidden="true" />
      </div>
      {tip && tipStep && (
        <div className="tl-tip" style={{ left: tip.x }} aria-hidden="true">
          <strong>{stepLabel(tipStep)}</strong>
          <span>{tipStep.title}</span>
          <span className="tl-tip-meta">
            {formatOffset(tipStep.t0 - derived.t0)} · {STATUS_LABEL[tipStep.status]}
            {tipStep.t1 > tipStep.t0 ? ` · ${formatDuration(tipStep.t1 - tipStep.t0)}` : ''}
          </span>
        </div>
      )}
      <div className="tl-zoom" role="group" aria-label="Timeline zoom">
        <button type="button" className="icon-button icon-button-small" onClick={zoomButton(1 / 1.6)} aria-label="Zoom out" title="Zoom out (−)">
          <Glyph name="minus" size={14} />
        </button>
        <button type="button" className="icon-button icon-button-small" onClick={zoomButton('fit')} aria-label="Fit whole session" title="Fit the whole session (0)">
          <Glyph name="fit" size={14} />
        </button>
        <button type="button" className="icon-button icon-button-small" onClick={zoomButton(1.6)} aria-label="Zoom in" title="Zoom in (+)">
          <Glyph name="plus" size={14} />
        </button>
      </div>
    </div>
  )
}

export function Transport({ derived }: { derived: Derived }): ReactElement {
  const playing = useTrace((s) => s.playing)
  const pos = useTrace((s) => s.pos)
  const speed = useTrace((s) => s.speed)
  const following = useTrace((s) => s.cameraMode === 'follow')
  const length = derived.order.length
  const step = length > 0 ? derived.steps[derived.order[Math.min(pos, length - 1)]] : undefined
  const total = useMemo(() => {
    let end = derived.t0
    for (const i of derived.order) end = Math.max(end, derived.steps[i].t1)
    return end - derived.t0
  }, [derived])
  const asking = !playing && step !== undefined && isQuestion(step)

  return (
    <section className="panel transport" aria-label="Timeline">
      <div className="transport-bar">
        <div className="transport-controls" role="group" aria-label="Playback">
          <button
            type="button"
            className="icon-button"
            disabled={length === 0}
            onClick={() => jumpNotable(-1)}
            aria-label="Previous stop"
            title="Previous stop: a failure, question, interruption or correction, else the start (J)"
          >
            <Glyph name="prev" size={18} />
          </button>
          <button type="button" className="icon-button" disabled={length === 0} onClick={() => stepBy(-1)} aria-label="Step back" title="Step back (←)">
            <Glyph name="left" size={18} />
          </button>
          <button
            type="button"
            className="play-button"
            disabled={length < 2}
            onClick={togglePlay}
            aria-label={playing ? 'Pause' : 'Play'}
            title={playing ? 'Pause (Space)' : 'Play (Space)'}
          >
            <Glyph name={playing ? 'pause' : 'play'} size={22} />
          </button>
          <button type="button" className="icon-button" disabled={length === 0} onClick={() => stepBy(1)} aria-label="Step forward" title="Step forward (→)">
            <Glyph name="right" size={18} />
          </button>
          <button
            type="button"
            className="icon-button"
            disabled={length === 0}
            onClick={() => jumpNotable(1)}
            aria-label="Next stop"
            title="Next stop: a failure, question, interruption or correction, else the end (K)"
          >
            <Glyph name="next" size={18} />
          </button>
        </div>

        <div className="transport-time" aria-hidden={length === 0}>
          <span className="time-now">{step ? formatOffset(step.t0 - derived.t0) : '00:00'}</span>
          <span className="time-total">/ {formatOffset(total)}</span>
        </div>

        <p className="transport-caption" data-asking={asking ? '' : undefined}>
          {step ? (
            asking ? (
              <>
                <strong>Paused at a recorded question.</strong> Copilot asked; the log shows how long it waited.
              </>
            ) : (
              <>
                <strong>{stepLabel(step)}</strong>
                <span>{step.title}</span>
              </>
            )
          ) : (
            <span>Nothing to replay yet.</span>
          )}
        </p>

        <div className="transport-tools">
          <button
            type="button"
            role="switch"
            aria-checked={following}
            className="switch"
            onClick={toggleFollow}
            title="The camera follows Copilot along the path (F)"
          >
            <span className="switch-track" aria-hidden="true">
              <span className="switch-knob" />
            </span>
            <span>Follow Copilot</span>
          </button>
          <label className="speed">
            <span className="sr-only">Playback speed</span>
            <select value={speed} onChange={(e) => setSpeed(Number(e.target.value))} aria-label="Playback speed" title="Playback speed ([ and ])">
              {SPEEDS.map((s) => (
                <option key={s} value={s}>
                  {s}×
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>
      <Timeline derived={derived} />
    </section>
  )
}
