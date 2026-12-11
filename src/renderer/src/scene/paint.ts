// Painting for the paper cutouts. Everything is drawn with the 2D canvas API from recorded fields only, so imported text
// stays inert pixels (never markup). Original artwork: flat shapes, soft shadows, die-cut borders.
import { CanvasTexture, LinearFilter, LinearMipmapLinearFilter, RepeatWrapping, SRGBColorSpace, type Texture } from 'three'
import { formatDuration } from '@core/format'
import { isQuestion } from '@core/playback'
import type { TraceStep } from '@core/types'
import { CARD_KIND, CARD_KIND_INK, FONT, MONO, PAPER, extSwatch } from './theme'

export const CARD_PX_W = 288
export const CARD_PX_H = 360

type Ctx = CanvasRenderingContext2D

function make(w: number, h: number): [HTMLCanvasElement, Ctx] {
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('2D canvas is unavailable')
  return [canvas, ctx]
}

/** Deterministic pseudo-random sequence so a card always looks the same. */
export function rng(seed: number): () => number {
  let a = (seed * 2654435761) >>> 0 || 1
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const font = (weight: number | string, px: number, mono = false): string => `${weight} ${px}px ${mono ? MONO : FONT}`

function fitPx(ctx: Ctx, text: string, maxW: number, weight: number, start: number, min: number, mono = false): number {
  let px = start
  ctx.font = font(weight, px, mono)
  while (px > min && ctx.measureText(text).width > maxW) {
    px -= 2
    ctx.font = font(weight, px, mono)
  }
  return px
}

function ellipsize(ctx: Ctx, text: string, maxW: number, middle: boolean): string {
  if (ctx.measureText(text).width <= maxW) return text
  for (let keep = text.length - 1; keep > 3; keep--) {
    const t = middle ? text.slice(0, Math.ceil(keep * 0.6)) + '…' + text.slice(text.length - Math.floor(keep * 0.4)) : text.slice(0, keep) + '…'
    if (ctx.measureText(t).width <= maxW) return t
  }
  return text.slice(0, 2) + '…'
}

function wrap(ctx: Ctx, text: string, maxW: number, maxLines: number): string[] {
  const words = text.replace(/\s+/g, ' ').trim().split(' ')
  const lines: string[] = []
  let line = ''
  for (let i = 0; i < words.length; i++) {
    const next = line ? `${line} ${words[i]}` : words[i]
    if (ctx.measureText(next).width <= maxW || !line) {
      line = next
      continue
    }
    lines.push(line)
    line = words[i]
    if (lines.length === maxLines - 1) {
      line = words.slice(i).join(' ')
      break
    }
  }
  if (line) lines.push(line)
  return lines.slice(0, maxLines).map((l, i, all) => (i === all.length - 1 || ctx.measureText(l).width > maxW ? ellipsize(ctx, l, maxW, false) : l))
}

function rr(ctx: Ctx, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath()
  ctx.roundRect(x, y, w, h, r)
}

// --- glyphs ----------------------------------------------------------------------------------------------------------

function glyphTerminal(ctx: Ctx, cx: number, cy: number, s: number, color: string): void {
  ctx.strokeStyle = color
  ctx.lineWidth = s * 0.11
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.beginPath()
  ctx.moveTo(cx - s * 0.3, cy - s * 0.2)
  ctx.lineTo(cx - s * 0.05, cy + s * 0.02)
  ctx.lineTo(cx - s * 0.3, cy + s * 0.24)
  ctx.moveTo(cx + s * 0.02, cy + s * 0.26)
  ctx.lineTo(cx + s * 0.32, cy + s * 0.26)
  ctx.stroke()
}

function glyphSearch(ctx: Ctx, cx: number, cy: number, s: number, color: string): void {
  ctx.strokeStyle = color
  ctx.lineWidth = s * 0.11
  ctx.lineCap = 'round'
  ctx.beginPath()
  ctx.arc(cx - s * 0.05, cy - s * 0.06, s * 0.22, 0, Math.PI * 2)
  ctx.moveTo(cx + s * 0.12, cy + s * 0.11)
  ctx.lineTo(cx + s * 0.32, cy + s * 0.31)
  ctx.stroke()
}

function glyphCheck(ctx: Ctx, cx: number, cy: number, s: number, color: string): void {
  ctx.strokeStyle = color
  ctx.lineWidth = s * 0.13
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.beginPath()
  ctx.moveTo(cx - s * 0.28, cy + s * 0.02)
  ctx.lineTo(cx - s * 0.08, cy + s * 0.23)
  ctx.lineTo(cx + s * 0.3, cy - s * 0.2)
  ctx.stroke()
}

function glyphCross(ctx: Ctx, cx: number, cy: number, s: number, color: string): void {
  ctx.strokeStyle = color
  ctx.lineWidth = s * 0.13
  ctx.lineCap = 'round'
  ctx.beginPath()
  ctx.moveTo(cx - s * 0.22, cy - s * 0.22)
  ctx.lineTo(cx + s * 0.22, cy + s * 0.22)
  ctx.moveTo(cx + s * 0.22, cy - s * 0.22)
  ctx.lineTo(cx - s * 0.22, cy + s * 0.22)
  ctx.stroke()
}

function glyphSpark(ctx: Ctx, cx: number, cy: number, s: number, color: string): void {
  ctx.fillStyle = color
  ctx.beginPath()
  const r = s * 0.34
  const k = s * 0.08
  ctx.moveTo(cx, cy - r)
  ctx.quadraticCurveTo(cx + k, cy - k, cx + r, cy)
  ctx.quadraticCurveTo(cx + k, cy + k, cx, cy + r)
  ctx.quadraticCurveTo(cx - k, cy + k, cx - r, cy)
  ctx.quadraticCurveTo(cx - k, cy - k, cx, cy - r)
  ctx.fill()
}

function glyphBubble(ctx: Ctx, cx: number, cy: number, s: number, color: string): void {
  ctx.fillStyle = color
  rr(ctx, cx - s * 0.32, cy - s * 0.26, s * 0.64, s * 0.42, s * 0.12)
  ctx.fill()
  ctx.beginPath()
  ctx.moveTo(cx - s * 0.12, cy + s * 0.1)
  ctx.lineTo(cx - s * 0.2, cy + s * 0.3)
  ctx.lineTo(cx + s * 0.06, cy + s * 0.12)
  ctx.fill()
}

function glyphDoc(ctx: Ctx, cx: number, cy: number, s: number, color: string): void {
  ctx.strokeStyle = color
  ctx.lineWidth = s * 0.08
  ctx.lineJoin = 'round'
  ctx.beginPath()
  ctx.moveTo(cx - s * 0.22, cy - s * 0.3)
  ctx.lineTo(cx + s * 0.06, cy - s * 0.3)
  ctx.lineTo(cx + s * 0.22, cy - s * 0.14)
  ctx.lineTo(cx + s * 0.22, cy + s * 0.3)
  ctx.lineTo(cx - s * 0.22, cy + s * 0.3)
  ctx.closePath()
  ctx.moveTo(cx + s * 0.06, cy - s * 0.3)
  ctx.lineTo(cx + s * 0.06, cy - s * 0.14)
  ctx.lineTo(cx + s * 0.22, cy - s * 0.14)
  ctx.stroke()
}

function tile(ctx: Ctx, cx: number, cy: number, size: number, fill: string): void {
  ctx.save()
  ctx.shadowColor = `rgba(${PAPER.shadow}, 0.28)`
  ctx.shadowBlur = 10
  ctx.shadowOffsetY = 5
  ctx.fillStyle = fill
  rr(ctx, cx - size / 2, cy - size / 2, size, size, size * 0.22)
  ctx.fill()
  ctx.restore()
}

function pill(ctx: Ctx, cx: number, cy: number, text: string, bg: string, fg: string, px = 19, dashed = false): void {
  ctx.font = font(700, px)
  const w = ctx.measureText(text).width + px * 1.3
  rr(ctx, cx - w / 2, cy - px * 0.85, w, px * 1.7, px * 0.85)
  ctx.fillStyle = bg
  ctx.fill()
  if (dashed) {
    ctx.setLineDash([5, 4])
    ctx.strokeStyle = fg
    ctx.lineWidth = 2
    ctx.stroke()
    ctx.setLineDash([])
  }
  ctx.fillStyle = fg
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText(text, cx, cy + 1)
}

// --- cards -----------------------------------------------------------------------------------------------------------

function opLabel(step: TraceStep): string {
  switch (step.kind) {
    case 'read':
      return 'READ'
    case 'edit':
      return step.op === 'create' ? 'CREATE' : 'EDIT'
    case 'command':
      return step.flags.some((f) => f.id === 'validation') ? 'CHECK' : 'RUN'
    case 'search':
      return 'SEARCH'
    case 'skill':
      return 'SKILL'
    case 'prompt':
      return 'YOU'
    case 'reply':
      return 'COPILOT'
    case 'input':
      return isQuestion(step) ? 'QUESTION' : step.op === 'interrupt' ? 'STOPPED' : 'INPUT'
    case 'agent':
      return 'AGENT'
    case 'quiet':
      return 'GAP'
    case 'error':
      return 'ERROR'
    default:
      return step.op.toUpperCase().slice(0, 9)
  }
}

function cardBody(ctx: Ctx, seed: number, tint: string | null): void {
  const rand = rng(seed + 11)
  // Cardboard thickness peeking out on the left and bottom, then the paper face.
  ctx.fillStyle = PAPER.cardboard
  rr(ctx, 7, 18, 262, 332, 22)
  ctx.fill()
  const g = ctx.createLinearGradient(0, 10, 0, 342)
  g.addColorStop(0, PAPER.cardTop)
  g.addColorStop(1, PAPER.cardBottom)
  ctx.fillStyle = g
  rr(ctx, 14, 10, 262, 332, 22)
  ctx.fill()
  if (tint) {
    ctx.fillStyle = tint
    rr(ctx, 14, 10, 262, 332, 22)
    ctx.fill()
  }
  ctx.save()
  rr(ctx, 14, 10, 262, 332, 22)
  ctx.clip()
  ctx.strokeStyle = PAPER.cardFibre
  ctx.lineWidth = 1
  for (let i = 0; i < 60; i++) {
    const x = 14 + rand() * 262
    const y = 10 + rand() * 332
    ctx.beginPath()
    ctx.moveTo(x, y)
    ctx.lineTo(x + (rand() - 0.5) * 14, y + (rand() - 0.5) * 6)
    ctx.stroke()
  }
  ctx.restore()
  ctx.strokeStyle = PAPER.cardEdge
  ctx.lineWidth = 2
  rr(ctx, 14, 10, 262, 332, 22)
  ctx.stroke()
}

function paintFileTile(ctx: Ctx, step: TraceStep): void {
  const ext = step.ext
  const sw = extSwatch(ext)
  tile(ctx, 144, 98, 108, sw.bg)
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  if (ext) {
    const label = ext.toUpperCase().slice(0, 4)
    ctx.fillStyle = sw.fg
    ctx.font = font(800, label.length <= 2 ? 50 : label.length === 3 ? 40 : 30)
    ctx.fillText(label, 144, 100)
  } else {
    glyphDoc(ctx, 144, 98, 108, sw.fg)
  }
  const name = step.primaryPath ? step.primaryPath.split('/').pop() || step.title : step.title
  const px = fitPx(ctx, name, 232, 700, 34, 20)
  ctx.font = font(700, px)
  ctx.fillStyle = PAPER.ink
  ctx.fillText(ellipsize(ctx, name, 232, true), 144, 192)
  if (step.kind === 'edit' && step.lines) {
    ctx.font = font(700, 30)
    const add = `+${step.lines.add}`
    const del = `−${step.lines.del}`
    const wa = ctx.measureText(add).width
    const wd = ctx.measureText(del).width
    const x0 = 144 - (wa + wd + 16) / 2
    ctx.textAlign = 'left'
    ctx.fillStyle = PAPER.pass
    ctx.fillText(add, x0, 238)
    ctx.fillStyle = PAPER.fail
    ctx.fillText(del, x0 + wa + 16, 238)
  } else if (step.paths.length > 1) {
    ctx.fillStyle = PAPER.inkSoft
    ctx.font = font(600, 24)
    ctx.fillText(`${step.paths.length} files`, 144, 238)
  }
}

function paintToolTile(ctx: Ctx, step: TraceStep): void {
  const validation = step.flags.some((f) => f.id === 'validation')
  const failed = step.status === 'failed'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  if (step.kind === 'command') {
    tile(ctx, 144, 98, 108, validation ? (failed ? PAPER.fail : PAPER.pass) : PAPER.ink)
    if (validation) (failed ? glyphCross : glyphCheck)(ctx, 144, 98, 108, '#ffffff')
    else glyphTerminal(ctx, 144, 98, 108, '#f3ede0')
  } else if (step.kind === 'search') {
    tile(ctx, 144, 98, 108, CARD_KIND.search)
    glyphSearch(ctx, 144, 98, 108, '#ffffff')
  } else if (step.kind === 'skill') {
    tile(ctx, 144, 98, 108, CARD_KIND.skill)
    glyphSpark(ctx, 144, 98, 108, '#ffffff')
  } else if (step.kind === 'prompt') {
    tile(ctx, 144, 98, 108, CARD_KIND.prompt)
    glyphBubble(ctx, 144, 98, 108, '#ffffff')
  } else if (step.kind === 'reply') {
    tile(ctx, 144, 98, 108, CARD_KIND.other)
    glyphBubble(ctx, 144, 98, 108, '#ffffff')
  } else if (step.kind === 'error') {
    tile(ctx, 144, 98, 108, CARD_KIND.error)
    glyphCross(ctx, 144, 98, 108, '#ffffff')
  } else {
    tile(ctx, 144, 98, 108, CARD_KIND.other)
    glyphDoc(ctx, 144, 98, 108, '#ffffff')
  }

  const title = step.kind === 'skill' ? (step.skill?.name ?? step.title) : step.title
  ctx.fillStyle = PAPER.ink
  ctx.font = font(650, 27)
  const lines = wrap(ctx, title, 226, step.kind === 'prompt' || step.kind === 'reply' ? 4 : 3)
  const top = 176
  lines.forEach((line, i) => ctx.fillText(line, 144, top + i * 31))
  const sub: string[] = []
  if (step.kind === 'command' && step.exitCode !== undefined && step.exitCode !== 0) sub.push(`exit ${step.exitCode}`)
  else if (step.t1 > step.t0 && step.kind !== 'prompt' && step.kind !== 'reply') sub.push(formatDuration(step.t1 - step.t0))
  if (sub.length > 0 && lines.length < 4) {
    ctx.fillStyle = PAPER.inkSoft
    ctx.font = font(600, 23, true)
    ctx.fillText(sub.join(' · '), 144, top + lines.length * 31 + 8)
  }
}

function paintFlag(ctx: Ctx, step: TraceStep): void {
  const question = isQuestion(step)
  // Pole and banner, as in the approved flag marker.
  ctx.fillStyle = PAPER.cardboard
  ctx.fillRect(48, 50, 12, 236)
  ctx.save()
  ctx.shadowColor = `rgba(${PAPER.shadow}, 0.3)`
  ctx.shadowBlur = 10
  ctx.shadowOffsetY = 5
  ctx.fillStyle = PAPER.flag
  ctx.beginPath()
  ctx.moveTo(54, 50)
  ctx.lineTo(262, 40)
  ctx.lineTo(262, 188)
  ctx.lineTo(54, 196)
  ctx.closePath()
  ctx.fill()
  ctx.restore()
  ctx.fillStyle = PAPER.flagFold
  ctx.beginPath()
  ctx.moveTo(54, 50)
  ctx.lineTo(80, 49)
  ctx.lineTo(80, 195)
  ctx.lineTo(54, 196)
  ctx.closePath()
  ctx.fill()
  ctx.save()
  ctx.translate(166, 116)
  ctx.rotate(-0.04)
  ctx.fillStyle = PAPER.ink
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.font = font(800, question ? 96 : 76)
  ctx.fillText(question ? '?' : '!', 0, -12)
  ctx.font = font(750, 25)
  ctx.fillText(question ? 'Input requested' : step.op === 'interrupt' ? 'Stopped' : 'Input', 0, 52)
  ctx.restore()
  // Striped barrier at the base of the pole.
  ctx.save()
  ctx.beginPath()
  ctx.rect(40, 232, 204, 40)
  ctx.clip()
  ctx.fillStyle = PAPER.barrier
  ctx.fillRect(40, 232, 204, 40)
  ctx.fillStyle = PAPER.barrierStripe
  for (let x = 30; x < 260; x += 44) {
    ctx.beginPath()
    ctx.moveTo(x, 272)
    ctx.lineTo(x + 20, 272)
    ctx.lineTo(x + 40, 232)
    ctx.lineTo(x + 20, 232)
    ctx.fill()
  }
  ctx.restore()
  ctx.strokeStyle = PAPER.cardEdge
  ctx.lineWidth = 2
  ctx.strokeRect(40, 232, 204, 40)
  const text = (question ? step.title : (step.detail ?? step.title)) || ''
  if (text) {
    ctx.fillStyle = PAPER.ink
    ctx.font = font(650, 22)
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    const lines = wrap(ctx, text, 232, 2)
    lines.forEach((l, i) => ctx.fillText(l, 144, 298 + i * 26))
  }
}

function paintQuiet(ctx: Ctx, step: TraceStep): void {
  ctx.save()
  rr(ctx, 14, 10, 262, 332, 22)
  ctx.clip()
  ctx.strokeStyle = PAPER.quietStripe
  ctx.lineWidth = 6
  for (let x = -340; x < 300; x += 26) {
    ctx.beginPath()
    ctx.moveTo(x, 360)
    ctx.lineTo(x + 340, 0)
    ctx.stroke()
  }
  ctx.restore()
  ctx.setLineDash([12, 9])
  ctx.strokeStyle = PAPER.quietDash
  ctx.lineWidth = 4
  rr(ctx, 22, 18, 246, 316, 18)
  ctx.stroke()
  ctx.setLineDash([])
  ctx.fillStyle = PAPER.label
  rr(ctx, 40, 110, 210, 130, 16)
  ctx.fill()
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillStyle = PAPER.ink
  ctx.font = font(750, 30)
  ctx.fillText('Quiet', 144, 144)
  ctx.font = font(600, 23)
  ctx.fillStyle = PAPER.inkSoft
  const ms = Math.max(0, step.t1 - step.t0)
  ctx.fillText(`No records for`, 144, 184)
  ctx.fillText(formatDuration(ms), 144, 212)
}

function overlays(ctx: Ctx, step: TraceStep): void {
  if (step.status === 'failed') {
    ctx.strokeStyle = PAPER.danger
    ctx.lineWidth = 6
    rr(ctx, 14, 10, 262, 332, 22)
    ctx.stroke()
    ctx.save()
    ctx.translate(196, 286)
    ctx.rotate(-0.17)
    ctx.fillStyle = PAPER.label
    rr(ctx, -74, -24, 148, 48, 8)
    ctx.fill()
    ctx.strokeStyle = PAPER.danger
    ctx.lineWidth = 5
    rr(ctx, -74, -24, 148, 48, 8)
    ctx.stroke()
    ctx.fillStyle = PAPER.danger
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.font = font(850, 32)
    ctx.fillText('FAILED', 0, 2)
    ctx.restore()
  } else if (step.status === 'unfinished') {
    ctx.setLineDash([14, 10])
    ctx.strokeStyle = PAPER.inkSoft
    ctx.lineWidth = 5
    rr(ctx, 20, 16, 250, 320, 18)
    ctx.stroke()
    ctx.setLineDash([])
    pill(ctx, 144, 286, 'UNFINISHED', PAPER.pillIdle, PAPER.inkSoft, 20, true)
  }
  const retry = step.flags.some((f) => f.id === 'retry')
  const correction = step.flags.some((f) => f.id === 'course-correction')
  if (retry) pill(ctx, 224, 36, 'RETRY', PAPER.pillRetry, PAPER.pillRetryInk, 19)
  else if (correction) pill(ctx, 198, 36, 'CORRECTION', PAPER.pillFix, PAPER.pillFixInk, 18, true)
}

export function paintCard(step: TraceStep): HTMLCanvasElement {
  const [canvas, ctx] = make(CARD_PX_W, CARD_PX_H)
  const flag = step.kind === 'input'
  if (step.kind === 'quiet') {
    cardBody(ctx, step.index, PAPER.cardQuiet)
    paintQuiet(ctx, step)
  } else if (flag) {
    cardBody(ctx, step.index, null)
    paintFlag(ctx, step)
  } else {
    cardBody(ctx, step.index, null)
    if (step.kind === 'read' || step.kind === 'edit') paintFileTile(ctx, step)
    else paintToolTile(ctx, step)
    if (step.status !== 'failed' && step.status !== 'unfinished') {
      // Operation tag at the foot of the card: the kind's colour as a tint, its ink-shaded twin as the text.
      pill(ctx, 144, 312, opLabel(step), CARD_KIND[step.kind] + '2e', CARD_KIND_INK[step.kind], 20)
    }
  }
  overlays(ctx, step)
  return canvas
}

/** A blank card shown for the few frames before a card's own picture is painted. */
export function paintPlaceholder(): HTMLCanvasElement {
  const [canvas, ctx] = make(CARD_PX_W, CARD_PX_H)
  cardBody(ctx, 7, null)
  return canvas
}

// --- avatar ----------------------------------------------------------------------------------------------------------

export type Mood = 'idle' | 'wait' | 'error' | 'done'
export const MOODS: Mood[] = ['idle', 'wait', 'error', 'done']

function headPath(ctx: Ctx): void {
  const w = 164
  const h = 140
  ctx.beginPath()
  ctx.roundRect(-w / 2, -h / 2, w, h, 54)
  ctx.roundRect(-w / 2 - 16, -26, 26, 54, 12)
  ctx.roundRect(w / 2 - 10, -26, 26, 54, 12)
}

/** Draws the head centred on the origin, about 230 units wide including its die-cut border. */
function drawAvatar(ctx: Ctx, mood: Mood): void {
  // Die-cut border: the silhouette stroked thick in cream, with a faint cardboard outline.
  ctx.save()
  ctx.shadowColor = PAPER.avatarShadow
  ctx.shadowBlur = 12
  ctx.shadowOffsetY = 7
  headPath(ctx)
  ctx.lineJoin = 'round'
  ctx.lineWidth = 30
  ctx.strokeStyle = PAPER.cardboard
  ctx.stroke()
  ctx.fillStyle = PAPER.cardboard
  ctx.fill()
  ctx.restore()
  headPath(ctx)
  ctx.lineWidth = 24
  ctx.strokeStyle = PAPER.paper
  ctx.stroke()
  ctx.fillStyle = PAPER.paper
  ctx.fill()

  const hg = ctx.createLinearGradient(0, -70, 0, 70)
  hg.addColorStop(0, PAPER.avatarHeadTop)
  hg.addColorStop(1, PAPER.avatarHeadBottom)
  ctx.fillStyle = hg
  ctx.beginPath()
  ctx.roundRect(-82, -70, 164, 140, 54)
  ctx.fill()
  ctx.fillStyle = PAPER.avatarEar
  ctx.beginPath()
  ctx.roundRect(-98, -24, 22, 50, 10)
  ctx.roundRect(76, -24, 22, 50, 10)
  ctx.fill()

  // Goggles: a dark visor with an accent rim and two eyes.
  ctx.fillStyle = PAPER.avatarVisor
  ctx.beginPath()
  ctx.roundRect(-66, -42, 132, 70, 35)
  ctx.fill()
  ctx.strokeStyle = PAPER.accent
  ctx.lineWidth = 9
  ctx.stroke()

  ctx.fillStyle = PAPER.paper
  ctx.strokeStyle = PAPER.paper
  ctx.lineCap = 'round'
  const ex = 29
  const ey = -7
  if (mood === 'done') {
    ctx.lineWidth = 9
    for (const s of [-1, 1]) {
      ctx.beginPath()
      ctx.arc(s * ex, ey + 10, 15, Math.PI * 1.15, Math.PI * 1.85)
      ctx.stroke()
    }
  } else if (mood === 'error') {
    for (const s of [-1, 1]) {
      ctx.beginPath()
      ctx.roundRect(s * ex - 17, ey - 4, 34, 12, 6)
      ctx.fill()
    }
  } else {
    const ry = mood === 'wait' ? 25 : 21
    for (const s of [-1, 1]) {
      ctx.beginPath()
      ctx.ellipse(s * ex, ey, 16, ry, 0, 0, Math.PI * 2)
      ctx.fill()
    }
    if (mood === 'wait') {
      ctx.fillStyle = PAPER.avatarHeadBottom
      for (const s of [-1, 1]) {
        ctx.beginPath()
        ctx.arc(s * ex + 2, ey - 9, 7, 0, Math.PI * 2)
        ctx.fill()
      }
    }
  }
  ctx.strokeStyle = PAPER.accent
  ctx.lineWidth = 7
  ctx.beginPath()
  if (mood === 'error') ctx.arc(0, 62, 14, Math.PI * 1.15, Math.PI * 1.85)
  else if (mood === 'wait') ctx.ellipse(0, 50, 8, 6, 0, 0, Math.PI * 2)
  else ctx.arc(0, 36, 16, Math.PI * 0.15, Math.PI * 0.85)
  ctx.stroke()
  if (mood === 'error') {
    ctx.fillStyle = PAPER.avatarTear
    ctx.beginPath()
    ctx.ellipse(62, -52, 7, 11, 0.3, 0, Math.PI * 2)
    ctx.fill()
  }
}

/** 2×2 sprite sheet of the head: idle, wait, error, done. */
export function paintAvatarSheet(): HTMLCanvasElement {
  const [canvas, ctx] = make(1024, 1024)
  MOODS.forEach((mood, i) => {
    ctx.save()
    ctx.translate((i % 2) * 512 + 256, Math.floor(i / 2) * 512 + 250)
    ctx.scale(1.9, 1.9)
    drawAvatar(ctx, mood)
    ctx.restore()
  })
  return canvas
}

// --- terrain and markers ---------------------------------------------------------------------------------------------

export function paintShadow(): HTMLCanvasElement {
  const [canvas, ctx] = make(128, 128)
  const g = ctx.createRadialGradient(64, 64, 4, 64, 64, 62)
  g.addColorStop(0, `rgba(${PAPER.shadow}, 0.34)`)
  g.addColorStop(0.55, `rgba(${PAPER.shadow}, 0.16)`)
  g.addColorStop(1, `rgba(${PAPER.shadow}, 0)`)
  ctx.fillStyle = g
  ctx.fillRect(0, 0, 128, 128)
  return canvas
}

export function paintRing(color: string, glow: string): HTMLCanvasElement {
  const [canvas, ctx] = make(CARD_PX_W, CARD_PX_H)
  ctx.shadowColor = glow
  ctx.shadowBlur = 16
  ctx.strokeStyle = color
  ctx.lineWidth = 9
  rr(ctx, 12, 8, 266, 336, 24)
  ctx.stroke()
  return canvas
}

/** One dash and one gap, repeated along the route still to come. Meant as an alpha map: only its green channel is read. */
export function paintDash(): HTMLCanvasElement {
  const [canvas, ctx] = make(32, 2)
  ctx.fillStyle = '#000000'
  ctx.fillRect(0, 0, 32, 2)
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, 18, 2)
  return canvas
}

