// The review board: the centre of "Final changes". A paper diorama of the compared repository, one island per area,
// with the changed files standing on it as cutouts shaped by what happened to them (added, modified, deleted, renamed),
// files the session only touched as pale cards, and the recorded journey as numbered stops over the islands. The flat
// copy of everything here is the review panel on the right and the changed-files list on the left.
import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactElement } from 'react'
import { fitLabel, fitView, focusView, zoomAt, type Box, type Pt, type View } from '@core/arch/scene'
import { plural } from '@core/format'
import { basename } from '@core/paths'
import { BEAT_INFO, CHANGE_INFO, type AreaFile, type Beat, type Review } from '@core/review'
import { beatNotes, requestLine, type DialogueLine } from '@core/dialogue'
import { CARD, chapterRoute, ISLAND_HEIGHT, islandTop, project, type Board, type Island } from '@core/reviewBoard'
import { selectChangedFile } from '../actions'
import { DialogueAnnouncer, DialogueBox } from '../components/Dialogue'
import { Glyph, type GlyphName } from '../components/glyphs'
import { useDerived } from '../derived'
import { useDialogue, useLineAt } from '../dialogue'
import { paintAvatarSheet, type Mood } from '../scene/paint'
import { reducedMotion, useTrace } from '../store'
import { ensureReviewMap, pickBeat, pickReview, setReviewCenter, useCurrentBeat, type ReviewModel } from './model'

const ZOOM_STEP = 1.3
/** Screen pixels the fitted board leaves free at the bottom for the dialogue box. */
const DIALOGUE_STRIP = 112
const DRAG_SLOP = 4
const FOLDER_TIERS = ['interface', 'bridge', 'services', 'shared'] as const

export const BEAT_GLYPH: Record<Beat['kind'], GlyphName> = {
  request: 'bubble',
  explore: 'eye',
  edit: 'pencil',
  check: 'check',
  run: 'terminal',
  ask: 'question',
  skill: 'spark',
  delegate: 'cube',
  error: 'alert'
}

const pts = (list: readonly Pt[]): string => list.map((p) => `${p.x},${p.y}`).join(' ')

let avatarUrl: string | null = null
/** The same flat head the diorama flies, cut from its sprite sheet once. */
function avatarSheet(): string | null {
  if (avatarUrl !== null) return avatarUrl
  try {
    avatarUrl = paintAvatarSheet().toDataURL('image/png')
  } catch {
    avatarUrl = ''
  }
  return avatarUrl || null
}
const MOOD_CELL: Record<Mood, [number, number]> = { idle: [0, 0], wait: [1, 0], error: [0, 1], done: [1, 1] }

function moodOf(beat: Beat | undefined): Mood {
  if (!beat) return 'idle'
  if (beat.kind === 'ask') return 'wait'
  if (beat.kind === 'error' || beat.failures > 0) return 'error'
  return 'idle'
}

function fileLabel(file: AreaFile): string {
  const what = file.kind ? CHANGE_INFO[file.kind].label : file.edits > 0 ? 'Edited in the session, not in the comparison' : 'Read in the session, not changed'
  const rec = file.reads + file.edits > 0 ? `; recorded ${plural(file.edits, 'edit')}, ${plural(file.reads, 'read')}` : '; no recorded step names it'
  return `${file.path}: ${what}${rec}${file.failures > 0 ? `, ${plural(file.failures, 'failure')}` : ''}`
}

/** Deterministic 0..1 from a path, so each cutout's small hand-cut wobble is the same on every render. */
function wobble(key: string, salt = 0): number {
  let h = 2166136261 ^ salt
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619)
  return ((h >>> 0) % 1000) / 1000
}

/**
 * Shared paper materials, defined once per board: a small grain tile for the card tops and a fluted tile for the
 * corrugated cardboard edges. Plain shapes in patterns, no filters, so the cost does not grow with the number of islands.
 */
