// Connects the TRACE page to its canvas panel: receives the server's commands over Server-Sent Events and applies them
// through the renderer's own actions, reports what is on screen so canvas actions answer truthfully, suspends drawing
// while the panel is hidden, holds one of the few live 3D scenes shared by every TRACE panel only while it shows one,
// and fits the three-column layout into a narrow side panel.
import { useEffect, useState, type ReactElement } from 'react'
import { createRoot } from 'react-dom/client'
import { offerRepository, openChanges, openSessionById } from '../../renderer/src/actions'
import { Glyph } from '../../renderer/src/components/glyphs'
import { openMap } from '../../renderer/src/mapActions'
import { playhead } from '../../renderer/src/playhead'
import { renderPolicy, setRenderPolicy, useRenderPolicy } from '../../renderer/src/renderPolicy'
import { webglAvailable } from '../../renderer/src/scene/Diorama'
import { emptyChanges, getState, setState, useTrace } from '../../renderer/src/store'
import type { CanvasCommand, CanvasHello, PanelReport, SceneMessage } from '../protocol'
import { canvasApi, clientId, panelBase } from './install'
import { RepoChooser } from './RepoChooser'
import { watchVisibility } from './visibility'
import './canvas.css'

const REPORT_DELAY_MS = 250
const PLAYING_REPORT_DELAY_MS = 2000
/** A hidden view keeps its scene this long, so switching straight back does not rebuild it. */
const HIDDEN_RELEASE_MS = 5000

const queue: CanvasCommand[] = []
let draining = false
let stopped = false
let visible = true
let gl: boolean | null = null
let reportTimer = 0
let lastReport = ''
let source: EventSource | null = null
let connected = false
/** Whether this view has asked for a live scene (and holds or waits for one). */
let sceneAsked = false
let sceneGeneration = 0
let sceneChain: Promise<void> = Promise.resolve()
let hiddenTimer = 0

/**
 * Scene requests go out one after another, so a release can never overtake the request it answers. The answer itself
 * arrives as a `scene` event on the stream, in order with later grants.
 */
function sceneCall(want: boolean, delayMs = 0): void {
  const generation = sceneGeneration
  sceneChain = sceneChain
    .then(async () => {
      if (delayMs > 0) await new Promise((done) => window.setTimeout(done, delayMs))
      const result = await canvasApi.sceneSlot(want)
      if (want && !result.ok && sceneAsked && generation === sceneGeneration) {
        // Not connected (yet, or any more): ask again once the stream is back.
        sceneAsked = false
        setRenderPolicy({ scene: 'waiting' })
      }
    })
    .catch(() => {})
}

function wantsScene(): boolean {
  return !stopped && connected && visible && renderPolicy().sceneDemand > 0
}

/** Takes the scene down, then hands its slot back. */
function giveUpScene(tellServer: boolean): void {
  window.clearTimeout(hiddenTimer)
  hiddenTimer = 0
  if (!sceneAsked) return
  sceneAsked = false
  sceneGeneration++
  setRenderPolicy({ scene: 'waiting' })
  // A beat later, so React has unmounted the scene before another view may mount one.
  if (tellServer) sceneCall(false, 50)
}

function syncScene(): void {
  if (wantsScene()) {
    window.clearTimeout(hiddenTimer)
    hiddenTimer = 0
    if (!sceneAsked) {
      sceneAsked = true
      sceneGeneration++
      sceneCall(true)
    }
    return
  }
  if (!sceneAsked) return
  const policy = renderPolicy()
  if (!visible && connected && !stopped && policy.scene === 'allowed' && policy.sceneDemand > 0) {
    if (!hiddenTimer) {
      hiddenTimer = window.setTimeout(() => {
        hiddenTimer = 0
        if (!wantsScene()) giveUpScene(true)
      }, HIDDEN_RELEASE_MS)
    }
    return
  }
  giveUpScene(connected)
}