export function paintGrain(): HTMLCanvasElement {
  const [canvas, ctx] = make(128, 128)
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, 128, 128)
  const rand = rng(99)
  for (let i = 0; i < 900; i++) {
    ctx.fillStyle = `rgba(${PAPER.fleck}, ${0.03 + rand() * 0.05})`
    ctx.fillRect(rand() * 128, rand() * 128, 1 + rand() * 2, 1)
  }
  return canvas
}

/**
 * Cutout pictures are uploaded premultiplied and left in their drawn (gamma) encoding, so that mipmapping and bilinear
 * filtering blend colour with its own alpha: no dark halo around die-cut edges, and the result matches the 2D canvas.
 * Pair with the raw-sampling cutout material in World.ts. `srgb` is for opaque textures a standard material multiplies.
 */
export function toTexture(canvas: HTMLCanvasElement, opts: { repeat?: boolean; mip?: boolean; srgb?: boolean } = {}): CanvasTexture {
  const texture = new CanvasTexture(canvas)
  if (opts.srgb) texture.colorSpace = SRGBColorSpace
  texture.premultiplyAlpha = true
  if (opts.repeat) texture.wrapS = texture.wrapT = RepeatWrapping
  texture.generateMipmaps = opts.mip !== false
  texture.minFilter = opts.mip === false ? LinearFilter : LinearMipmapLinearFilter
  texture.magFilter = LinearFilter
  texture.anisotropy = 4
  texture.needsUpdate = true
  return texture
}