function PaperDefs(): ReactElement {
  const grain: [number, number, number, number][] = []
  for (let i = 0; i < 46; i++) {
    const k = `g${i}`
    grain.push([wobble(k, 1) * 28, wobble(k, 2) * 28, 0.35 + wobble(k, 3) * 0.7, wobble(k, 4)])
  }
  return (
    <defs>
      <pattern id="rv-grain" width={28} height={28} patternUnits="userSpaceOnUse">
        {grain.map(([x, y, r, t], i) => (
          <circle key={i} cx={x} cy={y} r={r} fill={t > 0.5 ? '#fffdf7' : '#5a4a30'} opacity={t > 0.5 ? 0.7 : 0.16} />
        ))}
        <path d="M 2 9 l 9 -1.5 M 15 21 l 8 1 M 19 4 l 6 2" stroke="#5a4a30" strokeWidth={0.5} opacity={0.14} />
      </pattern>
      <pattern id="rv-flute" width={4} height={10} patternUnits="userSpaceOnUse">
        <rect x={0} y={0} width={1.3} height={10} fill="#3a2c18" opacity={0.13} />
        <rect x={2} y={0} width={1} height={10} fill="#fffdf7" opacity={0.28} />
      </pattern>
    </defs>
  )
}

/** One upright cutout. The silhouette, not only the colour, says what happened to the file. */
function Card({ file, at, selected, onOpen }: { file: AreaFile; at: Pt; selected: boolean; onOpen: () => void }): ReactElement {
  const { w, h } = CARD
  const x = at.x
  const y = at.y - h
  const kind = file.kind ?? (file.edits > 0 ? 'touched-edit' : 'touched-read')
  const fold = 6
  let body: ReactElement
  let mark = ''
  if (kind === 'modified' || kind === 'other') {
    body = (
      <>
        <polygon className="rc-face" points={pts([{ x, y }, { x: x + w - fold, y }, { x: x + w, y: y + fold }, { x: x + w, y: y + h }, { x, y: y + h }])} />
        <polygon className="rc-fold" points={pts([{ x: x + w - fold, y }, { x: x + w - fold, y: y + fold }, { x: x + w, y: y + fold }])} />
      </>
    )
    mark = '~'
  } else if (kind === 'renamed') {
    body = (
      <>
        <rect className="rc-face" x={x} y={y} width={w} height={h} rx={1.5} />
        <polygon className="rc-tab" points={pts([{ x: x - 5, y: y + 5 }, { x, y: y + 2 }, { x, y: y + 12 }])} />
      </>
    )
    mark = '→'
  } else {
    body = <rect className="rc-face" x={x} y={y} width={w} height={h} rx={1.5} />
    mark = kind === 'added' ? '+' : kind === 'deleted' ? '−' : kind === 'touched-edit' ? '✎' : '·'
  }
  const named = file.reads + file.edits > 0
  // A cutout is never glued on perfectly straight: a small fixed tilt about its foot, seeded by the path.
  const tilt = `rotate(${((wobble(file.path) - 0.5) * 5).toFixed(2)} ${x + w / 2} ${at.y})`
  return (
    <g
      className="rc"
      data-kind={kind}
      data-selected={selected || undefined}
      role={file.change ? 'button' : 'img'}
      aria-label={fileLabel(file)}
      onClick={(e) => {
        e.stopPropagation()
        onOpen()
      }}
    >
      <title>{fileLabel(file)}</title>
      <ellipse className="rc-shadow" cx={x + w / 2 + 2} cy={at.y + 1} rx={w / 2 + 2} ry={2.4} />
      <g transform={tilt}>
        <g className="rc-drop" transform="translate(1.8 1.6)">
          {body}
        </g>
        <g className="rc-die">{body}</g>
        {body}
      </g>
      <g transform={tilt}>
        <text className="rc-mark" x={x + w / 2} y={y + h / 2 + 4} textAnchor="middle">
          {mark}
        </text>
        {named && <circle className="rc-named" cx={x + 3.5} cy={y + h - 3.5} r={2} />}
        {file.failures > 0 && <circle className="rc-fail" cx={x + w - 3} cy={y + 3} r={2.6} />}
      </g>
    </g>
  )
}

