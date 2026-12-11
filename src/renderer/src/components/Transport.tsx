// Bottom panel: transport controls and the scrubbable timeline.
//
// The timeline is two canvases. The lower one (chips, ruler, breaks) only redraws when the view, the data or the size
// changes; the upper one (needle, progress, selection) redraws on every playhead tick. Chips narrower than a few
// pixels are binned per pixel column into a density strip, so a 100,000-step session costs a few thousand rectangles,
// not 100,000 objects.
//
// Zooming in on a busy session: a band above the lanes can group the steps by prompt, session, agent or day. A click on
// a group zooms to it, a drag on the band (or Shift + drag anywhere) zooms to the range, and Focus squeezes every group
// but the one at the playhead so that one gets the room. Earlier views are kept as fractional step positions, so
// "Back" still works after the axis has changed shape.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactElement } from 'react'
import { formatDuration, formatOffset } from '@core/format'
import { basename } from '@core/paths'
import { isQuestion, SPEEDS } from '@core/playback'
import { GROUP_MODES, buildGroups, groupIndexAt, type GroupMode, type StepGroup } from '@core/groups'
import { axisSpan, binColumns, collapseAxis, positionAtAxis, TRACKS, trackOf, type ColumnBins, type TimelineAxis, type TrackId } from '@core/timeline'
import type { StepKind, TraceStep } from '@core/types'
import { jumpNotable, setTimelineGroup, toggleFollow, toggleTimelineFocus } from '../actions'
import type { Derived } from '../derived'
import { stepLabel, STATUS_LABEL } from '../labels'
import { playhead, posOf, scrubTo, seekPos, setSpeed, stepBy, subscribePlayhead, togglePlay } from '../playhead'
import { cappedDpr } from '../renderPolicy'
import { CHIP_ALPHA, FONT, MONO, readableOn, rgbToHex, type Scheme } from '../scene/theme'
import { useTrace } from '../store'
import { Glyph } from './glyphs'

const GUTTER = 66
const PAD = 14
const RULER = 24
const ROW = 22
const ROW_GAP = 4
/** The group band sits between the ruler and the lanes. */
const BAND = 20
const BAND_TOP = RULER + 4
const BASE_HEIGHT = 144
const MAX_PX_PER_UNIT = 96
/** Steps drawn narrower than this are binned into the density strip instead of drawn as chips. */
const CHIP_MIN_PX = 3
const BRUSH_MIN_PX = 8
const HISTORY_MAX = 24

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
  /** What is drawn: the derived axis, with every group but the focused one squeezed when Focus is on. */
  axis: TimelineAxis
  groups: StepGroup[]
  mode: GroupMode
  focus: boolean
  /** The group at the playhead while Focus is on, otherwise -1. */
  focusIdx: number
  /** Earlier views as fractional step positions `[left, right]`, so they stay valid when the axis changes shape. */
  history: Array<[number, number]>
  /** A drag-to-zoom rectangle in plot pixels. */
  brush: { a: number; b: number } | null
  /** A scrub is under way: Focus waits for the pointer to lift so the axis does not move under it. */
  scrubbing: boolean
  el: HTMLElement | null
  /** Called after the base layer redraws, so the React side can follow (the Back button, test hooks). */
  onView: (() => void) | null
  /** Zoom relative to "fit everything", and the axis unit at the left edge of the plot. */
  z: number
  x0: number
  w: number
  h: number
  dpr: number
  hover: number
  hoverGroup: number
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
const lanesTop = (m: Model): number => RULER + 4 + (m.mode === 'off' ? 0 : BAND + 4)
const laneY = (m: Model, track: number): number => lanesTop(m) + track * (ROW + ROW_GAP)
const plotWidth = (m: Model): number => Math.max(1, m.w - plotLeft - PAD)
const fitScale = (m: Model): number => (m.axis.total > 0 ? plotWidth(m) / m.axis.total : 1)
const scale = (m: Model): number => fitScale(m) * m.z
const toX = (m: Model, unit: number): number => plotLeft + (unit - m.x0) * scale(m)
const toUnit = (m: Model, x: number): number => m.x0 + (x - plotLeft) / scale(m)

