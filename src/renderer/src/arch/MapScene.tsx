// The 2.5D scene as one SVG, drawn from props alone: it reads no store and no repository, so the Architecture tab and any
// other view (the final review) can embed it. Geometry comes from `layoutScene`; this file draws it, moves the camera
// and turns clicks and keys into `onPick` calls.
import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactElement, type ReactNode } from 'react'
import type { Overlay } from '@core/arch/overlay'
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

const points = (list: readonly Pt[]): string => list.map((p) => `${p.x},${p.y}`).join(' ')

const edgeText = (e: ArchEdge): string => {
  if (e.labels.length === 0) return EDGE_STYLE[e.kind].label
  const more = e.labels.length > 2 ? ` +${e.labels.length - 2}` : ''
  return fitLabel(e.labels.slice(0, 2).join(', '), 190) + more
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`

/** Wide enough for "N changed" at the pin text size. */
const pillWidth = (changed: number): number => (String(changed).length + 8) * 5.8 + 14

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

export interface MapToolbarProps {
  map: CodebaseMap
  lens: Lens
  tilt: TiltName
  showQuality: boolean
  reach: MapTrace | null
  camera: MapCamera
  onLens: (lens: Lens) => void
  onTilt: (tilt: TiltName) => void
  onToggleQuality: () => void
  onClearReach: () => void
}

export function MapToolbar({ map, lens, tilt, showQuality: quality, reach: trace, camera, onLens, onTilt, onToggleQuality, onClearReach }: MapToolbarProps): ReactElement {
  const traced = trace ? map.nodes[trace.node] : undefined
  const hasQuality = map.tiers.includes('quality')

  return (
    <div className="map-toolbar">
      <div className="segmented" role="group" aria-label="Lens">
        {LENSES.map((l) => (
          <button key={l.id} type="button" aria-pressed={lens === l.id} title={l.blurb} onClick={() => onLens(l.id)}>
            {l.label}
          </button>
        ))}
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
export function LensNote({ lens, overlay }: { lens: Lens; overlay: Overlay | null }): ReactElement {
  const session = lens === 'session'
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
  const bits = [n.name, TIER_INFO[n.tier].label, n.kind === 'component' ? `${plural(n.files, 'file')}, ${n.loc} lines` : n.subtitle]
  if (counts.all > 0) bits.push(plural(counts.all, 'finding'))
  if (n.entryIds.length > 0) bits.push('entry point')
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
  onPick: (pick: MapPick | null) => void
  /** Shows "reading again" over a map that is still on screen. */
  busy?: boolean
  /** A message shown over the map, for example that the last re-analysis failed. */
  notice?: ReactNode
  /** Rendered above the scene with the camera controls, for a toolbar and notes. */
  toolbar?: (camera: MapCamera) => ReactNode
  /** Prefix of the element ids, which differs when two scenes share a page. */
  idPrefix?: string
}

export function MapScene({ map, overlay, lens, tilt, showQuality: quality, pick, reach: trace = null, emphasis = null, onPick, busy = false, notice = null, toolbar, idPrefix = 'map' }: MapSceneProps): ReactElement {
  const keysId = `${idPrefix}-keys`
  const counts = useMemo(() => findingCounts(map), [map])
  const scene = useMemo(() => layoutScene(map, sceneOptionsFor(lens, tilt, quality)), [map, lens, tilt, quality])

  const [hover, setHover] = useState<number | null>(null)
  const [hoverEdge, setHoverEdge] = useState<number | null>(null)
  const [tabStop, setTabStop] = useState(0)
  const raised = emphasis !== null && emphasis.size > 0 ? emphasis : null
  const focus = useMemo(() => (raised ? induced(map, raised) : focusFor(map, pick, trace, hover)), [map, raised, pick, trace, hover])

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
  const fit = useMemo(() => fitView(scene.bounds, aspect), [scene, aspect])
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
    const bi = s.blockOfNode[pickedNode(map, pick)] ?? -1
    const box = s.blocks[bi]?.box
    if (!box) return
    const inside = box.x >= v.x && box.y >= v.y && box.x + box.w <= v.x + v.w && box.y + box.h <= v.y + v.h
    if (!inside) setCam({ scene: s, view: focusView(v, box) })
  }, [pickKey, map])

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
      onPick({ kind: 'node', index: b.node })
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
  const selectedNode = pick?.kind === 'node' ? pick.index : -1
  const selectedEdge = pick?.kind === 'edge' ? pick.index : -1
  const showAllLabels = lens === 'flow' && scene.edges.length <= 14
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

          <g>
            {scene.order.map((bi) => {
              const b = scene.blocks[bi] as SceneBlock
              const n = map.nodes[b.node]
              if (!n) return null
              const act = overlay?.nodes[b.node]
              const level = !session || !act ? undefined : act.edits > 0 ? 'edit' : act.reads > 0 ? 'read' : 'none'
              const dim = focus !== null && !focus.nodes.has(b.node)
              return (
                <g
                  key={b.node}
                  id={`${idPrefix}-block-${b.node}`}
                  className="map-block"
                  data-tier={b.tier}
                  data-kind={n.kind}
                  data-selected={selectedNode === b.node ? '' : undefined}
                  data-raised={raised?.has(b.node) ? '' : undefined}
                  data-dim={dim ? '' : undefined}
                  data-act={level}
                  data-fail={session && act && act.failures > 0 ? '' : undefined}
                  role="button"
                  tabIndex={bi === stop ? 0 : -1}
                  aria-pressed={selectedNode === b.node}
                  aria-label={blockLabel(map, b, counts[b.node] ?? { warn: 0, all: 0 })}
                  onClick={(e) => select(e, { kind: 'node', index: b.node })}
                  onKeyDown={(e) => onBlockKey(e, bi)}
                  onFocus={() => setTabStop(bi)}
                  onPointerEnter={() => setHover(b.node)}
                  onPointerLeave={() => setHover(null)}
                >
                  <polygon className="face face-side" points={points(b.side)} />
                  <polygon className="face face-front" points={points(b.front)} />
                  <polygon className="face face-top" points={points(b.top)} />
                </g>
              )
            })}
          </g>

          <g className="map-edges">
            {scene.edges.map((se) => {
              const e = map.edges[se.edge]
              if (!e) return null
              const dim = focus !== null && !focus.edges.has(se.edge)
              return (
                <g
                  key={se.edge}
                  className="map-edge"
                  data-kind={e.kind}
                  data-warn={e.findings.length > 0 ? '' : undefined}
                  data-type-only={e.typeOnly ? '' : undefined}
                  data-selected={selectedEdge === se.edge ? '' : undefined}
                  data-dim={dim ? '' : undefined}
                  onClick={(ev) => select(ev, { kind: 'edge', index: se.edge })}
                  onPointerEnter={() => setHoverEdge(se.edge)}
                  onPointerLeave={() => setHoverEdge(null)}
                >
                  <title>{`${EDGE_STYLE[e.kind].label}: ${map.nodes[e.from]?.name ?? ''} to ${map.nodes[e.to]?.name ?? ''}`}</title>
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
              const level = !session || !act ? undefined : act.edits > 0 ? 'edit' : act.reads > 0 ? 'read' : 'none'
              const stat = session && act ? activityText(act) : (b.stat?.text ?? '')
              const changed = session && act ? act.changedFiles : 0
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
                </g>
              )
            })}
          </g>

          <g className="map-labels" aria-hidden="true">
            {scene.edges.map((se) => {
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
        </svg>
        <p id={keysId} className="sr-only">
          Arrow keys move between parts, Enter selects one, Escape clears the selection, plus and minus zoom, zero fits the whole map. Connections are listed in the inspector for the selected part.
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
        <Legend map={map} scene={scene} />
      </div>
    </>
  )
}