function IslandShape({
  board,
  island,
  tier,
  index,
  tabStop,
  state,
  openFile,
  onKey
}: {
  board: Board
  island: Island
  tier: string
  index: number
  tabStop: boolean
  state: { selected: boolean; lit: boolean; dim: boolean; file: string | null }
  openFile: (file: AreaFile, island: Island) => void
  onKey: (e: KeyboardEvent<SVGGElement>, index: number) => void
}): ReactElement {
  const { kx, ky } = board
  const P = (x: number, y: number, z: number): Pt => project(kx, ky, x, y, z)
  const { x, z, w, d } = island
  const H = ISLAND_HEIGHT
  const top = [P(x, H, z), P(x + w, H, z), P(x + w, H, z + d), P(x, H, z + d)]
  const front = [P(x, 0, z), P(x + w, 0, z), P(x + w, H, z), P(x, H, z)]
  const side = [P(x + w, 0, z), P(x + w, 0, z + d), P(x + w, H, z + d), P(x + w, H, z)]
  // A second, slightly larger sheet under each island: the layered cardstock edge of the paper platforms.
  // Its corners are cut by hand: each one is a little off, by a fixed amount seeded by the island's key.
  const j = (n: number): number => (wobble(island.key, n) - 0.5) * 3
  const under = [P(x - 3 + j(1), -5, z - 3 + j(2)), P(x + w + 3 + j(3), -5, z - 3 + j(4)), P(x + w + 3 + j(5), -5, z + d + 3 + j(6)), P(x - 3 + j(7), -5, z + d + 3 + j(8))]
  const drop = under.map((p) => ({ x: p.x + 4, y: p.y + 3 }))
  // The paper liner laminated over the fluted core, one thin line just under the top edge.
  const liner = [P(x, H - 2.2, z), P(x + w, H - 2.2, z), P(x + w, H - 2.2, z + d)]
  const paper = (
    <>
      <polygon className="ri-drop" points={pts(drop)} />
      <polygon className="ri-under" points={pts(under)} />
      <polygon className="face face-front" points={pts(front)} />
      <polygon className="ri-flute" points={pts(front)} />
      <polygon className="face face-side" points={pts(side)} />
      <polygon className="ri-flute" points={pts(side)} />
      <polyline className="ri-liner" points={pts(liner)} />
      <polygon className="face face-top" points={pts(top)} />
      <polygon className="ri-grain" points={pts(top)} />
    </>
  )
  const area = island.area
  // The name stands on the table in front of the island, like a place card, so it never fights the cards or the faces.
  const labelAt = P(x - 2, -5, z - 3)
  labelAt.y += 12
  const labelPx = Math.max(56, w + 18)
  if (!area) {
    return (
      <g className="ri ri-context" data-tier={tier} aria-hidden="true">
        {paper}
        <text className="ri-name ri-name-muted" x={labelAt.x} y={labelAt.y}>
          {fitLabel(island.label, labelPx)}
        </text>
      </g>
    )
  }
  const counts = area.changed > 0 ? `${area.changed} changed` : area.edits > 0 ? plural(area.edits, 'edit') : plural(area.reads, 'read')
  const label = `${area.label}: ${plural(area.changed, 'changed file')}, ${plural(area.edits, 'recorded edit')}, ${plural(area.reads, 'recorded read')}, ${plural(area.beats.length, 'beat')}${area.failures > 0 ? `, ${plural(area.failures, 'failure')}` : ''}`
  return (
    <g
      className="ri"
      id={`ri-${index}`}
      data-tier={tier}
      data-selected={state.selected || undefined}
      data-lit={state.lit || undefined}
      data-dim={state.dim || undefined}
      data-fail={area.failures > 0 || undefined}
      data-changed={area.changed > 0 || undefined}
      role="button"
      tabIndex={tabStop ? 0 : -1}
      aria-label={label}
      aria-pressed={state.selected}
      onClick={(e) => {
        e.stopPropagation()
        pickReview(state.selected ? null : { kind: 'area', key: island.key })
      }}
      onKeyDown={(e) => onKey(e, index)}
    >
      {paper}
      <text className="ri-name" x={labelAt.x} y={labelAt.y}>
        {fitLabel(area.label, Math.max(56, labelPx))}
        <tspan className="ri-count" dx={5}>
          {counts}
        </tspan>
      </text>
      {island.slots.map((slot) => (
        <Card
          key={slot.file.path}
          file={slot.file}
          at={P(slot.x, H, slot.z)}
          selected={state.file === slot.file.path}
          onOpen={() => openFile(slot.file, island)}
        />
      ))}
      {island.more > 0 && (
        <text className="ri-more" x={P(x + w - 6, H, z + 8).x} y={P(x + w - 6, H, z + 8).y} textAnchor="end">
          +{island.more} more
        </text>
      )}
    </g>
  )
}