function clampView(m: Model): void {
  m.z = Math.min(Math.max(1, MAX_PX_PER_UNIT / fitScale(m)), Math.max(1, m.z))
  const span = plotWidth(m) / scale(m)
  m.x0 = Math.max(0, Math.min(m.axis.total - span, m.x0))
}

/** Axis unit of a (fractional) playhead position. */
function unitOf(m: Model, u: number): number {
  const { left, width } = m.axis
  const n = left.length
  if (n === 0) return 0
  const p = Math.min(n - 1, Math.max(0, Math.floor(u + 1e-6)))
  return left[p] + Math.min(1, Math.max(0, u - p)) * width[p]
}

function posAtX(m: Model, x: number): number {
  return positionAtAxis(m.axis, toUnit(m, x))
}

/** Fractional step position at an axis unit. */
function posAtUnit(m: Model, unit: number): number {
  const { axis } = m
  const clamped = Math.max(0, Math.min(axis.total, unit))
  const p = positionAtAxis(axis, clamped)
  return p + Math.min(1, Math.max(0, (clamped - axis.left[p]) / axis.width[p]))
}

/** Fractional playhead position under an x coordinate, for scrubbing. */
const uAtX = (m: Model, x: number): number => posAtUnit(m, toUnit(m, x))

/** Zooms so that axis units `u0..u1` fill the plot, with `margin` (a share of the span) to either side. */
function showUnits(m: Model, u0: number, u1: number, margin: number): void {
  const span = Math.max(u1 - u0, 1e-6)
  const pad = span * margin
  m.z = m.axis.total / (span + pad * 2)
  clampView(m)
  m.x0 = u0 - pad
  clampView(m)
}

/** The step positions at the left and right edge of the plot. */
function viewPositions(m: Model): [number, number] {
  if (m.axis.left.length === 0) return [0, 0]
  const span = plotWidth(m) / scale(m)
  return [posAtUnit(m, m.x0), posAtUnit(m, m.x0 + span)]
}

function showPositions(m: Model, a: number, b: number): void {
  if (m.axis.left.length === 0) return
  showUnits(m, unitOf(m, a), unitOf(m, b), 0)
}

function remember(m: Model): void {
  m.history.push(viewPositions(m))
  if (m.history.length > HISTORY_MAX) m.history.shift()
}

function zoomBack(m: Model): boolean {
  const previous = m.history.pop()
  if (!previous) return false
  showPositions(m, previous[0], previous[1])
  m.hold = performance.now() + 2500
  request(m, 1)
  return true
}

function zoomToGroup(m: Model, index: number, remembered: boolean): void {
  const g = m.groups[index]
  if (!g) return
  if (remembered) remember(m)
  const [u0, u1] = axisSpan(m.axis, g.from, g.to)
  showUnits(m, u0, u1, 0.03)
  m.hold = performance.now() + 2500
  request(m, 1)
}

function zoomToRange(m: Model, xa: number, xb: number): void {
  const a = Math.max(0, toUnit(m, Math.min(xa, xb)))
  const b = Math.min(m.axis.total, toUnit(m, Math.max(xa, xb)))
  if (b <= a) return
  remember(m)
  showUnits(m, a, b, 0)
  m.hold = performance.now() + 2500
  request(m, 1)
}

const groupAtPlayhead = (m: Model): number => (m.groups.length === 0 ? -1 : groupIndexAt(m.groups, posOf(playhead.u)))

function rebuildAxis(m: Model): void {
  m.axis = m.focus && m.groups.length > 0 ? collapseAxis(m.derived.axis, m.groups, m.focusIdx) : m.derived.axis
}

/** Focus follows the playhead: arriving in another group expands it and collapses the one left behind. */
function refocus(m: Model): void {
  if (!m.focus || m.groups.length === 0) return
  const index = groupAtPlayhead(m)
  if (index === m.focusIdx) return
  m.focusIdx = index
  rebuildAxis(m)
  zoomToGroup(m, index, false)
  drawBase(m)
}

