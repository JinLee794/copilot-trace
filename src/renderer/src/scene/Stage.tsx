// The centre panel: the paper diorama with its backdrop, camera controls and breadcrumbs, or the same steps as a list
// when WebGL is unavailable or the user prefers it.
import { useEffect, useRef, useState, type ReactElement } from 'react'
import { formatBytes, plural } from '@core/format'
import { isQuestion } from '@core/playback'
import { basename } from '@core/paths'
import { resetFilters, setCameraMode } from '../actions'
import { DialogueAnnouncer, DialogueBox } from '../components/Dialogue'
import { EventList } from '../components/LeftPanel'
import { useLineAt } from '../dialogue'
import { Glyph } from '../components/glyphs'
import type { Derived } from '../derived'
import { stepLabel } from '../labels'
import { useRenderPolicy, useSceneDemand } from '../renderPolicy'
import { setState, useTrace, type CameraMode } from '../store'
import { Diorama, webglAvailable } from './Diorama'
import { setReviewCenter } from '../review/model'

const MODES: Array<{ id: CameraMode; label: string; hint: string }> = [
  { id: 'overview', label: 'Overview', hint: 'See the whole path (1)' },
  { id: 'follow', label: 'Follow', hint: 'Keep Copilot in frame (2 or F)' },
  { id: 'inspect', label: 'Inspect', hint: 'Pan and zoom yourself (3)' }
]

const CLOUD = (
  <>
    <g className="bd-cloud-shade" transform="translate(0 6)">
      <rect x="-70" y="8" width="140" height="30" rx="15" />
      <circle cx="-22" cy="8" r="24" />
      <circle cx="18" cy="0" r="30" />
      <circle cx="50" cy="14" r="18" />
    </g>
    <g className="bd-cloud-top">
      <rect x="-70" y="8" width="140" height="30" rx="15" />
      <circle cx="-22" cy="8" r="24" />
      <circle cx="18" cy="0" r="30" />
      <circle cx="50" cy="14" r="18" />
    </g>
  </>
)

const HILL_FAR = 'M0 240V132C70 96 150 96 220 134S360 176 430 128 590 86 660 126 730 150 760 132V240Z'
const HILL_NEAR = 'M0 220V150C80 120 170 118 250 148S400 176 470 146 620 112 700 138 745 150 760 150V220Z'

const PINE = (
  <>
    <g className="bd-pine-shade" transform="translate(3 3)">
      <path d="M-15 -4L0 -30L15 -4Z" />
      <path d="M-12 -22L0 -46L12 -22Z" />
      <path d="M-9 -38L0 -58L9 -38Z" />
    </g>
    <rect className="bd-pine-trunk" x="-2.5" y="-6" width="5" height="10" />
    <path className="bd-pine-1" d="M-15 -4L0 -30L15 -4Z" />
    <path className="bd-pine-2" d="M-12 -22L0 -46L12 -22Z" />
    <path className="bd-pine-3" d="M-9 -38L0 -58L9 -38Z" />
  </>
)

/** Paper hills, clouds and pines that drift slower than the scene, so the camera feels like it is moving through something. */
function Backdrop(): ReactElement {
  return (
    <div className="backdrop" aria-hidden="true">
      <svg className="bd-layer bd-clouds" height="220" focusable="false">
        <defs>
          <g id="bd-cloud">{CLOUD}</g>
          <pattern id="bd-clouds-tile" width="760" height="220" patternUnits="userSpaceOnUse">
            <use href="#bd-cloud" transform="translate(110 70)" />
            <use href="#bd-cloud" transform="translate(430 42) scale(0.7)" />
            <use href="#bd-cloud" transform="translate(650 118) scale(0.85)" />
          </pattern>
        </defs>
        <rect width="100%" height="220" fill="url(#bd-clouds-tile)" />
      </svg>
      <svg className="bd-layer bd-far" height="240" focusable="false">
        <defs>
          <pattern id="bd-far-tile" width="760" height="240" patternUnits="userSpaceOnUse">
            <path className="bd-far-shade" d={HILL_FAR} transform="translate(0 5)" />
            <path className="bd-far-top" d={HILL_FAR} />
          </pattern>
        </defs>
        <rect width="100%" height="240" fill="url(#bd-far-tile)" />
      </svg>
      <svg className="bd-layer bd-near" height="220" focusable="false">
        <defs>
          <g id="bd-pine">{PINE}</g>
          <pattern id="bd-near-tile" width="760" height="220" patternUnits="userSpaceOnUse">
            <path className="bd-near-shade" d={HILL_NEAR} transform="translate(0 5)" />
            <path className="bd-near-top" d={HILL_NEAR} />
            <use href="#bd-pine" transform="translate(70 176)" />
            <use href="#bd-pine" transform="translate(128 184) scale(1.25)" />
            <use href="#bd-pine" transform="translate(340 182) scale(0.9)" />
            <use href="#bd-pine" transform="translate(392 176)" />
            <use href="#bd-pine" transform="translate(566 170) scale(1.1)" />
            <use href="#bd-pine" transform="translate(648 180) scale(0.85)" />
          </pattern>
        </defs>
        <rect width="100%" height="220" fill="url(#bd-near-tile)" />
      </svg>
    </div>
  )
}