function banner(message: string): void {
  let el = document.getElementById('canvas-banner')
  if (!el) {
    el = document.createElement('div')
    el.id = 'canvas-banner'
    el.className = 'canvas-banner'
    el.setAttribute('role', 'alert')
    document.body.append(el)
  }
  el.textContent = message
}

/** This view is finished: another page replaced it, or the panel closed. It stops drawing and stops talking. */
function stop(message: string): void {
  if (stopped) return
  stopped = true
  source?.close()
  source = null
  window.clearTimeout(reportTimer)
  reportTimer = 0
  // The server has let go of this view's scene already.
  giveUpScene(false)
  setRenderPolicy({ suspended: true })
  banner(message)
}

async function apply(command: CanvasCommand): Promise<void> {
  switch (command.kind) {
    case 'open':
      await openSessionById(command.ref, command.label)
      return
    case 'repo': {
      const opened = await canvasApi.openRepository(command.choice, getState().handle)
      if (opened.ok) offerRepository(opened.value)
      else setState({ changes: { ...emptyChanges(), status: 'error', error: opened.error.message }, announce: opened.error.message })
      return
    }
    case 'view':
      if (command.renderer) setState({ centerView: command.renderer })
      if (command.tab === 'process') setState({ tab: 'process' })
      else if (command.tab === 'changes') void openChanges()
      else if (command.tab === 'map') void openMap()
      return
    case 'pick-session':
      setState({ dialog: 'sessions' })
  }
}

async function drain(): Promise<void> {
  if (draining) return
  draining = true
  try {
    while (queue.length > 0 && !stopped) {
      const command = queue.shift() as CanvasCommand
      try {
        await apply(command)
      } catch (error) {
        setState({ announce: error instanceof Error ? error.message : String(error) })
      }
    }
  } finally {
    draining = false
    scheduleReport()
  }
}

function effectiveView(): string {
  const stage = document.querySelector<HTMLElement>('.stage[data-view]')
  return stage?.dataset.view ?? getState().centerView
}

export function buildReport(): PanelReport {
  const s = getState()
  const session = s.session
  gl ??= webglAvailable()
  return {
    visible,
    suspended: useRenderPolicy.getState().suspended,
    tab: s.tab,
    centerView: effectiveView(),
    webgl: gl,
    dialog: s.dialog,
    load: { status: s.load.status, ref: canvasApi.lastRequested(), message: s.load.status === 'error' ? s.load.message : null },
    session: session
      ? {
          ref: session.source.kind === 'demo' ? 'demo' : canvasApi.refOf(s.handle),
          kind: session.source.kind,
          label: session.source.label,
          steps: session.steps.length,
          visibleSteps: playhead.length,
          files: session.files.length,
          records: session.report.records
        }
      : null,
    selected: s.selected,
    playing: s.playing,
    scene: useRenderPolicy.getState().sceneDemand > 0 ? useRenderPolicy.getState().scene : 'none',
    changes: { status: s.changes.status, repo: s.changes.repo?.name ?? null, files: s.changes.set?.files.length ?? null, error: s.changes.error },
    map: { status: s.archMap.status, repo: s.archMap.repo?.name ?? null, parts: s.archMap.map?.nodes.length ?? null, error: s.archMap.error }
  }
}

/**
 * Reports at most a few times a second, and rarely while playing. Never while commands are still being applied or a log
 * is loading, so a report describes their outcome; finishing either schedules the next one.
 */
function scheduleReport(): void {
  if (stopped || source === null || reportTimer !== 0) return
  reportTimer = window.setTimeout(() => {
    reportTimer = 0
    if (draining || queue.length > 0 || getState().load.status === 'loading') return
    const report = buildReport()
    const text = JSON.stringify(report)
    if (text === lastReport) return
    lastReport = text
    void canvasApi.reportState(report).then((result) => {
      if (!result.ok && result.error.code === 'superseded') stop('This TRACE view was opened again in another panel.')
    })
  }, getState().playing ? PLAYING_REPORT_DELAY_MS : REPORT_DELAY_MS)
}

