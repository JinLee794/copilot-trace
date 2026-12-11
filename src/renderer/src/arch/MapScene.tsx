// The 2.5D scene as one SVG, drawn from props alone: it reads no store and no repository, so the Architecture tab and any
// other view (the final review) can embed it. Geometry comes from `layoutScene`; this file draws it, moves the camera
// and turns clicks and keys into `onPick` calls.
import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactElement, type ReactNode } from 'react'
import { findDistricts, foldMap, foldOverlay } from '@core/arch/districts'
import type { Activity, Overlay } from '@core/arch/overlay'
import {
  EDGE_STYLE,
  LENSES,
  TILTS,
  fitLabel,
  fitView,
  focusView,
  induced,
  layoutScene,
  neighborBlock,
  sceneOptionsFor,
  zoomAt,
  type Lens,
  type NavDirection,
  type Pt,
  type ReachDirection,
  type Scene,
  type SceneBlock,
  type TiltName,
  type View
} from '@core/arch/scene'
import { TIER_INFO, type ArchEdge, type CodebaseMap } from '@core/arch/types'
import { Glyph } from '../components/glyphs'
import type { MapPick } from '../store'
import { findingCounts, focusFor, pickedNode } from './model'

const ZOOM_STEP = 1.3
const DRAG_SLOP = 4
/** Above this many connections the scene draws only those of the part you point at, because all of them are unreadable. */
const QUIET_ABOVE = 30
/** Scene units kept clear under the whole scene for the pill that says connections are hidden. */
const QUIET_ROOM = 44
/** A part this many others depend on gets a badge, since its connections are the ones the quiet scene leaves out. */
const HUB_FAN_IN = 10

const NO_DISTRICTS: ReadonlySet<string> = new Set()

const points = (list: readonly Pt[]): string => list.map((p) => `${p.x},${p.y}`).join(' ')