function ModeControl(): ReactElement {
  const mode = useTrace((s) => s.cameraMode)
  const view = useTrace((s) => s.centerView)
  return (
    <div className="stage-controls">
      <div className="mode-control" role="group" aria-label="Camera">
        {MODES.map((m) => (
          <button key={m.id} type="button" aria-pressed={mode === m.id} title={m.hint} onClick={() => setCameraMode(m.id)} disabled={view === 'list'}>
            {m.label}
          </button>
        ))}
      </div>
      <div className="mode-control" role="group" aria-label="Centre view">
        <button type="button" aria-pressed={view === 'scene'} onClick={() => setState({ centerView: 'scene' })}>
          Scene
        </button>
        <button type="button" aria-pressed={view === 'list'} onClick={() => setState({ centerView: 'list' })}>
          List
        </button>
      </div>
    </div>
  )
}

/** The last few steps up to the playhead. Decorative: the announcer and the lists carry the same information in text. */
function Breadcrumbs({ derived }: { derived: Derived }): ReactElement | null {
  const pos = useTrace((s) => s.pos)
  const playing = useTrace((s) => s.playing)
  const last = Math.min(pos, derived.order.length - 1)
  if (last < 0) return null
  const items = []
  for (let p = Math.max(0, last - 2); p <= last; p++) {
    const step = derived.steps[derived.order[p]]
    if (!step) continue
    items.push(
      <li key={step.id} data-current={p === last ? '' : undefined} data-asking={p === last && !playing && isQuestion(step) ? '' : undefined}>
        {stepLabel(step)}
      </li>
    )
  }
  return (
    <ol className="crumbs" aria-hidden="true">
      {items}
    </ol>
  )
}

interface Perf {
  frames: number
  driverMs: number
  intervalMs: number
  drawCalls: number
  triangles: number
  textures: number
  cards: number
  cardTextures: number
  zoom: number
}

function PerfHud(): ReactElement | null {
  const [perf, setPerf] = useState<Perf | null>(null)
  useEffect(() => {
    const read = (): void => setPerf((window.__trace?.perf as Perf | undefined) ?? null)
    read()
    const id = window.setInterval(read, 500)
    return () => window.clearInterval(id)
  }, [])
  if (!perf) return <div className="hud">Waiting for the first frame…</div>
  return (
    <dl className="hud" aria-label="Render statistics">
      <div>
        <dt>Frames drawn</dt>
        <dd>{perf.frames.toLocaleString('en-US')}</dd>
      </div>
      <div>
        <dt>Frame gap</dt>
        <dd>{perf.intervalMs} ms</dd>
      </div>
      <div>
        <dt>Scene work</dt>
        <dd>{perf.driverMs} ms</dd>
      </div>
      <div>
        <dt>Draw calls</dt>
        <dd>{perf.drawCalls}</dd>
      </div>
      <div>
        <dt>Triangles</dt>
        <dd>{perf.triangles.toLocaleString('en-US')}</dd>
      </div>
      <div>
        <dt>Cards</dt>
        <dd>
          {perf.cards} ({perf.cardTextures} textures)
        </dd>
      </div>
    </dl>
  )
}

function LoadingOverlay(): ReactElement | null {
  const load = useTrace((s) => s.load)
  if (load.status !== 'loading') return null
  const known = load.total !== undefined && load.total > 0 && load.bytes !== undefined
  const pct = known ? Math.min(100, Math.round(((load.bytes ?? 0) / (load.total ?? 1)) * 100)) : 0
  return (
    <div className="overlay" role="status">
      <div className="overlay-card">
        <p className="overlay-title">Reading {load.label}…</p>
        <div className="progress" role="progressbar" aria-label="Reading the log" aria-valuemin={0} aria-valuemax={100} aria-valuenow={known ? pct : undefined} data-indeterminate={known ? undefined : ''}>
          <span style={known ? { width: `${pct}%` } : undefined} />
        </div>
        <p className="overlay-sub">
          {known ? `${formatBytes(load.bytes ?? 0)} of ${formatBytes(load.total ?? 0)}` : 'Starting'}
          {load.records ? ` · ${load.records.toLocaleString('en-US')} records` : ''}
        </p>
      </div>
    </div>
  )
}

function LoadError(): ReactElement | null {
  const load = useTrace((s) => s.load)
  if (load.status !== 'error') return null
  return (
    <div className="overlay-banner" role="alert">
      <Glyph name="alert" size={16} />
      <p>{load.message}</p>
      <button type="button" className="link-button" onClick={() => setState({ load: { status: 'idle' } })}>
        Dismiss
      </button>
    </div>
  )
}