/** Paints a canvas texture again in place: a theme switch reuses the texture's GPU allocation instead of creating another. */
export function repaintTexture(texture: Texture, fresh: HTMLCanvasElement): void {
  const target = texture.image as HTMLCanvasElement
  const ctx = target.getContext('2d')
  if (!ctx) return
  ctx.clearRect(0, 0, target.width, target.height)
  ctx.drawImage(fresh, 0, 0, target.width, target.height)
  texture.needsUpdate = true
}

// --- texture cache ---------------------------------------------------------------------------------------------------

/**
 * Card pictures are painted on demand, a few per frame, and kept in a small least-recently-used cache. A 15,000-step
 * session therefore only ever holds the cards near the playhead.
 */
export class CardTextures {
  private cache = new Map<number, Texture>()
  private queue: number[] = []
  private queued = new Set<number>()
  /** Cached pictures painted for the previous theme. A wanted one is painted again in place; the rest are dropped. */
  private stale = new Set<number>()

  constructor(private readonly limit = 130) {}

  get size(): number {
    return this.cache.size
  }

  /** The theme changed: every picture held so far shows the old colours. The next `pump` repaints the ones on stage in place. */
  restyle(): void {
    for (const index of this.cache.keys()) this.stale.add(index)
  }

  /** The finished texture for a step, or undefined (and the step is queued) when it has not been painted yet. */
  get(index: number): Texture | undefined {
    const hit = this.cache.get(index)
    if (hit) {
      this.cache.delete(index)
      this.cache.set(index, hit)
      return hit
    }
    if (!this.queued.has(index)) {
      this.queued.add(index)
      this.queue.push(index)
    }
    return undefined
  }