/** Move the playhead to the start of the previous or next group (the current group's start first, when going back). */
function jumpGroup(m: Model, dir: 1 | -1): void {
  if (m.groups.length === 0) return
  const pos = posOf(playhead.u)
  const at = groupIndexAt(m.groups, pos)
  const target = dir > 0 ? at + 1 : pos > m.groups[at].from ? at : at - 1
  const g = m.groups[target]
  if (g) seekPos(g.from)
}

const groupHit = (m: Model, y: number): boolean => m.mode !== 'off' && y >= BAND_TOP && y <= BAND_TOP + BAND + 1

function request(m: Model, flags: number): void {
  m.dirty |= flags
  if (m.frame) return
  m.frame = requestAnimationFrame(() => {
    m.frame = 0
    const dirty = m.dirty
    m.dirty = 0
    if (dirty & 1) drawBase(m)
    drawTop(m)
    m.onView?.()
  })
}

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
  const lanes: Array<{ y: number; h: number; label: string }> = TRACKS.map((track, t) => ({ y: laneY(m, t), h: ROW, label: track.label }))
  if (m.mode !== 'off') lanes.unshift({ y: BAND_TOP, h: BAND, label: GROUP_MODES.find((g) => g.id === m.mode)?.short ?? '' })
  for (const lane of lanes) {
    ctx.beginPath()
    ctx.roundRect(GUTTER - 6, lane.y, m.w - GUTTER - PAD + 6, lane.h, 6)
    ctx.fillStyle = theme.lane
    ctx.fill()
    ctx.fillStyle = theme.muted
    ctx.fillText(lane.label, 14, lane.y + lane.h / 2 + 0.5)
  }

  if (n === 0) {
    ctx.fillStyle = theme.muted
    ctx.font = `500 12px ${FONT}`
    ctx.fillText('No steps to place on the timeline.', plotLeft, laneY(m, 0) + ROW / 2)
    return
  }

  if (m.z > 1.05) {
    ctx.fillStyle = theme.muted
    ctx.font = `500 10.5px ${MONO}`
    ctx.fillText(`×${m.z < 10 ? m.z.toFixed(1) : Math.round(m.z)}`, 14, RULER - 12)
  }

  const axis = m.axis
  const sc = scale(m)
  const p0 = Math.max(0, positionAtAxis(axis, m.x0) - 1)
  const p1 = Math.min(n - 1, positionAtAxis(axis, m.x0 + plotWidth(m) / sc) + 1)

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
    const x = toX(m, axis.left[p])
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

  // Steps too narrow for a chip are counted per pixel column and drawn as a density strip.
  paintBins(m, ctx, binColumns(d.steps, d.order, axis, p0, p1, m.x0, sc, Math.ceil(plotWidth(m)) + 2, CHIP_MIN_PX))
  ctx.font = `600 11px ${FONT}`
  for (let p = p0; p <= p1; p++) {
    const w = axis.width[p] * sc
    if (w < CHIP_MIN_PX) continue
    const step = d.steps[d.order[p]]
    drawChip(ctx, m, step, toX(m, axis.left[p]), laneY(m, TRACK_INDEX[trackOf(step)]), Math.max(2, w - 1.5))
  }

  if (m.mode !== 'off') drawBand(m, ctx, p0, p1)

  // Breaks: a long silence is collapsed to a marker and its recorded length. One too thin to see is left out; the
  // group band and the density strip are what orient you at that scale.
  ctx.strokeStyle = theme.muted
  ctx.fillStyle = theme.muted
  ctx.lineWidth = 1.2
  const top = lanesTop(m)
  for (const b of axis.breaks) {
    if (b.pos < p0 || b.pos > p1 + 1) continue
    const gapStart = axis.left[b.pos - 1] + axis.width[b.pos - 1]
    const gapEnd = axis.left[b.pos]
    const gapPx = (gapEnd - gapStart) * sc
    if (gapPx < 2) continue
    const cx = toX(m, (gapStart + gapEnd) / 2)
    if (cx < plotLeft - 8 || cx > m.w - PAD + 8) continue
    ctx.globalAlpha = gapPx < 6 ? 0.35 : 0.7
    ctx.beginPath()
    for (let y = top, flip = 1; y < laneY(m, TRACKS.length - 1) + ROW; y += 5, flip = -flip) {
      const dx = gapPx < 6 ? 0 : flip * 2.5
      if (y === top) ctx.moveTo(cx + dx, y)
      else ctx.lineTo(cx + dx, y)
    }
    ctx.stroke()
    if (gapPx >= 44 && cx < m.w - PAD - 92) {
      const text = `⋯ ${formatDuration(b.ms)}`
      ctx.font = `500 10.5px ${MONO}`
      m.labels.push({ x: cx, w: ctx.measureText(text).width, text, center: true, alpha: 0.7 })
    }
  }
  ctx.globalAlpha = 1
  ctx.restore()
}

