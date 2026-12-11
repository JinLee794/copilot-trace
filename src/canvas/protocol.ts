// The wire contract between the canvas server (Node, inside the Copilot extension process) and the TRACE page it serves
// in the canvas iframe. The page never sends a file-system path: sessions, repositories and logs are named by ids the
// server issued.

export type CanvasTab = 'process' | 'changes' | 'map'
export type CanvasRenderer = 'scene' | 'list'

/** Things the agent (through a canvas action) or the open input asks the page to do. Applied in order. */
export type CanvasCommand =
  /** Load a session: a discovered session id, or an `@`-prefixed reference to a log Copilot named. */
  | { kind: 'open'; ref: string; label: string }
  /** Open a repository the server registered under `choice` for "Final changes" and Architecture. */
  | { kind: 'repo'; choice: string; name: string }
  | { kind: 'view'; tab?: CanvasTab; renderer?: CanvasRenderer }
  | { kind: 'pick-session' }

export interface CanvasHello {
  instanceId: string
  /** Drawing limits for this host. */
  policy: { maxDpr: number; maxFps: number }
}

/** Sent as the `scene` event: the pool seated this view's scene, or it now waits for one. */
export interface SceneMessage {
  state: 'granted' | 'queued'
}

/** What the page reports about itself, so canvas actions can answer from what is actually on screen. */
export interface PanelReport {
  visible: boolean
  suspended: boolean
  tab: string
  centerView: string
  webgl: boolean
  dialog: string | null
  load: { status: string; ref: string | null; message: string | null }
  session: { ref: string | null; kind: string; label: string; steps: number; visibleSteps: number; files: number; records: number } | null
  selected: number | null
  playing: boolean
  /** The 3D scene: `allowed`, `waiting` for an answer, `queued` behind the two live scenes, or `none` when not shown. */
  scene: string
  changes: { status: string; repo: string | null; files: number | null; error: string | null }
  map: { status: string; repo: string | null; parts: number | null; error: string | null }
}

export interface RepoChoice {
  id: string
  name: string
  /** Location with the home folder shown as `~`. */
  label: string
  origin: 'session' | 'copilot' | 'workspace' | 'recent'
}

/** Methods the page may call at `api/<method>`. Everything else is refused. */
export const API_METHODS = [
  'listSessions',
  'loadSession',
  'cancelLoad',
  'releaseSession',
  'getEvidence',
  'repoForSession',
  'listRepositories',
  'openRepository',
  'compare',
  'fileDiff',
  'fileContent',
  'analyzeCodebase',
  'openPullRequest',
  'checkPullRequest',
  'repinPullRequest',
  'loadPrFeedback',
  'getPrDetail',
  'closePullRequest',
  'sceneSlot',
  'reportState'
] as const

export type ApiMethod = (typeof API_METHODS)[number]

/** Header naming the page instance, so a view replaced by a newer one is refused instead of competing with it. */
export const CLIENT_HEADER = 'x-trace-client'