function connect(): void {
  const es = new EventSource(new URL(`events?client=${clientId}`, panelBase))
  source = es
  es.addEventListener('hello', (event) => {
    const hello = JSON.parse((event as MessageEvent<string>).data) as CanvasHello
    setRenderPolicy({ maxDpr: hello.policy.maxDpr, maxFps: hello.policy.maxFps })
    connected = true
    syncScene()
    // A new stream may follow a server restart that forgot this panel's state: say it all again.
    lastReport = ''
    scheduleReport()
  })
  es.addEventListener('scene', (event) => {
    const message = JSON.parse((event as MessageEvent<string>).data) as SceneMessage
    if (sceneAsked) setRenderPolicy({ scene: message.state === 'granted' ? 'allowed' : 'queued' })
  })
  es.addEventListener('progress', (event) => canvasApi.emitProgress(JSON.parse((event as MessageEvent<string>).data)))
  es.addEventListener('command', (event) => {
    queue.push(JSON.parse((event as MessageEvent<string>).data) as CanvasCommand)
    void drain()
  })
  es.addEventListener('superseded', () => stop('This TRACE view was opened again in another panel.'))
  es.addEventListener('closed', () => stop('This TRACE panel was closed.'))
  es.addEventListener('error', () => {
    // The server lets go of a dropped view's scene; take it down too, and ask again on reconnecting.
    connected = false
    giveUpScene(false)
    // The browser retries a dropped stream by itself; a refused one is final.
    if (es.readyState === EventSource.CLOSED) stop('The TRACE canvas server is not running. Ask Copilot to open the panel again.')
  })
}

/** Narrow panels show the left-hand lists as a drawer, opened from this button. */
function DrawerToggle(): ReactElement {
  const [open, setOpen] = useState(false)
  const [top, setTop] = useState(50)
  const tab = useTrace((s) => s.tab)

  useEffect(() => {
    document.documentElement.dataset.drawer = open ? 'open' : 'closed'
    if (!open) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])

  useEffect(() => {
    const place = (): void => {
      const workspace = document.querySelector('.workspace')
      if (workspace) setTop(Math.round(workspace.getBoundingClientRect().top) + 8)
    }
    const observer = new ResizeObserver(place)
    const frame = requestAnimationFrame(() => {
      place()
      for (const el of [document.querySelector('.topbar'), document.querySelector('.workspace')]) if (el) observer.observe(el)
    })
    window.addEventListener('resize', place)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      window.removeEventListener('resize', place)
    }
  }, [tab])

  const label = tab === 'changes' ? 'Changed files' : tab === 'map' ? 'Parts and findings' : 'Files and events'
  return (
    <button type="button" className="canvas-drawer-toggle button" style={{ top }} aria-expanded={open} onClick={() => setOpen(!open)}>
      <Glyph name={open ? 'close' : 'list'} size={14} />
      {open ? 'Close' : label}
    </button>
  )
}

function Chrome(): ReactElement {
  return (
    <>
      <RepoChooser />
      <DrawerToggle />
    </>
  )
}

export function startCanvas(): void {
  const host = document.createElement('div')
  host.id = 'canvas-chrome'
  document.body.append(host)
  createRoot(host).render(<Chrome />)

  watchVisibility(document.documentElement, (now) => {
    visible = now
    if (!stopped) setRenderPolicy({ suspended: !now })
    syncScene()
    scheduleReport()
  })
  useTrace.subscribe(scheduleReport)
  useRenderPolicy.subscribe((policy, previous) => {
    if (policy.sceneDemand !== previous.sceneDemand) syncScene()
    if (policy.scene !== previous.scene || (policy.sceneDemand > 0) !== (previous.sceneDemand > 0)) scheduleReport()
  })
  connect()
}
