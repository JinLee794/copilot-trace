// Shared data model. Everything here is plain JSON so it can cross the worker and IPC boundaries.

/** How a fact was obtained. The UI shows this next to anything that is not a plain recorded value. */
export type Provenance = 'recorded' | 'derived' | 'heuristic'

/** Location of one record in the source file. `line` is 1-based, `offset`/`length` are bytes. */
export interface RawRef {
  line: number
  offset: number
  length: number
}

export type StepKind =
  | 'read'
  | 'edit'
  | 'command'
  | 'search'
  | 'skill'
  | 'input'
  | 'prompt'
  | 'reply'
  | 'error'
  | 'agent'
  | 'other'
  | 'quiet'

export type StepStatus = 'ok' | 'failed' | 'unfinished' | 'info'

export type FlagId =
  | 'retry'
  | 'retried-as'
  | 'course-correction'
  | 'mid-turn'
  | 'validation'
  | 'nonzero-exit'
  | 'interrupted'
  | 'orphan-complete'
  | 'quiet-gap'
  | 'idle-between-turns'
  | 'no-response-recorded'
  | 'oversize-result'
  | 'housekeeping'

export interface StepFlag {
  id: FlagId
  label: string
  provenance: Provenance
  /** Index of a related step, when the flag links two steps. */
  link?: number
}

export interface StepRefs {
  start?: RawRef
  end?: RawRef
  extra?: RawRef[]
}

export interface TraceStep {
  /** Stable within one import: `s<index>`. */
  id: string
  index: number
  kind: StepKind
  /** Finer classification of what happened, e.g. `view`, `create`, `bash`, `question`. */
  op: string
  /** Recorded tool name when the step came from a tool call. */
  tool?: string
  title: string
  detail?: string
  /** Workspace-relative display paths. Home directories are replaced with `~`. */
  paths: string[]
  primaryPath?: string
  ext?: string
  /** Milliseconds since epoch. */
  t0: number
  t1: number
  status: StepStatus
  exitCode?: number
  errorText?: string
  /** Output preview, already sanitised and truncated. */
  resultPreview?: string
  /** Line counts derived from the recorded edit arguments. */
  lines?: { add: number; del: number }
  choices?: string[]
  answer?: string
  responseKind?: string
  turn?: number
  /** Index of the step that spawned this one (recorded `parentToolCallId`). */
  parent?: number
  agent?: string
  skill?: { name: string; source?: string; path?: string }
  /** Recorded `source` of a user message when it is not the person typing (for example another agent session). */
  source?: string
  /** Recorded `phase` of an assistant message, e.g. `commentary` or `final_answer`. */
  phase?: string
  /** An assistant message recorded in several chunks: this is a later chunk, so it starts mid-text. */
  continued?: boolean
  refs: StepRefs
  flags: StepFlag[]
  /** Lower-cased haystack used by the search box. */
  search: string
}

export interface FileTouch {
  path: string
  dir: string
  base: string
  ext: string
  reads: number
  edits: number
  failures: number
  firstStep: number
  lastStep: number
  add: number
  del: number
}

export type DiagnosticCode =
  | 'json-parse-error'
  | 'not-an-object'
  | 'missing-type'
  | 'bad-timestamp'
  | 'out-of-order'
  | 'unknown-event-type'
  | 'orphan-tool-complete'
  | 'unfinished-tool'
  | 'oversize-record'
  | 'truncated-final-record'
  | 'duplicate-tool-call'
  | 'orphan-response'
  | 'step-limit'
  | 'empty-file'

export interface ImportDiagnostic {
  code: DiagnosticCode
  severity: 'info' | 'warn' | 'error'
  message: string
  line?: number
  count: number
}

export interface ImportReport {
  bytes: number
  lines: number
  blankLines: number
  records: number
  malformedLines: number
  oversizeRecords: number
  /** Records carrying model reasoning fields. The fields are never read into the model. */
  withheldReasoning: number
  recognizedTypes: Record<string, number>
  unknownTypes: Record<string, number>
  diagnostics: ImportDiagnostic[]
  elapsedMs: number
}

export interface SessionMeta {
  sessionId?: string
  /** Basename of the working directory only. */
  workspaceName?: string
  producer?: string
  version?: string
  model?: string
  startedAt?: number
  endedAt?: number
}

export interface SourceInfo {
  kind: 'file' | 'demo'
  label: string
  size: number
  mtimeMs?: number
}

export interface ParsedSession {
  meta: SessionMeta
  steps: TraceStep[]
  files: FileTouch[]
  report: ImportReport
  source: SourceInfo
  turns: number
}

/** A record shown as evidence. Only sanitised values ever leave the main process. */
export interface RawEvidence {
  ref: RawRef
  type?: string
  timestamp?: string
  /** Pretty-printed, sanitised JSON. */
  json: string
  redactions: { reasoning: number; secrets: number; truncated: number; binary: number }
  /** True when the source file no longer matches what was imported. */
  sourceChanged?: boolean
  /** A caveat about what is shown, e.g. that an oversize record was not loaded. */
  note?: string
  error?: string
}

export interface SessionSummary {
  id: string
  title: string
  workspaceName?: string
  createdAt?: number
  updatedAt?: number
  bytes: number
  hasEvents: boolean
}