function EmptyState({ derived }: { derived: Derived }): ReactElement {
  const tab = useTrace((s) => s.tab)
  const file = useTrace((s) => s.changes.file)
  const session = useTrace((s) => s.session)
  const none = (session?.steps.length ?? 0) === 0
  if (none) {
    return (
      <div className="empty-state">
        <h2>This log has no steps</h2>
        <p>It parsed, but nothing in it looks like a tool call, prompt or question. The import report lists what was found.</p>
        <button type="button" className="button" onClick={() => setState({ dialog: 'report' })}>
          Open the import report
        </button>
      </div>
    )
  }
  if (tab === 'changes') {
    return (
      <div className="empty-state">
        <h2>{file ? `No recorded step names ${basename(file)}` : 'No recorded edits'}</h2>
        <p>The log may not record changes to this file, or they happened outside this session. The comparison on the left is still exact.</p>
      </div>
    )
  }
  return (
    <div className="empty-state">
      <h2>No steps match the filters</h2>
      <p>{plural(derived.steps.length, 'step')} are hidden by the current filters or search.</p>
      <button type="button" className="button" onClick={() => resetFilters()}>
        Clear filters
      </button>
    </div>
  )
}

/** The recorded line at the playhead, if the playhead is at one. Scrubbing shows the line for wherever it lands. */
function StageDialogue({ derived }: { derived: Derived }): ReactElement {
  const line = useLineAt(derived.order)
  return (
    <>
      <DialogueAnnouncer line={line} />
      {line && <DialogueBox key={line.id} line={line} t0={derived.t0} place="stage" />}
    </>
  )
}

function StoryTitle(): ReactElement | null {
  const tab = useTrace((s) => s.tab)
  const file = useTrace((s) => s.changes.file)
  if (tab !== 'changes') return null
  return (
    <div className="stage-title">
      <div className="segmented stage-title-switch" role="group" aria-label="Centre view">
        <button type="button" aria-pressed={false} onClick={() => setReviewCenter('board')}>
          Board
        </button>
        <button type="button" aria-pressed>
          Replay
        </button>
      </div>
      <h2>{file ? `Recorded steps for ${basename(file)}` : 'Session replay'}</h2>
      <p>{file ? 'Only steps that name this file, plus commands that look like validation.' : 'Every recorded step except housekeeping, in order.'}</p>
    </div>
  )
}

export function Stage({ derived }: { derived: Derived }): ReactElement {
  const ref = useRef<HTMLElement | null>(null)
  const mode = useTrace((s) => s.cameraMode)
  const view = useTrace((s) => s.centerView)
  const hud = useTrace((s) => s.perfHud)
  const [gl] = useState(() => webglAvailable())
  const [lost, setLost] = useState(false)
  const slot = useRenderPolicy((p) => p.scene)
  const wantsScene = view === 'scene' && gl && !lost
  useSceneDemand(wantsScene)
  const showScene = wantsScene && slot === 'allowed'
  const waiting = wantsScene && slot === 'waiting'
  // While the host answers (a few milliseconds) nothing is drawn rather than flashing the list; if no answer comes, as
  // while the panel reconnects, the steps are listed.
  const [waitedLong, setWaitedLong] = useState(false)
  useEffect(() => {
    setWaitedLong(false)
    if (!waiting) return
    const timer = window.setTimeout(() => setWaitedLong(true), 1500)
    return () => window.clearTimeout(timer)
  }, [waiting])
  const showList = !showScene && (!waiting || waitedLong)
  const empty = derived.order.length === 0

  return (
    <section className="stage" ref={ref} data-mode={mode} data-view={showScene ? 'scene' : 'list'} data-head-off="false" aria-label="Session scene">
      <Backdrop />
      {showScene && <Diorama derived={derived} stage={ref} onContextLost={setLost} />}
      {showScene && !empty && <Breadcrumbs derived={derived} />}
      {showScene && !empty && <StageDialogue derived={derived} />}
      {showList && !empty && (
        <div className="stage-list">
          {view === 'scene' && (
            <p className="note stage-note" role="status">
              {waiting
                ? 'The 3D scene is waiting for the TRACE canvas server, so the steps are listed for now.'
                : wantsScene
                ? 'Two TRACE 3D scenes are already open in other panels or conversations, so the steps are listed instead. This view draws the scene when one of them closes.'
                : gl
                  ? 'The 3D scene lost its graphics context, so the steps are listed instead.'
                  : 'WebGL is not available on this computer, so the steps are listed instead of drawn.'}
              {gl && lost && (
                <>
                  {' '}
                  <button type="button" className="link-button" onClick={() => setLost(false)}>
                    Try the scene again
                  </button>
                </>
              )}
            </p>
          )}
          <EventList derived={derived} wide />
        </div>
      )}
      <StoryTitle />
      <ModeControl />
      {empty && <EmptyState derived={derived} />}
      <button type="button" className="find-copilot" onClick={() => setCameraMode('follow')}>
        <Glyph name="fit" size={14} />
        Find Copilot
      </button>
      {hud && showScene && <PerfHud />}
      <LoadingOverlay />
      <LoadError />
    </section>
  )
}