function paintBins(m: Model, ctx: CanvasRenderingContext2D, bins: ColumnBins): void {
  const { theme } = m
  let style = ''
  for (let t = 0; t < TRACKS.length; t++) {
    const y = laneY(m, t)
    const scaleTo = Math.log1p(bins.max[t]) || 1
    for (let c = 0; c < bins.cols; c++) {
      const at = t * bins.cols + c
      const count = bins.count[at]
      if (count === 0) continue
      const asked = bins.asked[at] === 1
      const color = asked ? theme.amber : theme.kinds[bins.kinds[bins.kind[at]]]
      if (color !== style) ctx.fillStyle = style = color
      // Brightness is how many steps share the column, relative to the busiest column of the lane. A question stays at
      // full strength and a little taller, so it survives any amount of zoom-out.
      ctx.globalAlpha = asked ? 1 : bins.max[t] <= 1 ? 0.9 : 0.28 + 0.72 * (Math.log1p(count) / scaleTo)
      ctx.fillRect(plotLeft + c, asked ? y + 1 : y + 3, 2, asked ? ROW - 2 : ROW - 6)
      // Failures are a red stub from the bottom edge, as tall as the share of the column that failed.
      const failed = bins.failed[at]
      if (failed > 0) {
        const stub = Math.min(ROW - 6, 3 + Math.round((failed / count) * 36))
        ctx.fillStyle = style = theme.kinds.error
        ctx.globalAlpha = 1
        ctx.fillRect(plotLeft + c, y + ROW - 3 - stub, 2, stub)
      }
    }
  }
  ctx.globalAlpha = 1
}