  /**
   * Paints queued cards for up to `budgetMs`, nearest to `focus` first (at least one per call). Returns true while
   * work remains so the caller can ask for another frame.
   */
  pump(steps: readonly TraceStep[], budgetMs: number, focus: number, wanted: (index: number) => boolean, ready: (index: number, texture: Texture) => void): boolean {
    const started = performance.now()
    let painted = 0
    for (const index of this.stale) {
      if (wanted(index)) {
        if (!this.queued.has(index)) {
          this.queued.add(index)
          this.queue.push(index)
        }
      } else {
        this.cache.get(index)?.dispose()
        this.cache.delete(index)
        this.stale.delete(index)
      }
    }
    while (this.queue.length > 0 && (painted === 0 || performance.now() - started < budgetMs)) {
      let best = 0
      let bestDist = Infinity
      for (let i = 0; i < this.queue.length; i++) {
        const dist = Math.abs(this.queue[i] - focus)
        if (dist < bestDist) {
          bestDist = dist
          best = i
        }
      }
      const index = this.queue[best]
      this.queue[best] = this.queue[this.queue.length - 1]
      this.queue.pop()
      this.queued.delete(index)
      const step = steps[index]
      if (!step || !wanted(index)) continue
      const cached = this.cache.get(index)
      if (cached) {
        if (!this.stale.delete(index)) continue
        repaintTexture(cached, paintCard(step))
        painted++
        continue
      }
      const texture = toTexture(paintCard(step))
      this.cache.set(index, texture)
      this.stale.delete(index)
      painted++
      ready(index, texture)
    }
    this.evict(wanted)
    return this.queue.length > 0
  }

  private evict(keep: (index: number) => boolean): void {
    if (this.cache.size <= this.limit) return
    for (const [index, texture] of this.cache) {
      if (this.cache.size <= this.limit) break
      if (keep(index)) continue
      texture.dispose()
      this.cache.delete(index)
    }
  }

  clear(): void {
    for (const texture of this.cache.values()) texture.dispose()
    this.cache.clear()
    this.queue = []
    this.queued.clear()
    this.stale.clear()
  }
}