/** Numbered stops over the islands a chapter visited, in recorded order. Order only: the line does not claim cause. */
function Route({ board, route, current, scale }: { board: Board; route: string[]; current: string | null; scale: number }): ReactElement | null {
  const stops = route
    .map((key) => board.byKey.get(key))
    .filter((i): i is number => i !== undefined)
    .map((i) => islandTop(board, board.islands[i], CARD.h + 18))
  if (stops.length === 0) return null
  let d = `M ${stops[0].x} ${stops[0].y}`
  for (let i = 1; i < stops.length; i++) {
    const a = stops[i - 1]
    const b = stops[i]
    const lift = Math.min(60, 14 + Math.hypot(b.x - a.x, b.y - a.y) * 0.18)
    d += ` Q ${(a.x + b.x) / 2} ${Math.min(a.y, b.y) - lift} ${b.x} ${b.y}`
  }
  const currentAt = current ? route.lastIndexOf(current) : -1
  return (
    <g className="rr" aria-hidden="true">
      <path className="rr-path-under" d={d} />
      <path className="rr-path" d={d} />
      {stops.map((p, i) => (
        <g key={i} className="rr-stop" data-current={i === currentAt || undefined}>
          <circle cx={p.x} cy={p.y} r={7.5 * scale} />
          <text x={p.x} y={p.y + 3.4 * scale} textAnchor="middle" style={{ fontSize: 8.5 * scale }}>
            {i + 1}
          </text>
        </g>
      ))}
    </g>
  )
}

function Avatar({ at, mood }: { at: Pt; mood: Mood }): ReactElement | null {
  const sheet = avatarSheet()
  if (!sheet) return null
  const size = 34
  const [cx, cy] = MOOD_CELL[mood]
  return (
    <g className="r-avatar" style={{ transform: `translate(${at.x}px, ${at.y - 30}px)` }} aria-hidden="true">
      <ellipse className="r-avatar-shadow" cx={0} cy={30} rx={11} ry={3} />
      <svg x={-size / 2} y={-size / 2} width={size} height={size} viewBox={`${cx * 512} ${cy * 512} 512 512`} overflow="hidden">
        <image href={sheet} width={1024} height={1024} />
      </svg>
    </g>
  )
}