/** The band of group blocks: tinted runs with a label when there is room, and a mark for failures and questions. */
function drawBand(m: Model, ctx: CanvasRenderingContext2D, p0: number, p1: number): void {
  const { theme, axis } = m
  const sc = scale(m)
  let tinyCol = -1
  ctx.font = `600 11px ${FONT}`
  for (let gi = Math.max(0, groupIndexAt(m.groups, p0)); gi < m.groups.length; gi++) {
    const g = m.groups[gi]
    if (g.from > p1) break
    const x0 = toX(m, axis.left[g.from])
    const w = (axis.left[g.to] + axis.width[g.to] - axis.left[g.from]) * sc
    const dim = m.focus && gi !== m.focusIdx
    if (w < 3) {
      // Sub-pixel groups share a column: one tick for the seam, and a red stub as tall as the share of steps that
      // failed, so a run of failing groups stands out from a scatter of them.
      const col = Math.floor(x0)
      if (col !== tinyCol) {
        tinyCol = col
        ctx.fillStyle = theme.accent
        ctx.globalAlpha = gi % 2 === 0 ? 0.5 : 0.28
        ctx.fillRect(x0, BAND_TOP + 2, 1, BAND - 4)
      }
      if (g.failed > 0) {
        const stub = Math.min(BAND - 4, 3 + Math.round((g.failed / g.count) * 30))
        ctx.fillStyle = theme.kinds.error
        ctx.globalAlpha = 1
        ctx.fillRect(x0, BAND_TOP + BAND - 2 - stub, 2, stub)
      }
      continue
    }
    ctx.fillStyle = theme.accent
    ctx.globalAlpha = dim ? 0.1 : gi % 2 === 0 ? 0.26 : 0.16
    ctx.beginPath()
    ctx.roundRect(x0, BAND_TOP + 1, Math.max(2, w - 1.5), BAND - 2, 4)
    ctx.fill()
    ctx.globalAlpha = 1
    // Labels and markers follow the part of the block that is on screen, so a group that starts left of the view
    // (or runs past its right edge) keeps its name and its failure marks in sight.
    const vx0 = Math.max(x0, plotLeft)
    const vx1 = Math.min(x0 + w, m.w - PAD)
    const vw = vx1 - vx0
    if (vw < 8) continue
    // Markers for failures and questions only take room from the label when the whole label still fits; otherwise
    // a red underline says "something failed here" without costing a letter.
    const markers = (g.failed > 0 ? 9 : 0) + (g.questions > 0 ? 9 : 0)
    const markersFit = markers > 0 && (g.label.length * 6.1 + 12 + markers <= vw || vw >= 120)
    let right = vx1 - 6
    if (markersFit) {
      if (g.failed > 0) {
        ctx.fillStyle = theme.kinds.error
        ctx.beginPath()
        ctx.arc(right, BAND_TOP + BAND / 2, 2.6, 0, Math.PI * 2)
        ctx.fill()
        right -= 9
      }
      if (g.questions > 0) {
        ctx.fillStyle = theme.amber
        diamond(ctx, right, BAND_TOP + BAND / 2, 3.4)
        ctx.fill()
        right -= 9
      }
    } else if (g.failed > 0) {
      ctx.fillStyle = theme.kinds.error
      ctx.globalAlpha = 0.9
      ctx.fillRect(vx0 + 3, BAND_TOP + BAND - 3, Math.max(2, vw - 7.5), 2)
      ctx.globalAlpha = 1
    }
    const room = Math.floor((right - vx0 - 8) / 6.1)
    if (!dim && room >= 3) {
      ctx.fillStyle = theme.text
      const label = g.label
      ctx.fillText(label.length > room ? `${label.slice(0, Math.max(1, room - 1))}…` : label, vx0 + 6, BAND_TOP + BAND / 2 + 0.5)
    }
  }
  ctx.globalAlpha = 1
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
    for (let t = 0; t < TRACKS.length; t++) ctx.fillRect(plotLeft - 4, laneY(m, t), reach, ROW)
    if (m.mode !== 'off') ctx.fillRect(plotLeft - 4, BAND_TOP, reach, BAND)
    ctx.globalAlpha = 1
  }

  const p = Math.min(n - 1, Math.floor(u + 1e-6))
  const step = d.steps[d.order[p]]
  const outline = (pos: number, color: string, width: number): void => {
    const s = d.steps[d.order[pos]]
    const ox = toX(m, m.axis.left[pos])
    const ow = Math.max(4, m.axis.width[pos] * sc - 1.5)
    ctx.beginPath()
    ctx.roundRect(ox - 1.5, laneY(m, TRACK_INDEX[trackOf(s)]) - 1.5, ow + 3, ROW + 3, 6)
    ctx.strokeStyle = color
    ctx.lineWidth = width
    ctx.stroke()
  }
  const outlineGroup = (index: number, color: string, width: number): void => {
    const g = m.groups[index]
    if (!g) return
    const gx = toX(m, m.axis.left[g.from])
    const gw = (m.axis.left[g.to] + m.axis.width[g.to] - m.axis.left[g.from]) * sc
    if (gw < 3) return
    ctx.beginPath()
    ctx.roundRect(gx - 1, BAND_TOP - 1, gw, BAND + 2, 5)
    ctx.strokeStyle = color
    ctx.lineWidth = width
    ctx.stroke()
  }
  if (m.mode !== 'off' && m.groups.length > 0) {
    if (m.hoverGroup >= 0) outlineGroup(m.hoverGroup, theme.text, 1)
    outlineGroup(groupIndexAt(m.groups, p), theme.accent, 1.5)
  }
  if (m.hover >= 0 && m.hover < n && m.hover !== p) outline(m.hover, theme.text, 1)
  outline(p, theme.accent, 2)

  if (m.brush) {
    const left = Math.max(plotLeft, Math.min(m.brush.a, m.brush.b))
    const right = Math.min(m.w - PAD, Math.max(m.brush.a, m.brush.b))
    ctx.fillStyle = theme.accent
    ctx.globalAlpha = 0.18
    ctx.fillRect(left, RULER - 2, right - left, m.h - RULER)
    ctx.globalAlpha = 0.9
    ctx.fillRect(left - 0.5, RULER - 2, 1.5, m.h - RULER)
    ctx.fillRect(right - 0.5, RULER - 2, 1.5, m.h - RULER)
    ctx.globalAlpha = 1
  }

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
  axis: derived.axis,
  groups: [],
  mode: 'off',
  focus: false,
  focusIdx: -1,
  history: [],
  brush: null,
  scrubbing: false,
  el: null,
  onView: null,
  z: 1,
  x0: 0,
  w: 0,
  h: 0,
  dpr: 1,
  hover: -1,
  hoverGroup: -1,
  hold: 0,
  theme,
  scheme,
  labels: [],
  base: null,
  top: null,
  frame: 0,
  dirty: 0
})