const edgeText = (e: ArchEdge): string => {
  if (e.labels.length === 0) return EDGE_STYLE[e.kind].label
  const more = e.labels.length > 2 ? ` +${e.labels.length - 2}` : ''
  return fitLabel(e.labels.slice(0, 2).join(', '), 190) + more
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`

/** Wide enough for "N changed" at the pin text size. */
const pillWidth = (changed: number): number => (String(changed).length + 8) * 5.8 + 14

/** With a pull request open the "This session" lens is relabelled: it shows only where the changed files sit. */
export const PR_LENS = { label: 'This pull request', blurb: 'Which parts the changed files of the pull request sit in, matched to parts by file path.' }

/** How the "This session" lens shades a part: a session's edits and reads, or with a pull request the parts holding changed files. */
function levelOf(act: Activity | undefined, session: boolean, pullRequest: boolean): 'edit' | 'read' | 'changed' | 'none' | undefined {
  if (!session || !act) return undefined
  if (pullRequest) return act.changedFiles > 0 ? 'changed' : 'none'
  return act.edits > 0 ? 'edit' : act.reads > 0 ? 'read' : 'none'
}

/** What the toolbar can ask the scene to do with its camera. */
export interface MapCamera {
  zoom: (factor: number) => void
  fit: () => void
}

/** Tracing from one part: what it reaches (`down`), what reaches it (`up`) or both. */
export interface MapTrace {
  node: number
  direction: ReachDirection
}

/* ---------------------------------------------------------------- toolbar */

/** What the toolbar needs to offer folding parts into districts. */
export interface MapGrouping {
  /** Whether parts are folded into districts now. */
  on: boolean
  /** Districts shown as their parts, which can be folded again. */
  open: ReadonlyArray<{ id: string; name: string }>
  onToggle: () => void
  onFold: (id: string) => void
}

export interface MapToolbarProps {
  map: CodebaseMap
  lens: Lens
  tilt: TiltName
  showQuality: boolean
  reach: MapTrace | null
  camera: MapCamera
  /** Left out when the map has no folders to fold. */
  grouping?: MapGrouping | null
  /** A pull request is open: the session lens is relabelled "This pull request". */
  pullRequest?: boolean
  onLens: (lens: Lens) => void
  onTilt: (tilt: TiltName) => void
  onToggleQuality: () => void
  onClearReach: () => void
}

export function MapToolbar({ map, lens, tilt, showQuality: quality, reach: trace, camera, grouping = null, pullRequest = false, onLens, onTilt, onToggleQuality, onClearReach }: MapToolbarProps): ReactElement {
  const traced = trace ? map.nodes[trace.node] : undefined
  const hasQuality = map.tiers.includes('quality')

  return (
    <div className="map-toolbar">
      <div className="segmented" role="group" aria-label="Lens">
        {LENSES.map((l) => {
          const shown = pullRequest && l.id === 'session' ? PR_LENS : l
          return (
            <button key={l.id} type="button" aria-pressed={lens === l.id} title={shown.blurb} onClick={() => onLens(l.id)}>
              {shown.label}
            </button>
          )
        })}
      </div>
      <div className="map-toolbar-end">
        {traced && trace && (
          <span className="tag map-trace">
            Tracing {trace.direction === 'down' ? 'from' : trace.direction === 'up' ? 'to' : 'around'} {traced.name}
            <button type="button" className="link-button" onClick={onClearReach}>
              Clear
            </button>
          </span>
        )}
        {grouping?.open.map((d) => (
          <span key={d.id} className="tag map-open">
            {d.name} open
            <button type="button" className="link-button" onClick={() => grouping.onFold(d.id)}>
              Fold
            </button>
          </span>
        ))}
        {grouping && (
          <button type="button" className="chip-toggle" aria-pressed={grouping.on} title="Fold the parts of each folder into one block" onClick={grouping.onToggle}>
            Folders
          </button>
        )}
        {hasQuality && (
          <button type="button" className="chip-toggle" aria-pressed={quality} onClick={onToggleQuality}>
            Tests
          </button>
        )}
        <div className="segmented" role="group" aria-label="Tilt">
          {(Object.keys(TILTS) as TiltName[])
            .sort((a, b) => TILTS[a].ky - TILTS[b].ky)
            .map((t) => (
              <button key={t} type="button" aria-pressed={tilt === t} onClick={() => onTilt(t)}>
                {TILTS[t].label}
              </button>
            ))}
        </div>
        <div className="map-zoom" role="group" aria-label="Zoom">
          <button type="button" className="icon-button" aria-label="Zoom out" onClick={() => camera.zoom(1 / ZOOM_STEP)}>
            <Glyph name="minus" size={16} />
          </button>
          <button type="button" className="icon-button" aria-label="Fit the whole map" onClick={camera.fit}>
            <Glyph name="fit" size={16} />
          </button>
          <button type="button" className="icon-button" aria-label="Zoom in" onClick={() => camera.zoom(ZOOM_STEP)}>
            <Glyph name="plus" size={16} />
          </button>
        </div>
      </div>
    </div>
  )
}

/** One line under the toolbar saying what the lens shows, and for "This session" how its activity was matched. */
export function LensNote({ lens, overlay, pullRequest = false }: { lens: Lens; overlay: Overlay | null; pullRequest?: boolean }): ReactElement {
  const session = lens === 'session'
  if (session && pullRequest) {
    const total = overlay?.changedTotal ?? 0
    const unmapped = overlay?.unmappedChanges.length ?? 0
    return (
      <p className="map-lens-note">
        {PR_LENS.blurb}
        {total > 0 && ` ${total - unmapped} of ${plural(total, 'changed file')} sit in a part of this map; the other ${unmapped} are configuration, documents or files the analysis does not read.`}
      </p>
    )
  }
  const quiet = session && overlay !== null && overlay.touchedTotal === 0
  return (
    <p className="map-lens-note">
      {LENSES.find((l) => l.id === lens)?.blurb}
      {session && overlay && (
        <>
          {' '}
          {quiet
            ? 'This session recorded no file inside the analyzed repository.'
            : 'Reads, edits and failures are recorded in the session log; matching them to parts is by file path.'}
        </>
      )}
    </p>
  )
}

/* ---------------------------------------------------------------- legend */

function Legend({ map, scene }: { map: CodebaseMap; scene: Scene }): ReactElement {
  const kinds = useMemo(() => [...new Set(scene.edges.map((e) => map.edges[e.edge]?.kind))].filter((k): k is ArchEdge['kind'] => k !== undefined), [map, scene])
  return (
    <details className="map-legend">
      <summary>Legend</summary>
      <div className="map-legend-body">
        <p>
          A block is a part of the code. Its <strong>height</strong> follows lines of code and its <strong>width</strong> follows the number of files. A dashed outline is something outside the repository.
        </p>
        {kinds.length > 0 && (
          <ul className="map-legend-edges">
            {kinds.map((k) => (
              <li key={k} title={EDGE_STYLE[k].blurb}>
                <svg width="34" height="10" viewBox="0 0 34 10" aria-hidden="true">
                  <line className="map-edge" data-kind={k} x1="2" y1="5" x2="32" y2="5" />
                </svg>
                {EDGE_STYLE[k].label}
              </li>
            ))}
          </ul>
        )}
        <p>
          <span className="map-key map-key-finding">!</span> a finding on that part · <span className="map-key map-key-entry">▸</span> a place the program starts.
        </p>
      </div>
    </details>
  )
}

/* ---------------------------------------------------------------- the scene */

function activityText(a: { reads: number; edits: number; failures: number }): string {
  const parts: string[] = []
  if (a.edits > 0) parts.push(`${a.edits} edited`)
  if (a.reads > 0) parts.push(`${a.reads} read`)
  if (a.failures > 0) parts.push(`${a.failures} failed`)
  return parts.join(' · ')
}

function blockLabel(map: CodebaseMap, b: SceneBlock, counts: { warn: number; all: number }): string {
  const n = map.nodes[b.node]
  if (!n) return ''
  const size = n.parts ? `${plural(n.parts, 'part')}, ${plural(n.files, 'file')}, ${n.loc} lines` : `${plural(n.files, 'file')}, ${n.loc} lines`
  const bits = [n.name, TIER_INFO[n.tier].label, n.kind === 'component' ? size : n.subtitle]
  if (counts.all > 0) bits.push(plural(counts.all, 'finding'))
  if (n.entryIds.length > 0) bits.push('entry point')
  if (n.parts) bits.push('a folder of parts; press Enter twice to open it')
  return bits.join('. ')
}

export interface MapSceneProps {
  map: CodebaseMap
  overlay: Overlay | null
  lens: Lens
  tilt: TiltName
  showQuality: boolean
  pick: MapPick | null
  /** Highlights what one part reaches. Ignored while `emphasis` is set. */
  reach?: MapTrace | null
  /**
   * Parts to raise: when this has members, exactly these parts (and the connections among them) stay at full strength and
   * everything else is dimmed, overriding `reach`, `pick` and hover. An empty or missing set means nothing is singled out.
   * The camera moves to bring them into view when they are not.
   */
  emphasis?: ReadonlySet<number> | null
  /**
   * Folds the parts of each folder into one block, a district, so a large repository stays readable. Left out, every part is
   * drawn. `open` holds the ids of the districts shown as their parts and `onOpen` is told when one should open or fold.
   * Everything else stays in terms of the real parts: `pick`, `emphasis` and `reach` take part indices, and a district
   * is picked as `{ kind: 'district', index }` with the index into `findDistricts(map)`.
   */
  fold?: { open: ReadonlySet<string>; onOpen: (id: string, open: boolean) => void } | null
  onPick: (pick: MapPick | null) => void
  /** Shows "reading again" over a map that is still on screen. */
  busy?: boolean
  /** A message shown over the map, for example that the last re-analysis failed. */
  notice?: ReactNode
  /** A pull request is open: "This session" shades the parts that hold its changed files and no recorded activity is shown. */
  pullRequest?: boolean
  /** Rendered above the scene with the camera controls, for a toolbar and notes. */
  toolbar?: (camera: MapCamera) => ReactNode
  /** Prefix of the element ids, which differs when two scenes share a page. */
  idPrefix?: string
}

export function MapScene({
  map: full,
  overlay: fullOverlay,
  lens,
  tilt,
  showQuality: quality,
  pick,
  reach: fullTrace = null,
  emphasis = null,
  fold = null,
  onPick,
  busy = false,
  notice = null,
  pullRequest = false,
  toolbar,
  idPrefix = 'map'
}: MapSceneProps): ReactElement {
  const keysId = `${idPrefix}-keys`
  // Folding happens first: from here on `map` is the picture (districts stand in for their parts) and `folded` says how
  // to get back to the real parts. With no `fold` it is the map itself.
  const folding = fold !== null
  const openIds = fold?.open ?? NO_DISTRICTS
  const districts = useMemo(() => (folding ? findDistricts(full) : []), [full, folding])
  const folded = useMemo(() => foldMap(full, districts, openIds), [full, districts, openIds])
  const map = folded.map
  const overlay = useMemo(() => (fullOverlay && map !== full ? foldOverlay(fullOverlay, folded) : fullOverlay), [fullOverlay, folded, map, full])
  const groups = useMemo(() => districts.filter((d) => openIds.has(d.id)).map((d) => ({ id: d.id, label: d.name, nodes: d.nodes.map((n) => folded.of[n]) })), [districts, openIds, folded])
  const vpick = useMemo((): MapPick | null => {
    if (!pick) return null
    const view = pick.kind === 'node' ? folded.of[pick.index] : pick.kind === 'edge' ? folded.edgeOf[pick.index] : pick.kind === 'district' ? folded.district.indexOf(pick.index) : 0
    if (view === undefined || view < 0) return null
    return pick.kind === 'district' ? { kind: 'node', index: view } : pick.kind === 'node' || pick.kind === 'edge' ? { kind: pick.kind, index: view } : pick
  }, [pick, folded])
  const trace = useMemo(() => (fullTrace && (folded.of[fullTrace.node] ?? -1) >= 0 ? { ...fullTrace, node: folded.of[fullTrace.node] } : null), [fullTrace, folded])
  const raised = useMemo(() => {
    if (!emphasis || emphasis.size === 0) return null
    const out = new Set<number>()
    for (const n of emphasis) if ((folded.of[n] ?? -1) >= 0) out.add(folded.of[n])
    return out.size > 0 ? out : null
  }, [emphasis, folded])

  const counts = useMemo(() => findingCounts(map), [map])
  const scene = useMemo(() => layoutScene(map, { ...sceneOptionsFor(lens, tilt, quality), groups }), [map, lens, tilt, quality, groups])

  const [hover, setHover] = useState<number | null>(null)
  const [hoverEdge, setHoverEdge] = useState<number | null>(null)
  const [tabStop, setTabStop] = useState(0)
  const [showAll, setShowAll] = useState(false)
  const focus = useMemo(() => (raised ? induced(map, raised) : focusFor(map, vpick, trace, hover)), [map, raised, vpick, trace, hover])
  const quiet = !showAll && scene.edges.length > QUIET_ABOVE
  // The pill that explains the hidden connections floats over the bottom of the stage, so the whole view leaves room for it.
  const below = scene.edges.length > QUIET_ABOVE ? QUIET_ROOM : 0
  // Edges that appear only because the pointer is on a part must not catch the pointer, or they would vanish under it.
  const hoverOnly = quiet && focus !== null && raised === null && trace === null && vpick === null
  const drawn = useMemo(() => (quiet ? scene.edges.filter((se) => focus?.edges.has(se.edge)) : scene.edges), [quiet, scene, focus])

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
  const aspect = size.w > 0 && size.h > 0 ? size.w / size.h : 1.6

  // The camera belongs to one scene; a new lens, tilt or map starts from the whole picture again.
  const fit = useMemo(() => fitView(scene.bounds, aspect, 28, below), [scene, aspect, below])
  const [cam, setCam] = useState<{ scene: Scene; view: View } | null>(null)
  const view: View = cam && cam.scene === scene ? { ...cam.view, h: cam.view.w / aspect } : fit
  const limits = useMemo(() => ({ minW: fit.w / 8, maxW: fit.w * 2.2 }), [fit])
  // A whole map in a narrow stage is drawn at about 0.6 scale, which leaves text under 8 px. Text grows to keep near
  // 9.5 px on screen (at most 1.3 times) and labels are shortened to match; zooming in restores the full names.
  const textScale = size.w > 0 && view.w > 0 ? Math.min(1.3, Math.max(1, 9.5 / (12 * (size.w / view.w)))) : 1
  const live = useRef({ view, limits, scene })
  useEffect(() => {
    live.current = { view, limits, scene }
  })

  const toScene = (clientX: number, clientY: number, v: View): Pt => {
    const rect = svg.current?.getBoundingClientRect()
    if (!rect || rect.width === 0 || rect.height === 0) return { x: v.x + v.w / 2, y: v.y + v.h / 2 }
    return { x: v.x + ((clientX - rect.left) / rect.width) * v.w, y: v.y + ((clientY - rect.top) / rect.height) * v.h }
  }

  const zoom = (factor: number): void => {
    const { view: v, limits: l, scene: s } = live.current
    setCam({ scene: s, view: zoomAt(v, factor, { x: v.x + v.w / 2, y: v.y + v.h / 2 }, l) })
  }
  const refit = (): void => setCam(null)

  // React's wheel listener is passive, so zooming has to be attached by hand to be able to stop the page scrolling.
  const toSceneRef = useRef(toScene)
  useEffect(() => {
    toSceneRef.current = toScene
  })
  useEffect(() => {
    const el = svg.current
    if (!el) return
    const onWheel = (e: WheelEvent): void => {
      e.preventDefault()
      const { view: v, limits: l, scene: s } = live.current
      const factor = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0016))
      setCam({ scene: s, view: zoomAt(v, factor, toSceneRef.current(e.clientX, e.clientY, v), l) })
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  // Choosing something from a list brings it into view without changing the zoom more than it has to.
  const pickKey = pick ? `${pick.kind}:${pick.index}` : ''
  useEffect(() => {
    if (!pickKey) return
    const { view: v, scene: s } = live.current
    const bi = s.blockOfNode[pickedNode(map, vpick)] ?? -1
    const box = s.blocks[bi]?.box
    if (!box) return
    const inside = box.x >= v.x && box.y >= v.y && box.x + box.w <= v.x + v.w && box.y + box.h <= v.y + v.h
    if (!inside) setCam({ scene: s, view: focusView(v, box) })
  }, [pickKey, map])

  // A part chosen from a list, or a connection between two parts of a folded district, opens the district it is in.
  useEffect(() => {
    if (!fold || !pick) return
    const edge = pick.kind === 'edge' ? full.edges[pick.index] : undefined
    const nodes = pick.kind === 'node' ? [pick.index] : edge && folded.edgeOf[pick.index] < 0 ? [edge.from, edge.to] : []
    for (const n of nodes) {
      const d = folded.district[folded.of[n] ?? -1] ?? -1
      if (d >= 0) fold.onOpen(districts[d].id, true)
    }
  }, [pickKey])

  // A district that has just opened fills the view, so its parts can be read.
  const seenOpen = useRef(openIds)
  useEffect(() => {
    const fresh = [...openIds].filter((id) => !seenOpen.current.has(id))
    seenOpen.current = openIds
    const group = scene.groups.find((g) => fresh.includes(g.id))
    if (!group) return
    const boxes = group.blocks.map((i) => scene.blocks[i].box)
    const x0 = Math.min(...boxes.map((b) => b.x))
    const y0 = Math.min(...boxes.map((b) => b.y))
    const box = { x: x0, y: y0, w: Math.max(...boxes.map((b) => b.x + b.w)) - x0, h: Math.max(...boxes.map((b) => b.y + b.h)) - y0 }
    const whole = fitView(scene.bounds, aspect, 28, below)
    let next = fitView(box, aspect, 56)
    // Two or three parts should not be blown up to fill the stage.
    const minW = whole.w / 2.5
    if (next.w < minW) {
      const k = minW / next.w
      next = { x: next.x + next.w / 2 - minW / 2, y: next.y + next.h / 2 - (next.h * k) / 2, w: minW, h: next.h * k }
    }
    setCam({ scene, view: next })
  }, [scene])

  // So does a new set of raised parts, as a whole.
  const raisedKey = raised ? [...raised].sort((a, b) => a - b).join(',') : ''
  useEffect(() => {
    if (!raisedKey) return
    const { view: v, scene: s } = live.current
    const boxes = raisedKey
      .split(',')
      .map((n) => s.blocks[s.blockOfNode[Number(n)] ?? -1]?.box)
      .filter((b): b is NonNullable<typeof b> => b !== undefined)
    if (boxes.length === 0) return
    const x0 = Math.min(...boxes.map((b) => b.x))
    const y0 = Math.min(...boxes.map((b) => b.y))
    const x1 = Math.max(...boxes.map((b) => b.x + b.w))
    const y1 = Math.max(...boxes.map((b) => b.y + b.h))
    const inside = x0 >= v.x && y0 >= v.y && x1 <= v.x + v.w && y1 <= v.y + v.h
    if (!inside) setCam({ scene: s, view: focusView(v, { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }) })
  }, [raisedKey, scene])

  // Dragging pans. Capture starts only after the pointer has moved, so a plain click still reaches the block under it.
  const drag = useRef<{ x: number; y: number; view: View; active: boolean; scene: Scene } | null>(null)
  const dragged = useRef(false)
  const onPointerDown = (e: PointerEvent<SVGSVGElement>): void => {
    if (e.button !== 0) return
    drag.current = { x: e.clientX, y: e.clientY, view, active: false, scene }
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
    setCam({ scene: d.scene, view: { ...d.view, x: d.view.x - dx * k, y: d.view.y - dy * k } })
  }
  const endDrag = (e: PointerEvent<SVGSVGElement>): void => {
    if (drag.current?.active && e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
    drag.current = null
  }
  const onBackground = (): void => {
    if (dragged.current) {
      dragged.current = false
      return
    }
    onPick(null)
  }

  const select = (e: MouseEvent | KeyboardEvent, next: MapPick | null): void => {
    e.stopPropagation()
    onPick(next)
  }

  /** The selection for a block: a district, or the real part it draws. */
  const toPick = (block: number): MapPick => {
    const d = folded.district[block] ?? -1
    return d >= 0 ? { kind: 'district', index: d } : { kind: 'node', index: folded.members[block]?.[0] ?? block }
  }

  const focusBlock = (index: number): void => {
    const b = scene.blocks[index]
    if (!b) return
    setTabStop(index)
    document.getElementById(`${idPrefix}-block-${b.node}`)?.focus()
  }

  const onBlockKey = (e: KeyboardEvent<SVGGElement>, index: number): void => {
    const b = scene.blocks[index]
    if (!b) return
    const dir: Record<string, NavDirection> = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'back', ArrowDown: 'front' }
    const way = dir[e.key]
    if (way) {
      e.preventDefault()
      const next = neighborBlock(scene, index, way)
      if (next >= 0) focusBlock(next)
      return
    }
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      const d = folded.district[b.node] ?? -1
      // A folded district is selected first and opened by a second Enter.
      if (d >= 0 && selectedNode === b.node) fold?.onOpen(districts[d].id, true)
      else onPick(toPick(b.node))
    } else if (e.key === 'Escape' && pick) {
      e.preventDefault()
      onPick(null)
    }
  }

  const onStageKey = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return
    if (e.key === '+' || e.key === '=') zoom(ZOOM_STEP)
    else if (e.key === '-' || e.key === '_') zoom(1 / ZOOM_STEP)
    else if (e.key === '0') refit()
    else return
    e.preventDefault()
  }

  const stop = tabStop < scene.blocks.length ? tabStop : 0
  const session = lens === 'session'
  const selectedNode = vpick?.kind === 'node' ? vpick.index : -1
  const selectedEdge = vpick?.kind === 'edge' ? vpick.index : -1
  const showAllLabels = lens === 'flow' && drawn.length <= 14
  const camera: MapCamera = { zoom, fit: refit }

  return (
    <>
      {toolbar?.(camera)}
      <div className="map-canvas" ref={wrap} onKeyDown={onStageKey} aria-busy={busy}>
        <svg
          ref={svg}
          className="map-svg"
          viewBox={`${view.x} ${view.y} ${view.w} ${view.h}`}
          style={{ '--ts': textScale } as CSSProperties}
          role="group"
          aria-label={`Architecture map of ${map.repoName}: ${plural(map.nodes.length, 'part')} in ${plural(scene.slabs.length, 'tier')}`}
          aria-describedby={keysId}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onClick={onBackground}
          onDoubleClick={refit}
        >
          <g aria-hidden="true">
            {scene.slabs.map((s) => (
              <g key={s.tier} className="map-slab" data-tier={s.tier}>
                <polygon points={points(s.poly)} />
                <text className="map-slab-title" x={s.labelAt.x} y={s.labelAt.y} textAnchor="end">
                  {s.title}
                </text>
                <text className="map-slab-sub" x={s.labelAt.x} y={s.labelAt.y + 15} textAnchor="end">
                  {s.sub}
                </text>
              </g>
            ))}
          </g>

          {scene.groups.length > 0 && (
            <g className="map-floors" aria-hidden="true">
              {scene.groups.map((g) =>
                g.polys.map((poly, i) => <polygon key={`${g.id}:${i}`} className="map-floor" data-tier={scene.blocks[g.blocks[0]]?.tier} points={points(poly)} />)
              )}
            </g>
          )}

          <g>
            {scene.order.map((bi) => {
              const b = scene.blocks[bi] as SceneBlock
              const n = map.nodes[b.node]
              if (!n) return null
              const act = overlay?.nodes[b.node]
              const level = levelOf(act, session, pullRequest)
              const dim = focus !== null && !focus.nodes.has(b.node)
              const district = (folded.district[b.node] ?? -1) >= 0
              return (
                <g
                  key={b.node}
                  id={`${idPrefix}-block-${b.node}`}
                  className="map-block"
                  data-tier={b.tier}
                  data-kind={n.kind}
                  data-district={district ? '' : undefined}
                  data-selected={selectedNode === b.node ? '' : undefined}
                  data-raised={raised?.has(b.node) ? '' : undefined}
                  data-dim={dim ? '' : undefined}
                  data-act={level}
                  data-fail={session && act && act.failures > 0 ? '' : undefined}
                  role="button"
                  tabIndex={bi === stop ? 0 : -1}
                  aria-pressed={selectedNode === b.node}
                  aria-label={blockLabel(map, b, counts[b.node] ?? { warn: 0, all: 0 })}
                  onClick={(e) => select(e, toPick(b.node))}
                  onDoubleClick={
                    district
                      ? (e) => {
                          e.stopPropagation()
                          fold?.onOpen(districts[folded.district[b.node]].id, true)
                        }
                      : undefined
                  }
                  onKeyDown={(e) => onBlockKey(e, bi)}
                  onFocus={() => setTabStop(bi)}
                  onPointerEnter={() => setHover(b.node)}
                  onPointerLeave={() => setHover(null)}
                >
                  {district &&
                    [2, 1].map((k) => (
                      <g key={k} className="map-stack" transform={`translate(${k * 5} ${-k * 5})`}>
                        <polygon className="face face-side" points={points(b.side)} />
                        <polygon className="face face-front" points={points(b.front)} />
                        <polygon className="face face-top" points={points(b.top)} />
                      </g>
                    ))}
                  <polygon className="face face-side" points={points(b.side)} />
                  <polygon className="face face-front" points={points(b.front)} />
                  <polygon className="face face-top" points={points(b.top)} />
                </g>
              )
            })}
          </g>

          <g className="map-edges">
            {drawn.map((se) => {
              const e = map.edges[se.edge]
              if (!e) return null
              const dim = focus !== null && !focus.edges.has(se.edge)
              const sources = folded.edgeSources[se.edge] ?? []
              const label = `${EDGE_STYLE[e.kind].label}: ${map.nodes[e.from]?.name ?? ''} to ${map.nodes[e.to]?.name ?? ''}${sources.length > 1 ? ` (${sources.length} connections)` : ''}`
              return (
                <g
                  key={se.edge}
                  className="map-edge"
                  data-kind={e.kind}
                  data-warn={e.findings.length > 0 ? '' : undefined}
                  data-type-only={e.typeOnly ? '' : undefined}
                  data-selected={selectedEdge === se.edge ? '' : undefined}
                  data-dim={dim ? '' : undefined}
                  data-quiet={hoverOnly ? '' : undefined}
                  // Several real connections drawn as one have no single inspector page; opening the district shows them.
                  onClick={(ev) => (sources.length === 1 ? select(ev, { kind: 'edge', index: sources[0] }) : ev.stopPropagation())}
                  onPointerEnter={() => setHoverEdge(se.edge)}
                  onPointerLeave={() => setHoverEdge(null)}
                >
                  <title>{label}</title>
                  <path className="edge-hit" d={se.d} />
                  <path className="edge-line" d={se.d} strokeWidth={se.width} />
                  <polygon className="edge-head" points={points(se.head)} />
                </g>
              )
            })}
          </g>

          <g className="map-overlay" aria-hidden="true">
            {scene.order.map((bi) => {
              const b = scene.blocks[bi] as SceneBlock
              const n = map.nodes[b.node]
              if (!n) return null
              const c = counts[b.node] ?? { warn: 0, all: 0 }
              const act = overlay?.nodes[b.node]
              const dim = focus !== null && !focus.nodes.has(b.node)
              const level = levelOf(act, session, pullRequest)
              const stat = session && act ? (pullRequest ? (act.changedFiles > 0 ? `+${act.added} −${act.removed}` : '') : activityText(act)) : (b.stat?.text ?? '')
              const changed = session && act ? act.changedFiles : 0
              const hub = n.kind === 'component' && n.fanIn >= HUB_FAN_IN ? `${n.fanIn} depend on this` : ''
              const hubWidth = hub.length * 5.8 + 16
              return (
                <g key={b.node} className="map-tags" data-dim={dim ? '' : undefined} data-act={level}>
                  <text className="map-name" x={b.name.at.x} y={b.name.at.y} textAnchor="middle" dominantBaseline="central">
                    {fitLabel(n.name, (b.w - 12) / textScale)}
                  </text>
                  {b.stat && stat !== '' && (
                    <text className="map-stat" x={b.stat.at.x} y={b.stat.at.y + 4} textAnchor="middle" dominantBaseline="central">
                      {fitLabel(stat, (b.w - 12) / textScale)}
                    </text>
                  )}
                  {c.all > 0 && (
                    <g className="map-pin" data-kind="finding" data-warn={c.warn > 0 ? '' : undefined} transform={`translate(${b.pinFinding.x} ${b.pinFinding.y})`}>
                      <circle r="8" />
                      <text textAnchor="middle" dominantBaseline="central">
                        {c.all > 9 ? '9+' : c.all}
                      </text>
                    </g>
                  )}
                  {n.entryIds.length > 0 && (
                    <g className="map-pin" data-kind="entry" transform={`translate(${b.pinEntry.x} ${b.pinEntry.y})`}>
                      <circle r="8" />
                      <path d="M-2.5 -3.5 L3.5 0 L-2.5 3.5 Z" />
                    </g>
                  )}
                  {changed > 0 && (
                    <g className="map-pin" data-kind="change" transform={`translate(${(b.pinEntry.x + b.pinFinding.x) / 2} ${b.pinEntry.y - 12})`}>
                      <rect x={-pillWidth(changed) / 2} y="-7" width={pillWidth(changed)} height="14" rx="7" />
                      <text textAnchor="middle" dominantBaseline="central">
                        {changed} changed
                      </text>
                    </g>
                  )}
                  {hub !== '' && (
                    <g className="map-pin" data-kind="hub" transform={`translate(${(b.front[0].x + b.front[1].x) / 2} ${b.front[0].y + 9})`}>
                      <rect x={-hubWidth / 2} y="-7" width={hubWidth} height="14" rx="7" />
                      <text textAnchor="middle" dominantBaseline="central">
                        {hub}
                      </text>
                    </g>
                  )}
                </g>
              )
            })}
          </g>

          <g className="map-labels" aria-hidden="true">
            {drawn.map((se) => {
              const e = map.edges[se.edge]
              if (!e) return null
              const show = showAllLabels || hoverEdge === se.edge || selectedEdge === se.edge || (focus?.edges.has(se.edge) ?? false)
              if (!show) return null
              return (
                <text key={se.edge} className="edge-label" x={se.label.x} y={se.label.y - 6} textAnchor="middle">
                  {edgeText(e)}
                </text>
              )
            })}
          </g>

          {fold && scene.groups.length > 0 && (
            <g className="map-floor-labels">
              {scene.groups.map((g) => (
                <g
                  key={g.id}
                  className="map-floor-label"
                  role="button"
                  tabIndex={0}
                  aria-label={`${g.label}, open. Fold it back into one block`}
                  transform={`translate(${g.labelAt.x + 6} ${g.labelAt.y + 10})`}
                  onClick={(e) => {
                    e.stopPropagation()
                    fold.onOpen(g.id, false)
                  }}
                  onKeyDown={(e) => {
                    if (e.key !== 'Enter' && e.key !== ' ') return
                    e.preventDefault()
                    fold.onOpen(g.id, false)
                  }}
                >
                  <rect x="0" y="-8" width={fitLabel(g.label, 160).length * 6.4 + 34} height="16" rx="8" />
                  <text x="9" y="0" dominantBaseline="central">
                    {fitLabel(g.label, 160)}
                  </text>
                  <text className="map-floor-x" x={fitLabel(g.label, 160).length * 6.4 + 22} y="0" dominantBaseline="central" textAnchor="middle">
                    ×
                  </text>
                </g>
              ))}
            </g>
          )}
        </svg>
        <p id={keysId} className="sr-only">
          Arrow keys move between parts, Enter selects one, Escape clears the selection, plus and minus zoom, zero fits the whole map. Connections are listed in the inspector for the selected part.
          {folding && ' A block that stands for a folder of parts opens with a second Enter or a double click.'}
        </p>
        {busy && (
          <p className="map-busy" role="status">
            Reading the repository again…
          </p>
        )}
        {notice && (
          <p className="map-busy map-failed" role="alert">
            {notice}
          </p>
        )}
        {scene.edges.length > QUIET_ABOVE && (
          <p className="map-quiet" role="status">
            {quiet ? `${scene.edges.length} connections, hidden until you point at a part.` : `Showing all ${scene.edges.length} connections.`}
            <button type="button" className="link-button" onClick={() => setShowAll(quiet)}>
              {quiet ? 'Show all' : 'Hide'}
            </button>
          </p>
        )}
        <Legend map={map} scene={scene} />
      </div>
    </>
  )
}