export function ReviewStage({ model }: { model: ReviewModel }): ReactElement {
  const { review, board, placement } = model
  const pick = useTrace((s) => s.reviewPick)
  const file = useTrace((s) => s.changes.file)
  const changes = useTrace((s) => s.changes)
  const demo = useTrace((s) => s.session?.source.kind === 'demo')
  const map = useTrace((s) => s.archMap.map)
  const current = useCurrentBeat(review)

  useEffect(() => {
    ensureReviewMap()
  }, [changes.status, changes.set])

  const wrap = useRef<HTMLDivElement | null>(null)
  const svg = useRef<SVGSVGElement | null>(null)
  const [size, setSize] = useState({ w: 0, h: 0 })
  useEffect(() => {
    const el = wrap.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }))
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  const derived = useDerived()
  const lines = useDialogue()
  const notes = useMemo(() => beatNotes(lines, review.beats), [lines, review])
  const playLine = useLineAt(derived.order)
  const aspect = size.w > 0 && size.h > 0 ? size.w / size.h : 1.6
  // With dialogue, the board is fitted above a strip at the bottom, so the box does not cover islands until you pan.
  const strip = lines.length > 0 && size.h > DIALOGUE_STRIP * 2.2 ? DIALOGUE_STRIP : 0
  const fit = useMemo(() => {
    if (strip === 0) return fitView(board.bounds, aspect, 24)
    const above = fitView(board.bounds, size.w / (size.h - strip), 24)
    return { ...above, h: above.w / aspect }
  }, [board, aspect, strip, size])
  const [cam, setCam] = useState<{ board: Board; view: View } | null>(null)
  const view: View = cam && cam.board === board ? { ...cam.view, h: cam.view.w / aspect } : fit
  const limits = useMemo(() => ({ minW: fit.w / 6, maxW: fit.w * 2 }), [fit])
  const onScreen = size.w > 0 && view.w > 0 ? size.w / view.w : 1
  const textScale = Math.min(1.4, Math.max(1, 9.5 / (10 * onScreen)))
  // Changed, lit and selected areas and the route keep about 12px on screen when the whole board is fitted.
  const activeScale = Math.min(2, Math.max(textScale, 12 / (9.5 * onScreen)))
  const live = useRef({ view, limits, board })
  useEffect(() => {
    live.current = { view, limits, board }
  })

  const zoom = (factor: number): void => {
    const { view: v, limits: l, board: b } = live.current
    setCam({ board: b, view: zoomAt(v, factor, { x: v.x + v.w / 2, y: v.y + v.h / 2 }, l) })
  }
  const refit = (): void => setCam(null)

  useEffect(() => {
    const el = svg.current
    if (!el) return
    const onWheel = (e: WheelEvent): void => {
      e.preventDefault()
      const { view: v, limits: l, board: b } = live.current
      const rect = el.getBoundingClientRect()
      const at = rect.width > 0 ? { x: v.x + ((e.clientX - rect.left) / rect.width) * v.w, y: v.y + ((e.clientY - rect.top) / rect.height) * v.h } : { x: v.x + v.w / 2, y: v.y + v.h / 2 }
      setCam({ board: b, view: zoomAt(v, Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0016)), at, l) })
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  // What is lit: the picked area, or the areas of the picked (else current) beat.
  const beat = pick?.kind === 'beat' ? review.beats[pick.index] : current >= 0 ? review.beats[current] : undefined
  const pickedArea = pick?.kind === 'area' ? pick.key : null
  const litAreas = useMemo(() => new Set(pickedArea ? [pickedArea] : (beat?.areas ?? [])), [pickedArea, beat])
  const focusing = pick !== null
  const chapter = beat ? review.chapters[beat.chapter] : undefined
  const route = useMemo(() => (chapter ? chapterRoute(chapter.beats.map((b) => review.beats[b]?.areas ?? [])) : []), [chapter, review])
  // A picked beat speaks for itself: its request, or the Copilot line attached to it. Otherwise the playhead decides.
  const line: DialogueLine | null =
    pick?.kind === 'area' ? null : pick?.kind === 'beat' ? (requestLine(lines, review.beats[pick.index]) ?? notes.get(pick.index) ?? null) : playLine
  const avatarArea = beat?.areas.find((k) => board.byKey.has(k)) ?? null
  const avatarIsland = avatarArea !== null ? board.islands[board.byKey.get(avatarArea)!] : null

  // Bring a picked area into view without changing the zoom more than it has to.
  useEffect(() => {
    if (!pickedArea) return
    const { view: v, board: b } = live.current
    const index = b.byKey.get(pickedArea)
    if (index === undefined) return
    const i = b.islands[index]
    const corners = [project(b.kx, b.ky, i.x, 0, i.z), project(b.kx, b.ky, i.x + i.w, ISLAND_HEIGHT + CARD.h, i.z + i.d)]
    const box: Box = { x: corners[0].x, y: corners[1].y, w: corners[1].x - corners[0].x, h: corners[0].y - corners[1].y }
    const inside = box.x >= v.x && box.y >= v.y && box.x + box.w <= v.x + v.w && box.y + box.h <= v.y + v.h
    if (!inside) setCam({ board: b, view: focusView(v, box) })
  }, [pickedArea])

  const drag = useRef<{ x: number; y: number; view: View; active: boolean; board: Board } | null>(null)
  const dragged = useRef(false)
  const onPointerDown = (e: PointerEvent<SVGSVGElement>): void => {
    if (e.button !== 0) return
    drag.current = { x: e.clientX, y: e.clientY, view, active: false, board }
    dragged.current = false
  }
  const onPointerMove = (e: PointerEvent<SVGSVGElement>): void => {
    const d = drag.current
    if (!d) return
    const dx = e.clientX - d.x
    const dy = e.clientY - d.y
    if (!d.active) {
      if (Math.hypot(dx, dy) < DRAG_SLOP) return
      d.active = true
      dragged.current = true
      e.currentTarget.setPointerCapture(e.pointerId)
    }
    const rect = e.currentTarget.getBoundingClientRect()
    if (rect.width === 0) return
    const k = d.view.w / rect.width
    setCam({ board: d.board, view: { ...d.view, x: d.view.x - dx * k, y: d.view.y - dy * k } })
  }
  const endDrag = (e: PointerEvent<SVGSVGElement>): void => {
    if (drag.current?.active && e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
    drag.current = null
  }

  // Keyboard: islands with an area are one tab stop; arrows walk them in reading order.
  const active = useMemo(() => board.islands.map((i, n) => (i.area ? n : -1)).filter((n) => n >= 0), [board])
  const [stop, setStop] = useState(0)
  const tabIsland = active.includes(stop) ? stop : (active[0] ?? -1)
  const onIslandKey = (e: KeyboardEvent<SVGGElement>, index: number): void => {
    const at = active.indexOf(index)
    const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0
    if (step !== 0) {
      e.preventDefault()
      const next = active[(at + step + active.length) % active.length]
      setStop(next)
      document.getElementById(`ri-${next}`)?.focus()
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      const key = board.islands[index].key
      pickReview(pickedArea === key ? null : { kind: 'area', key })
    } else if (e.key === 'Escape' && pick) {
      e.preventDefault()
      pickReview(null)
    }
  }
  const onStageKey = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return
    if (e.key === '+' || e.key === '=') zoom(ZOOM_STEP)
    else if (e.key === '-' || e.key === '_') zoom(1 / ZOOM_STEP)
    else if (e.key === '0') refit()
    else if (e.key === 'Escape' && pick) pickReview(null)
    else return
    e.preventDefault()
  }

  const openFile = (f: AreaFile, island: Island): void => {
    if (f.change) selectChangedFile(f.path)
    else pickReview({ kind: 'area', key: island.key })
  }
  const tierOf = (island: Island, n: number): string =>
    island.node >= 0 && map ? (map.nodes[island.node]?.tier ?? 'shared') : island.area ? FOLDER_TIERS[n % FOLDER_TIERS.length] : 'quality'

  const placeNote =
    placement === 'map'
      ? 'Islands are placed by the architecture map of the compared head; parts no recorded step or change touched stay muted.'
      : placement === 'map-loading'
        ? 'Grouped by folder while the architecture map of the compared head is read.'
        : changes.set
          ? 'Grouped by folder. No architecture map of the compared head is available.'
          : 'No comparison yet: showing only the files recorded steps name, grouped by folder.'

  const empty = board.islands.every((i) => !i.area)
  return (
    <section className="stage review-stage" aria-label="Review board" data-demo={demo || undefined}>
      <div className="map-toolbar review-toolbar">
        <div className="segmented" role="group" aria-label="Centre view">
          <button type="button" aria-pressed onClick={() => setReviewCenter('board')}>
            Board
          </button>
          <button type="button" aria-pressed={false} onClick={() => setReviewCenter('replay')}>
            Replay
          </button>
        </div>
        <Legend />
        <div className="map-toolbar-end">
          <div className="map-zoom" role="group" aria-label="Zoom">
            <button type="button" className="icon-button" aria-label="Zoom out" onClick={() => zoom(1 / ZOOM_STEP)}>
              <Glyph name="minus" size={14} />
            </button>
            <button type="button" className="icon-button" aria-label="Fit the board" onClick={refit}>
              <Glyph name="fit" size={14} />
            </button>
            <button type="button" className="icon-button" aria-label="Zoom in" onClick={() => zoom(ZOOM_STEP)}>
              <Glyph name="plus" size={14} />
            </button>
          </div>
        </div>
      </div>
      <p className="map-lens-note review-note">
        {placeNote} Island height is the same everywhere; it does not rank anything.
        {board.hidden > 0 ? ` ${plural(board.hidden, 'more area')} not drawn; they are listed on the right.` : ''}
      </p>
      <div className="map-canvas review-canvas" ref={wrap} onKeyDown={onStageKey}>
        {empty ? (
          <div className="empty-state review-empty">
            <h2>Nothing to place yet</h2>
            <p>No changed file and no recorded file path. The journey below still shows what the session did.</p>
          </div>
        ) : (
          <svg
            ref={svg}
            className="map-svg review-svg"
            viewBox={`${view.x} ${view.y} ${view.w} ${view.h}`}
            style={{ '--ts': textScale, '--ta': activeScale } as CSSProperties}
            role="group"
            aria-label={`Review board: ${plural(review.areas.length, 'area')}${changes.set ? `, ${plural(changes.set.files.length, 'changed file')}` : ''}`}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            onClick={() => {
              if (dragged.current) {
                dragged.current = false
                return
              }
              if (pick) pickReview(null)
            }}
            onDoubleClick={refit}
          >
            <PaperDefs />
            {board.islands.map((island, n) => (
              <IslandShape
                key={island.key}
                board={board}
                island={island}
                tier={tierOf(island, n)}
                index={n}
                tabStop={n === tabIsland}
                state={{
                  selected: pickedArea === island.key,
                  lit: litAreas.has(island.key),
                  dim: focusing && island.area !== null && !litAreas.has(island.key),
                  file
                }}
                openFile={openFile}
                onKey={onIslandKey}
              />
            ))}
            {!pickedArea && <Route board={board} route={route} current={avatarArea} scale={activeScale} />}
            {avatarIsland && !pickedArea && <Avatar at={islandTop(board, avatarIsland, CARD.h + 18)} mood={moodOf(beat)} />}
          </svg>
        )}
        <DialogueAnnouncer line={line} />
        {line && <DialogueBox key={line.id} line={line} t0={derived.t0} place="board" />}
      </div>
      <Journey review={review} current={current} notes={notes} />
    </section>
  )
}