type Tip = { kind: 'step'; pos: number; x: number } | { kind: 'group'; index: number; x: number }

interface Drag {
  id: number
  startX: number
  /** Where the drag began, in plot pixels. */
  from: number
  moved: boolean
  /** Dragging out a range to zoom to, rather than scrubbing the playhead. */
  brush: boolean
  /** The drag began on the group band, so a click without movement zooms to that group. */
  band: boolean
}

/** What the pointer is over: a group on the band, a collapsed group in a lane, or one step. */
function hoverAt(m: Model, x: number, y: number): { pos: number; group: number } {
  if (x < plotLeft - 4 || x > m.w - PAD) return { pos: -1, group: -1 }
  const pos = posAtX(m, x)
  const group = m.groups.length > 0 ? groupIndexAt(m.groups, pos) : -1
  if (groupHit(m, y)) return { pos: -1, group }
  if (m.focus && group >= 0 && group !== m.focusIdx) return { pos: -1, group }
  return { pos, group: -1 }
}

function Timeline({ derived }: { derived: Derived }): ReactElement {
  const box = useRef<HTMLDivElement>(null)
  const baseCanvas = useRef<HTMLCanvasElement>(null)
  const topCanvas = useRef<HTMLCanvasElement>(null)
  const model = useRef<Model | null>(null)
  const drag = useRef<Drag | null>(null)
  const [tip, setTip] = useState<Tip | null>(null)
  const [canBack, setCanBack] = useState(false)
  const pos = useTrace((s) => s.pos)
  const scheme = useTrace((s) => s.scheme)
  const mode = useTrace((s) => s.timelineGroup)
  const focus = useTrace((s) => s.timelineFocus) && mode !== 'off'
  const length = derived.order.length
  const current = length > 0 ? derived.steps[derived.order[Math.min(pos, length - 1)]] : undefined
  const groups = useMemo(() => buildGroups(derived.steps, derived.order, mode), [derived, mode])
  const currentGroup = groups.length > 0 ? groups[groupIndexAt(groups, Math.min(pos, length - 1))] : undefined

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
    m.el = el
    m.base = base.getContext('2d')
    m.top = top.getContext('2d')
    m.onView = () => {
      setCanBack(m.history.length > 0)
      el.dataset.zoom = m.z.toFixed(2)
      el.dataset.groups = String(m.groups.length)
      el.dataset.focusGroup = String(m.focusIdx)
      const [a, b] = viewPositions(m)
      el.dataset.viewFrom = String(Math.floor(a))
      el.dataset.viewTo = String(Math.ceil(b))
    }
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
      if (!m.scrubbing) refocus(m)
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
      m.onView = null
    }
  }, [])

  useEffect(() => {
    const m = model.current
    if (!m) return
    const sameSession = m.derived.steps === derived.steps
    const sameOrder = m.derived === derived
    const wasFocus = m.focus
    // Remembered views are positions in the old order, so a filter or tab change makes them point at other steps.
    if (!sameOrder) m.history = []
    // A change of grouping or Focus keeps the same steps in the same order, so the view can be kept by step position.
    const view = sameOrder ? viewPositions(m) : null
    m.derived = derived
    m.hover = -1
    m.hoverGroup = -1
    m.mode = mode
    m.focus = focus
    m.groups = groups
    m.focusIdx = focus ? groupAtPlayhead(m) : -1
    rebuildAxis(m)
    if (!sameSession) {
      m.z = 1
      m.x0 = 0
    } else if (focus && !wasFocus) zoomToGroup(m, m.focusIdx, false)
    else if (view) showPositions(m, view[0], view[1])
    clampView(m)
    setTip(null)
    request(m, 1)
  }, [derived, mode, focus, groups])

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
    const rect = e.currentTarget.getBoundingClientRect()
    const x = e.clientX - rect.left
    if (x < GUTTER - 6) return
    e.currentTarget.setPointerCapture(e.pointerId)
    const band = groupHit(m, e.clientY - rect.top)
    drag.current = { id: e.pointerId, startX: e.clientX, from: x, moved: false, brush: band || e.shiftKey, band }
    m.hold = performance.now() + 2500
    m.hover = -1
    m.hoverGroup = -1
    setTip(null)
    if (!drag.current.brush) seekPos(posAtX(m, x))
  }

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const m = model.current
    if (!m || length === 0) return
    const rect = e.currentTarget.getBoundingClientRect()
    const x = e.clientX - rect.left
    const d = drag.current
    if (d && d.id === e.pointerId) {
      if (!d.moved && Math.abs(e.clientX - d.startX) < 4) return
      d.moved = true
      m.hold = performance.now() + 2500
      if (d.brush) {
        m.brush = { a: d.from, b: Math.max(plotLeft, Math.min(m.w - PAD, x)) }
        drawTop(m)
      } else {
        m.scrubbing = true
        scrubTo(uAtX(m, x))
      }
      return
    }
    const over = hoverAt(m, x, e.clientY - rect.top)
    if (over.pos !== m.hover || over.group !== m.hoverGroup) {
      m.hover = over.pos
      m.hoverGroup = over.group
      drawTop(m)
      if (over.group >= 0) setTip({ kind: 'group', index: over.group, x: Math.max(0, Math.min(m.w - 250, toX(m, m.axis.left[m.groups[over.group].from]))) })
      else if (over.pos >= 0) setTip({ kind: 'step', pos: over.pos, x: Math.max(0, Math.min(m.w - 250, toX(m, m.axis.left[over.pos]))) })
      else setTip(null)
    }
  }

  const endDrag = (e: ReactPointerEvent<HTMLDivElement>, cancelled: boolean): void => {
    const d = drag.current
    if (!d || d.id !== e.pointerId) return
    drag.current = null
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
    const m = model.current
    if (!m) return
    const brush = m.brush
    m.brush = null
    m.scrubbing = false
    if (cancelled) {
      drawTop(m)
      return
    }
    if (!d.brush) {
      refocus(m)
      return
    }
    const x = e.clientX - e.currentTarget.getBoundingClientRect().left
    if (d.moved && brush && Math.abs(brush.b - brush.a) >= BRUSH_MIN_PX) zoomToRange(m, brush.a, brush.b)
    else if (!d.moved && d.band) {
      const index = groupIndexAt(m.groups, posAtX(m, x))
      const g = m.groups[index]
      if (g) {
        remember(m)
        seekPos(g.from)
        zoomToGroup(m, index, false)
      }
    } else if (!d.moved) seekPos(posAtX(m, x))
    drawTop(m)
  }

  const onPointerLeave = (): void => {
    const m = model.current
    if (!m || (m.hover < 0 && m.hoverGroup < 0)) return
    m.hover = -1
    m.hoverGroup = -1
    drawTop(m)
    setTip(null)
  }

  const zoomButton = (factor: number | 'fit' | 'back') => (): void => {
    const m = model.current
    if (!m || length === 0) return
    if (factor === 'back') zoomBack(m)
    else if (factor === 'fit') {
      if (m.z > 1) remember(m)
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
      case 'ArrowUp':
      case 'ArrowDown':
        if (!m || m.groups.length === 0) return
        jumpGroup(m, e.key === 'ArrowDown' ? 1 : -1)
        break
      case 'Escape':
        // Playback keeps its Escape-to-pause. Otherwise undo the last zoom; with nothing to undo the key goes on.
        if (playhead.playing || !m || !zoomBack(m)) return
        break
      default:
        return
    }
    e.preventDefault()
  }

  const tipStep = tip?.kind === 'step' ? derived.steps[derived.order[tip.pos]] : undefined
  const tipGroupIndex = tip?.kind === 'group' ? tip.index : -1
  const tipGroup = groups[tipGroupIndex]
  const valueText = current
    ? `Step ${pos + 1} of ${length}${currentGroup ? `, in ${currentGroup.label}` : ''}: ${stepLabel(current)}, ${current.title}`
    : 'No steps'

  return (
    <div className="timeline-wrap">
      <div
        ref={box}
        className="timeline"
        style={mode === 'off' ? undefined : { height: BASE_HEIGHT + BAND + 4 }}
        data-group-mode={mode}
        data-focus={focus ? 'on' : 'off'}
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
        onPointerUp={(e) => endDrag(e, false)}
        onPointerCancel={(e) => endDrag(e, true)}
        onPointerLeave={onPointerLeave}
        onKeyDown={onKeyDown}
      >
        <canvas ref={baseCanvas} aria-hidden="true" />
        <canvas ref={topCanvas} aria-hidden="true" />
      </div>
      {tip && tipGroup && (
        <div className="tl-tip" style={{ left: tip.x }} aria-hidden="true">
          <strong>{tipGroup.label}</strong>
          <span>{tipGroup.sub}</span>
          <span className="tl-tip-meta">
            {formatOffset(tipGroup.t0 - derived.t0)} · {tipGroup.count.toLocaleString('en-US')} {tipGroup.count === 1 ? 'step' : 'steps'}
            {tipGroup.t1 > tipGroup.t0 ? ` · ${formatDuration(tipGroup.t1 - tipGroup.t0)}` : ''}
            {tipGroup.failed > 0 ? ` · ${tipGroup.failed.toLocaleString('en-US')} failed` : ''}
            {tipGroup.questions > 0 ? ` · ${tipGroup.questions.toLocaleString('en-US')} asked` : ''}
          </span>
          <span className="tl-tip-meta">{focus && tipGroupIndex !== groupIndexAt(groups, pos) ? 'Click to expand' : 'Click to zoom to this group'}</span>
        </div>
      )}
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
        <button
          type="button"
          className="icon-button icon-button-small"
          onClick={zoomButton('back')}
          disabled={!canBack}
          aria-label="Back to the previous view"
          title="Back to the previous view (Esc)"
        >
          <Glyph name="undo" size={14} />
        </button>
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
  const group = useTrace((s) => s.timelineGroup)
  const focus = useTrace((s) => s.timelineFocus) && group !== 'off'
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
          <label className="group-select">
            <span className="sr-only">Group the timeline</span>
            <select
              value={group}
              onChange={(e) => setTimelineGroup(e.target.value as GroupMode)}
              disabled={length === 0}
              aria-label="Group the timeline"
              title="Group the timeline by prompt, session, agent or day (G)"
            >
              {GROUP_MODES.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.label}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            role="switch"
            aria-checked={focus}
            className="switch"
            disabled={length === 0 || group === 'off'}
            onClick={toggleTimelineFocus}
            title="Collapse every group except the one at the playhead (C)"
          >
            <span className="switch-track" aria-hidden="true">
              <span className="switch-knob" />
            </span>
            <span>Focus</span>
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