function Legend(): ReactElement {
  return (
    <ul className="review-legend" aria-label="Card shapes">
      <li>
        <span className="lg-card" data-kind="added">+</span>
        {CHANGE_INFO.added.short}
      </li>
      <li>
        <span className="lg-card" data-kind="modified">~</span>
        {CHANGE_INFO.modified.short}
      </li>
      <li>
        <span className="lg-card" data-kind="deleted">−</span>
        {CHANGE_INFO.deleted.short}
      </li>
      <li>
        <span className="lg-card" data-kind="renamed">→</span>
        {CHANGE_INFO.renamed.short}
      </li>
      <li>
        <span className="lg-card" data-kind="touched-read">·</span>
        Touched only
      </li>
      <li>
        <span className="lg-dot" />
        Named by a step
      </li>
    </ul>
  )
}

/** The recorded journey as chapters of beats. Clicking a beat moves the playhead there; the timeline below follows. */
function Journey({ review, current, notes }: { review: Review; current: number; notes: ReadonlyMap<number, DialogueLine> }): ReactElement {
  const pick = useTrace((s) => s.reviewPick)
  const motion = useTrace((s) => s.motion)
  const list = useRef<HTMLOListElement | null>(null)
  const picked = pick?.kind === 'beat' ? pick.index : -1
  const shown = picked >= 0 ? picked : current
  useEffect(() => {
    const behavior = reducedMotion(motion) ? 'auto' : 'smooth'
    // Before the first beat (the start of the session) the strip goes back to its start.
    if (shown < 0) list.current?.parentElement?.scrollTo({ left: 0, behavior })
    else list.current?.querySelector<HTMLElement>(`[data-beat="${shown}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior })
  }, [shown, motion])
  if (review.beats.length === 0) {
    return <p className="journey-empty">No recorded steps to group into a journey.</p>
  }
  return (
    <nav className="journey" aria-label="Recorded journey">
      <ol ref={list}>
        {review.chapters.map((c) => (
          <li key={c.index} className="journey-chapter" data-correction={c.correction || undefined}>
            <p className="journey-title" title={c.title}>
              <span className="journey-num">{c.index + 1}</span>
              <span className="journey-title-text">{c.title}</span>
              {c.correction && <span className="journey-flag">course correction?</span>}
            </p>
            <ol className="journey-beats">
              {c.beats.map((b) => {
                const beat = review.beats[b]
                if (!beat) return null
                const note = notes.get(b)
                return (
                  <li key={beat.id}>
                    <button
                      type="button"
                      className="beat-chip"
                      data-kind={beat.kind}
                      data-beat={b}
                      data-fail={beat.failures > 0 || undefined}
                      aria-current={b === current ? 'step' : undefined}
                      aria-pressed={b === picked}
                      data-note={note ? '' : undefined}
                      title={`${BEAT_INFO[beat.kind].label}: ${beat.title}${note ? `\nCopilot said: ${note.excerpt}` : ''}`}
                      onClick={() => (b === picked ? pickReview(null) : pickBeat(review, b))}
                    >
                      <Glyph name={BEAT_GLYPH[beat.kind]} size={12} />
                      <span className="beat-chip-text">{beat.kind === 'edit' || beat.kind === 'explore' ? `${BEAT_INFO[beat.kind].label} ${beat.paths.length > 1 ? plural(beat.paths.length, 'file') : basename(beat.paths[0] ?? '') || ''}`.trim() : beat.title}</span>
                      {beat.steps.length > 1 && <span className="beat-chip-n">{beat.steps.length}</span>}
                      {note && (
                        <span className="beat-chip-note">
                          <Glyph name="bubble" size={11} />
                          <span className="sr-only">, with a recorded Copilot line</span>
                        </span>
                      )}
                    </button>
                  </li>
                )
              })}
            </ol>
          </li>
        ))}
      </ol>
    </nav>
  )
}
