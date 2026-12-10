// Turns a Copilot `events.jsonl` byte stream into display steps.
// Environment-agnostic (no Node or DOM APIs) so the same code runs in the parser worker, the main process and the demo.
// The input is untrusted: nothing named in a log is ever executed, fetched or opened, and reasoning fields are never read.
import { classifyTool, type PerFile } from './classify'
import { formatBytes, formatDuration, plural } from './format'
import { flagRetries, GapTracker, looksLikeCorrection, looksLikeValidation, retryKey, type GapCandidate } from './heuristics'
import { LineSplitter, type LineEvent } from './lineSplitter'
import { basename, dirname, displayPath, extLabel } from './paths'
import { clip, hasReasoningFields, looksBinary, plainTitle, REASONING_TYPE, redactText } from './sanitize'
import type {
  DiagnosticCode,
  FileTouch,
  ImportDiagnostic,
  ImportReport,
  ParsedSession,
  RawRef,
  SessionMeta,
  SourceInfo,
  StepFlag,
  StepStatus,
  TraceStep
} from './types'

export const DEFAULT_MAX_LINE_BYTES = 1024 * 1024
export const DEFAULT_MAX_STEPS = 50_000
const MIN_TIME = Date.UTC(2000, 0, 1)
const MAX_TIME = Date.UTC(2100, 0, 1)

export interface ImportOptions {
  source?: Partial<SourceInfo>
  /** Working directory hint, used only to shorten displayed paths. It is never copied into the result. */
  cwd?: string
  maxLineBytes?: number
  maxSteps?: number
}

type Rec = Record<string, unknown>

interface Side {
  seq: number
  callId?: string
  housekeeping: boolean
  command?: string
  perFile?: PerFile[]
  parentSeq?: number
  skillMerged?: boolean
  completeMerged?: boolean
}

type Work = TraceStep & { x: Side }

interface CompleteInfo {
  success?: boolean
  errorText?: string
  exitCode?: number
  preview?: string
  oversize?: number
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined)
const obj = (v: unknown): Rec | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : undefined)

const SEVERITY: Record<DiagnosticCode, ImportDiagnostic['severity']> = {
  'json-parse-error': 'error',
  'not-an-object': 'warn',
  'missing-type': 'warn',
  'bad-timestamp': 'warn',
  'out-of-order': 'info',
  'unknown-event-type': 'info',
  'orphan-tool-complete': 'warn',
  'unfinished-tool': 'info',
  'oversize-record': 'info',
  'truncated-final-record': 'warn',
  'duplicate-tool-call': 'warn',
  'orphan-response': 'warn',
  'step-limit': 'warn',
  'empty-file': 'warn'
}

/** Event types the importer reads. Everything else is either silently counted or reported as unknown. */
const HANDLED = new Set([
  'session.start',
  'session.resume',
  'session.info',
  'session.warning',
  'session.error',
  'session.mode_changed',
  'session.task_complete',
  'session.shutdown',
  'user.message',
  'assistant.message',
  'assistant.turn_start',
  'assistant.turn_end',
  'tool.execution_start',
  'tool.execution_complete',
  'skill.invoked',
  'human_response.recorded',
  'external_tool.requested',
  'external_tool.completed',
  'abort',
  'subagent.started',
  'subagent.completed',
  'subagent.failed'
])

/** Bookkeeping, usage and context records. They are counted so the report is complete, but never drawn. */
const SILENT_TYPES = new Set([
  'assistant.usage',
  'assistant.message_delta',
  'assistant.streaming_delta',
  'tool.execution_progress',
  'tool.execution_partial_result',
  'tool.user_requested',
  'pending_messages.modified'
])
const SILENT_PREFIXES = [
  'hook.',
  'system.',
  'instruction.',
  'skill.context',
  'session.usage',
  'session.fusion',
  'session.binary_asset',
  'session.tool_baseline',
  'session.permission',
  'session.auto_mode',
  'session.compaction',
  'session.context',
  'session.model',
  'session.mode_notice',
  'session.title',
  'session.idle',
  'session.truncation',
  'session.snapshot',
  'session.handoff',
  'session.workspace',
  'session.plan',
  'session.background'
]

function isSilent(type: string): boolean {
  return SILENT_TYPES.has(type) || SILENT_PREFIXES.some((p) => type.startsWith(p))
}

function parseTime(value: unknown): number | undefined {
  const t = typeof value === 'string' ? Date.parse(value) : typeof value === 'number' ? value : NaN
  return Number.isFinite(t) && t >= MIN_TIME && t <= MAX_TIME ? t : undefined
}

function now(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now()
}

export class SessionImporter {
  private readonly splitter: LineSplitter
  private readonly decoder = new TextDecoder('utf-8')
  private readonly started = now()
  private readonly maxLineBytes: number
  private readonly maxSteps: number
  private readonly sourceHint: Partial<SourceInfo>

  private readonly work: Work[] = []
  private readonly byCall = new Map<string, Work>()
  private readonly reqToCall = new Map<string, string>()
  /** Tool calls that have started and are not known to be finished; used to tell "quiet" from "busy". */
  private readonly coverage = new Set<Work>()
  private readonly gaps = new GapTracker()
  private readonly diags = new Map<DiagnosticCode, { count: number; line?: number }>()
  private readonly recognized = new Map<string, number>()
  private readonly unknown = new Map<string, number>()

  private cwd?: string
  private meta: SessionMeta = {}
  private sawStart = false
  private firstT?: number
  private lastT?: number
  private depth = 0
  /** Idle time is only claimed for logs that record turn boundaries at all; otherwise a gap stays a heuristic quiet gap. */
  private sawTurnEvents = false
  private turns = 0
  private abortPending = false
  private records = 0
  private blank = 0
  private malformed = 0
  private oversize = 0
  private withheld = 0
  private result?: ParsedSession

  constructor(options: ImportOptions = {}) {
    this.maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES
    this.maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS
    this.sourceHint = options.source ?? {}
    this.cwd = options.cwd
    if (options.cwd) this.meta.workspaceName = basename(options.cwd)
    this.splitter = new LineSplitter(this.maxLineBytes, (ev) => this.onLine(ev))
  }

  get bytesSeen(): number {
    return this.splitter.bytesSeen
  }

  get linesSeen(): number {
    return this.splitter.linesSeen
  }

  push(chunk: Uint8Array): void {
    if (this.result) throw new Error('importer already finished')
    this.splitter.push(chunk)
  }

  finish(): ParsedSession {
    if (this.result) return this.result
    this.splitter.end()
    this.result = this.build()
    return this.result
  }

  // ---- line handling -------------------------------------------------------------------------------------------

  private onLine(ev: LineEvent): void {
    if (ev.bytes === null) return this.onOversize(ev)
    let bytes = ev.bytes
    if (ev.line === 1 && bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) bytes = bytes.subarray(3)
    if (bytes.length === 0) {
      this.blank++
      return
    }
    const text = this.decoder.decode(bytes)
    if (text.trim().length === 0) {
      this.blank++
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      this.malformed++
      this.diag(ev.terminated ? 'json-parse-error' : 'truncated-final-record', ev.line)
      return
    }
    const rec = obj(parsed)
    if (!rec) {
      this.malformed++
      this.diag('not-an-object', ev.line)
      return
    }
    const type = rec.type
    if (typeof type !== 'string' || type.length === 0) {
      this.malformed++
      this.diag('missing-type', ev.line)
      return
    }
    this.records++
    const t = this.timeOf(ev.line, rec.timestamp)
    this.observeGap(t)
    this.dispatch(type, obj(rec.data) ?? {}, t, { line: ev.line, offset: ev.offset, length: ev.length })
  }

  /** Records above the line limit are not parsed. Their type, call id, success flag and time are read from the head and tail. */
  private onOversize(ev: LineEvent): void {
    const head = ev.head ? this.decoder.decode(ev.head) : ''
    const tail = ev.tail ? this.decoder.decode(ev.tail) : ''
    const type = /^\s*\{\s*"type"\s*:\s*"([^"\\]{1,80})"/.exec(head)?.[1]
    this.oversize++
    this.diag('oversize-record', ev.line)
    if (!type) {
      this.malformed++
      this.diag('json-parse-error', ev.line)
      return
    }
    this.records++
    const t = this.timeOf(ev.line, /"timestamp"\s*:\s*"([^"\\]{10,40})"/.exec(tail)?.[1])
    this.observeGap(t)
    const ref: RawRef = { line: ev.line, offset: ev.offset, length: ev.length }
    const callId = /"toolCallId"\s*:\s*"([^"\\]{1,200})"/.exec(head)?.[1]
    if (type === 'tool.execution_complete') {
      this.count(type)
      const flag = /"success"\s*:\s*(true|false)/.exec(head)?.[1]
      this.completeTool(callId, t, ref, {
        success: flag === undefined ? undefined : flag === 'true',
        oversize: ev.length,
        preview: `[result not read · ${formatBytes(ev.length)} record]`
      })
    } else if (type === 'tool.execution_start') {
      this.count(type)
      const toolName = /"toolName"\s*:\s*"([^"\\]{1,80})"/.exec(head)?.[1]
      const w = this.onToolStart({ toolName, toolCallId: callId }, t, ref)
      w?.flags.push({
        id: 'oversize-result',
        label: `Record is ${formatBytes(ev.length)}, over the ${formatBytes(this.maxLineBytes)} read limit; arguments were not read`,
        provenance: 'derived'
      })
    } else {
      this.countType(type)
    }
  }

  private timeOf(line: number, raw: unknown): number {
    const t = parseTime(raw)
    if (t === undefined) {
      this.diag('bad-timestamp', line)
      return this.lastT ?? 0
    }
    if (this.lastT !== undefined && t < this.lastT) {
      this.diag('out-of-order', line)
      return this.lastT
    }
    return t
  }

  private observeGap(t: number): void {
    if (this.lastT !== undefined && this.firstT !== undefined) {
      this.gaps.observe(this.lastT, t, this.work.length, this.coverage.size > 0, this.sawTurnEvents && this.depth === 0)
    }
    if (this.firstT === undefined && t > 0) this.firstT = t
    this.lastT = t
  }

  // ---- dispatch ------------------------------------------------------------------------------------------------

  private countType(type: string): void {
    if (HANDLED.has(type) || isSilent(type) || /\.(error|failed)$/.test(type) || REASONING_TYPE.test(type)) this.count(type)
    else {
      const key = clip(type, 80)
      if (this.unknown.size < 200 || this.unknown.has(key)) this.unknown.set(key, (this.unknown.get(key) ?? 0) + 1)
      this.diag('unknown-event-type')
    }
  }

  private count(type: string): void {
    const key = clip(type, 80)
    if (this.recognized.size < 200 || this.recognized.has(key)) this.recognized.set(key, (this.recognized.get(key) ?? 0) + 1)
  }

  private dispatch(type: string, data: Rec, t: number, ref: RawRef): void {
    if (REASONING_TYPE.test(type)) {
      // Reasoning records are counted and otherwise ignored. Their payload is never looked at.
      this.withheld++
      this.count(type)
      return
    }
    if (hasReasoningFields(data)) this.withheld++
    switch (type) {
      case 'session.start':
        this.count(type)
        return this.onSessionStart(data, t, ref)
      case 'session.resume':
        this.count(type)
        this.addStep({ kind: 'other', op: 'resume', title: 'Session resumed', t0: t, status: 'info' }, ref)
        return
      case 'session.info':
      case 'session.warning':
        this.count(type)
        return this.onNotice(type.endsWith('warning'), data, t, ref)
      case 'session.error':
        this.count(type)
        return this.onErrorRecord(type, data, t, ref)
      case 'session.mode_changed': {
        this.count(type)
        const from = str(data.previousMode)
        const to = str(data.newMode)
        this.addStep(
          { kind: 'other', op: 'mode', title: to ? `Mode: ${from ? `${clip(from, 30)} → ` : ''}${clip(to, 30)}` : 'Mode changed', t0: t, status: 'info' },
          ref
        )
        return
      }
      case 'session.task_complete':
        this.count(type)
        return this.onTaskComplete(data, t, ref)
      case 'session.shutdown':
        this.count(type)
        return this.onShutdown(data, t, ref)
      case 'user.message':
        this.count(type)
        return this.onUserMessage(data, t, ref)
      case 'assistant.message':
        this.count(type)
        return this.onAssistantMessage(data, t, ref)
      case 'assistant.turn_start':
        this.count(type)
        this.sawTurnEvents = true
        this.depth += 1
        return
      case 'assistant.turn_end':
        this.count(type)
        this.depth = Math.max(0, this.depth - 1)
        return
      case 'tool.execution_start':
        this.count(type)
        this.onToolStart(data, t, ref)
        return
      case 'tool.execution_complete':
        this.count(type)
        return this.onToolComplete(data, t, ref)
      case 'skill.invoked':
        this.count(type)
        return this.onSkillInvoked(data, t, ref)
      case 'human_response.recorded':
        this.count(type)
        return this.onHumanResponse(data, t, ref)
      case 'external_tool.requested':
      case 'external_tool.completed':
        this.count(type)
        return this.onExternalTool(type.endsWith('requested'), data, ref)
      case 'abort':
        this.count(type)
        return this.onAbort(data, t, ref)
      case 'subagent.started':
      case 'subagent.completed':
      case 'subagent.failed':
        this.count(type)
        return this.onSubagent(type, data, t, ref)
      default:
        if (isSilent(type)) {
          this.count(type)
          return
        }
        if (/\.(error|failed)$/.test(type)) {
          this.count(type)
          return this.onErrorRecord(type, data, t, ref)
        }
        this.countType(type)
    }
  }

  // ---- step construction ---------------------------------------------------------------------------------------

  private addStep(
    init: Partial<TraceStep> & Pick<TraceStep, 'kind' | 'op' | 'title' | 't0' | 'status'>,
    ref: RawRef,
    side: Partial<Side> = {}
  ): Work | undefined {
    if (this.work.length >= this.maxSteps) {
      this.diag('step-limit', ref.line)
      return undefined
    }
    const seq = this.work.length
    const step: Work = {
      id: `s${seq}`,
      index: seq,
      paths: [],
      t1: init.t0,
      turn: this.turns,
      refs: { start: ref },
      flags: [],
      search: '',
      ...init,
      x: { seq, housekeeping: false, ...side }
    }
    this.work.push(step)
    return step
  }

  private findRecent(pred: (w: Work) => boolean, window = 24): Work | undefined {
    for (let i = this.work.length - 1, seen = 0; i >= 0 && seen < window; i--, seen++) {
      if (pred(this.work[i])) return this.work[i]
    }
    return undefined
  }

  private onSessionStart(data: Rec, t: number, ref: RawRef): void {
    if (this.sawStart) return
    this.sawStart = true
    const context = obj(data.context)
    const cwd = str(context?.cwd)
    if (cwd) {
      this.cwd = cwd
      this.meta.workspaceName = basename(cwd)
    }
    this.meta.sessionId = str(data.sessionId)?.slice(0, 80)
    this.meta.producer = str(data.producer)?.slice(0, 60)
    this.meta.version = (str(data.copilotVersion) ?? str(data.version))?.slice(0, 40)
    this.meta.model = str(data.selectedModel)?.slice(0, 80)
    this.meta.startedAt = parseTime(data.startTime) ?? t
    const bits = [this.meta.producer, this.meta.version, this.meta.model ? `model ${this.meta.model}` : undefined].filter(Boolean)
    this.addStep(
      { kind: 'other', op: 'start', title: 'Session started', detail: bits.length ? bits.join(' · ') : undefined, t0: t, status: 'info' },
      ref
    )
  }

  private onShutdown(data: Rec, t: number, ref: RawRef): void {
    // Only the numeric code-change totals are read. They are the CLI's own tally, not something derived here.
    const changes = obj(obj(data.accountingSnapshot)?.codeChanges)
    const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined)
    const added = num(changes?.linesAdded)
    const removed = num(changes?.linesRemoved)
    const count = num(changes?.filesModifiedCount)
    const detail =
      added !== undefined && removed !== undefined
        ? `The CLI recorded code changes of +${added} −${removed}${count !== undefined ? ` across ${plural(count, 'file')}` : ''} for this session.`
        : undefined
    this.addStep({ kind: 'other', op: 'shutdown', title: 'Session ended', detail, t0: t, status: 'info' }, ref)
    this.depth = 0
  }

  private onNotice(warning: boolean, data: Rec, t: number, ref: RawRef): void {
    const message = str(data.message)
    this.addStep(
      {
        kind: 'other',
        op: warning ? 'warning' : 'info',
        title: message ? plainTitle(redactText(message), 140) : warning ? 'Warning' : 'Notice',
        detail: message ? clip(redactText(message), 1200) : undefined,
        t0: t,
        status: 'info'
      },
      ref
    )
  }

  private onErrorRecord(type: string, data: Rec, t: number, ref: RawRef): void {
    const message = str(data.message) ?? str(data.error) ?? str(obj(data.error)?.message)
    const code = str(data.errorType) ?? str(data.code)
    this.addStep(
      {
        kind: 'error',
        op: clip(type, 60),
        title: message ? plainTitle(redactText(message), 140) : clip(type, 60),
        detail: [code ? `Type: ${clip(code, 60)}` : undefined, message ? clip(redactText(message), 1500) : undefined].filter(Boolean).join('\n') || undefined,
        errorText: message ? clip(redactText(message), 600) : undefined,
        t0: t,
        status: 'failed'
      },
      ref
    )
  }

  private onTaskComplete(data: Rec, t: number, ref: RawRef): void {
    const summary = str(data.summary)
    const success = typeof data.success === 'boolean' ? data.success : undefined
    const match = this.findRecent((w) => w.op === 'complete' && !w.x.completeMerged, 12)
    if (match) {
      match.x.completeMerged = true
      ;(match.refs.extra ??= []).push(ref)
      if (summary && !match.detail) match.detail = clip(redactText(summary), 1500)
      if (success === false && match.status !== 'failed') match.status = 'failed'
      return
    }
    this.addStep(
      {
        kind: 'other',
        op: 'complete',
        title: success === false ? 'Task ended without success' : 'Task complete',
        detail: summary ? clip(redactText(summary), 1500) : undefined,
        t0: t,
        status: success === false ? 'failed' : 'info'
      },
      ref
    )
  }

  private onUserMessage(data: Rec, t: number, ref: RawRef): void {
    const content = typeof data.content === 'string' ? data.content : ''
    // Empty content is injected context (memories, instructions), not something the person typed.
    if (content.trim().length === 0) return
    const delivery = str(data.delivery)
    const midTurn = delivery === 'steering' || delivery === 'queued'
    if (!midTurn) this.depth = 0
    this.turns += 1
    const afterAbort = this.abortPending
    this.abortPending = false
    const source = str(data.source)
    const step = this.addStep(
      {
        kind: 'prompt',
        op: 'message',
        title: plainTitle(redactText(content), 140) || 'Message',
        detail: [source && source !== 'user' ? `Source: ${clip(source, 40)}` : undefined, clip(redactText(content), 6000)].filter(Boolean).join('\n\n'),
        source: source && source !== 'user' ? clip(source, 40) : undefined,
        t0: t,
        status: 'info'
      },
      ref
    )
    if (!step) return
    if (midTurn) {
      step.flags.push({
        id: 'mid-turn',
        label: delivery === 'steering' ? 'Sent while the agent was working (steering)' : 'Queued while the agent was working',
        provenance: 'recorded'
      })
    }
    if (afterAbort) {
      step.flags.push({ id: 'course-correction', label: 'Sent right after an interruption', provenance: 'derived' })
    } else if (this.turns > 1 && looksLikeCorrection(content)) {
      step.flags.push({ id: 'course-correction', label: 'Wording suggests a correction', provenance: 'heuristic' })
    }
  }

  private onAssistantMessage(data: Rec, t: number, ref: RawRef): void {
    const content = typeof data.content === 'string' ? data.content.trim() : ''
    if (!content) return
    const phase = str(data.phase)
    const chunk = data.chunkIndex
    this.addStep(
      {
        kind: 'reply',
        op: 'message',
        title: plainTitle(redactText(content), 140) || 'Reply',
        detail: clip(redactText(content), 6000),
        phase: phase ? clip(phase, 40) : undefined,
        continued: typeof chunk === 'number' && chunk > 0 ? true : undefined,
        t0: t,
        status: 'info'
      },
      ref
    )
  }

  private onAbort(data: Rec, t: number, ref: RawRef): void {
    const reason = str(data.reason)
    this.addStep(
      {
        kind: 'input',
        op: 'interrupt',
        title: !reason || reason === 'user_initiated' ? 'Stopped by the user' : `Abort · ${clip(reason, 60)}`,
        detail: reason ? `Recorded reason: ${clip(reason, 80)}` : undefined,
        t0: t,
        status: 'info'
      },
      ref
    )
    for (const open of this.coverage) {
      open.flags.push({ id: 'interrupted', label: 'Still running when an abort was recorded', provenance: 'derived' })
    }
    this.coverage.clear()
    this.depth = 0
    this.abortPending = true
  }

  // ---- tool spans ----------------------------------------------------------------------------------------------

  private onToolStart(data: Rec, t: number, ref: RawRef): Work | undefined {
    const name = clip(typeof data.toolName === 'string' && data.toolName ? data.toolName : 'unknown', 80)
    const callId = str(data.toolCallId)
    const classified = classifyTool({ name, args: data.arguments, mcpServer: str(data.mcpServerName), toolTitle: str(data.toolTitle) })
    const paths = classified.paths.map((p) => displayPath(p, this.cwd))
    const mcp = str(data.mcpServerName)
    const detail = [classified.detail, mcp ? `MCP server: ${clip(mcp, 60)}` : undefined].filter(Boolean).join('\n') || undefined
    const step = this.addStep(
      {
        kind: classified.kind,
        op: classified.op,
        tool: name,
        title: classified.title,
        detail,
        paths,
        primaryPath: paths[0],
        ext: paths[0] ? extLabel(paths[0]) : undefined,
        t0: t,
        status: 'unfinished',
        lines: classified.lines,
        choices: classified.choices?.length ? classified.choices : undefined,
        skill: classified.skillName ? { name: classified.skillName } : undefined,
        agent: classified.agentType
      },
      ref,
      {
        callId,
        housekeeping: classified.housekeeping,
        command: classified.command,
        perFile: classified.perFile?.map((f) => ({ ...f, path: displayPath(f.path, this.cwd) }))
      }
    )
    if (!step) return undefined
    if (classified.housekeeping) step.flags.push({ id: 'housekeeping', label: 'Bookkeeping tool', provenance: 'derived' })
    if (classified.kind === 'command' && classified.command && looksLikeValidation(classified.command)) {
      step.flags.push({ id: 'validation', label: 'Looks like a test, build or lint command (matched by name)', provenance: 'heuristic' })
    }
    const parentCall = str(data.parentToolCallId)
    const parent = parentCall ? this.byCall.get(parentCall) : undefined
    if (parent) {
      step.x.parentSeq = parent.x.seq
      step.agent ??= parent.agent
    }
    if (callId) {
      const previous = this.byCall.get(callId)
      if (previous && previous.status === 'unfinished') this.diag('duplicate-tool-call', ref.line)
      this.byCall.set(callId, step)
    }
    this.coverage.add(step)
    return step
  }

  private onToolComplete(data: Rec, t: number, ref: RawRef): void {
    const error = obj(data.error)
    const exit = obj(data.shellExecution)?.exitCode
    this.completeTool(str(data.toolCallId), t, ref, {
      success: typeof data.success === 'boolean' ? data.success : undefined,
      errorText: str(error?.message) ?? (typeof data.error === 'string' ? data.error : undefined),
      exitCode: typeof exit === 'number' ? exit : undefined,
      preview: previewOf(data.result)
    })
  }

  private completeTool(callId: string | undefined, t: number, ref: RawRef, info: CompleteInfo): void {
    const step = callId ? this.byCall.get(callId) : undefined
    const status = statusOf(info)
    if (step && step.status !== 'unfinished') {
      this.diag('duplicate-tool-call', ref.line)
      ;(step.refs.extra ??= []).push(ref)
      return
    }
    if (!step) {
      this.diag('orphan-tool-complete', ref.line)
      const orphan = this.addStep(
        {
          kind: 'other',
          op: 'orphan-complete',
          title: 'Tool result with no recorded start',
          t0: t,
          status,
          errorText: info.errorText ? clip(redactText(info.errorText), 600) : undefined,
          resultPreview: info.preview,
          exitCode: info.exitCode
        },
        ref
      )
      orphan?.flags.push({ id: 'orphan-complete', label: 'No matching start record in the log', provenance: 'derived' })
      return
    }
    this.coverage.delete(step)
    step.t1 = Math.max(t, step.t0)
    step.status = status
    step.refs.end = ref
    if (info.exitCode !== undefined) step.exitCode = info.exitCode
    if (info.exitCode !== undefined && info.exitCode !== 0) {
      step.flags.push({ id: 'nonzero-exit', label: `Exited with code ${info.exitCode}`, provenance: 'recorded' })
    }
    const errorText = info.errorText ?? (info.exitCode !== undefined && info.exitCode !== 0 ? `Exited with code ${info.exitCode}` : undefined)
    if (errorText) step.errorText = clip(redactText(errorText), 600)
    if (info.preview) step.resultPreview = info.preview
    if (info.oversize !== undefined) {
      step.flags.push({
        id: 'oversize-result',
        label: `Result record is ${formatBytes(info.oversize)}, over the ${formatBytes(this.maxLineBytes)} read limit; it was not read`,
        provenance: 'derived'
      })
    }
  }

  private onSkillInvoked(data: Rec, t: number, ref: RawRef): void {
    const name = str(data.name)
    const source = str(data.source)
    const path = str(data.path)
    const shownPath = path ? displayPath(path, this.cwd) : undefined
    const wanted = name?.toLowerCase()
    const match = this.findRecent(
      (w) => w.tool?.toLowerCase() === 'skill' && !w.x.skillMerged && (!wanted || !w.skill?.name || w.skill.name.toLowerCase() === wanted)
    )
    if (match) {
      match.x.skillMerged = true
      match.skill = { name: match.skill?.name ?? (name ? clip(name, 80) : 'skill'), source: source ? clip(source, 40) : undefined, path: shownPath ? clip(shownPath, 300) : undefined }
      ;(match.refs.extra ??= []).push(ref)
      return
    }
    this.addStep(
      {
        kind: 'skill',
        op: 'skill.invoked',
        title: name ? `Skill: ${clip(name, 80)}` : 'Skill invoked',
        skill: { name: name ? clip(name, 80) : 'skill', source: source ? clip(source, 40) : undefined, path: shownPath ? clip(shownPath, 300) : undefined },
        t0: t,
        status: 'ok'
      },
      ref
    )
  }

  private onHumanResponse(data: Rec, t: number, ref: RawRef): void {
    const callId = str(data.toolCallId)
    const response = obj(data.response)
    const step = callId ? this.byCall.get(callId) : undefined
    const answer = answerText(response?.content, response?.requestedSchema)
    const kind = str(response?.responseKind)
    const question = str(response?.message)
    if (!step) {
      this.diag('orphan-response', ref.line)
      this.addStep(
        {
          kind: 'input',
          op: 'response',
          title: question ? plainTitle(redactText(question), 140) : 'Recorded response',
          detail: question ? clip(redactText(question), 2000) : undefined,
          answer,
          responseKind: kind ? clip(kind, 40) : undefined,
          t0: t,
          status: 'info'
        },
        ref
      )
      return
    }
    ;(step.refs.extra ??= []).push(ref)
    step.answer = answer ?? step.answer
    if (kind) step.responseKind = clip(kind, 40)
    if (question && !step.detail) {
      step.detail = clip(redactText(question), 2000)
      if (step.title === 'Question for the user') step.title = plainTitle(redactText(question), 140)
    }
  }

  private onExternalTool(requested: boolean, data: Rec, ref: RawRef): void {
    const requestId = str(data.requestId)
    if (requested) {
      const callId = str(data.toolCallId)
      if (requestId && callId && this.reqToCall.size < 20_000) this.reqToCall.set(requestId, callId)
      const step = callId ? this.byCall.get(callId) : undefined
      if (step) (step.refs.extra ??= []).push(ref)
      return
    }
    const callId = requestId ? this.reqToCall.get(requestId) : undefined
    const step = callId ? this.byCall.get(callId) : undefined
    if (step) (step.refs.extra ??= []).push(ref)
  }

  private onSubagent(type: string, data: Rec, t: number, ref: RawRef): void {
    const callId = str(data.toolCallId)
    const name = clip(str(data.agentDisplayName) ?? str(data.agentName) ?? str(data.name) ?? 'sub-agent', 60)
    const step = callId ? this.byCall.get(callId) : undefined
    const started = type.endsWith('started')
    const failed = type.endsWith('failed')
    if (step) {
      ;(step.refs.extra ??= []).push(ref)
      step.agent ??= name
      if (failed) step.errorText ??= clip(redactText(str(data.error) ?? str(obj(data.error)?.message) ?? 'Sub-agent reported a failure'), 600)
      // A step made from `subagent.started` has no tool result to finish it, so the end record does.
      if (step.op === 'subagent' && !started && step.status === 'unfinished') {
        this.coverage.delete(step)
        step.t1 = Math.max(t, step.t0)
        step.status = failed ? 'failed' : 'ok'
        step.refs.end = ref
      }
      return
    }
    if (!started) {
      this.count('subagent.orphan')
      return
    }
    const created = this.addStep({ kind: 'agent', op: 'subagent', title: `Agent: ${name}`, agent: name, t0: t, status: 'unfinished' }, ref, { callId })
    if (created && callId) {
      this.byCall.set(callId, created)
      this.coverage.add(created)
    }
  }

  // ---- diagnostics ---------------------------------------------------------------------------------------------

  private diag(code: DiagnosticCode, line?: number): void {
    const entry = this.diags.get(code)
    if (entry) entry.count++
    else this.diags.set(code, { count: 1, line })
  }

  private message(code: DiagnosticCode, count: number, line: number | undefined, extra: { thresholdMs: number }): string {
    const at = line ? ` (first at line ${line})` : ''
    const n = (one: string, many: string) => `${count} ${count === 1 ? one : many}`
    switch (code) {
      case 'json-parse-error':
        return `${n('line is', 'lines are')} not valid JSON and ${count === 1 ? 'was' : 'were'} skipped${at}.`
      case 'not-an-object':
        return `${n('line is', 'lines are')} valid JSON but not an object, so ${count === 1 ? 'it was' : 'they were'} skipped${at}.`
      case 'missing-type':
        return `${n('record has', 'records have')} no string "type" field and ${count === 1 ? 'was' : 'were'} skipped${at}.`
      case 'bad-timestamp':
        return `${n('record has', 'records have')} a missing or implausible timestamp; the previous record's time was reused${at}.`
      case 'out-of-order':
        return `${n('record has', 'records have')} a timestamp earlier than the record before it. Displayed times are clamped to stay in order; the raw evidence keeps the recorded value${at}.`
      case 'unknown-event-type': {
        const top = [...this.unknown.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, v]) => `${k} (${v})`)
        return `Unrecognised event types were counted but not drawn: ${top.join(', ')}${this.unknown.size > 6 ? ', …' : ''}.`
      }
      case 'orphan-tool-complete':
        return `${n('tool result has', 'tool results have')} no recorded start${at}.`
      case 'unfinished-tool':
        return `${n('tool call has', 'tool calls have')} no recorded result: still running when the log ended, interrupted, or the log is incomplete.`
      case 'oversize-record':
        return `${n('record exceeds', 'records exceed')} the ${formatBytes(this.maxLineBytes)} read limit (usually embedded images) and ${count === 1 ? 'was' : 'were'} not parsed; only type, call id and time were read${at}.`
      case 'truncated-final-record':
        return `The last line ends in the middle of a record${at}. The session may still be running, or the file was cut off.`
      case 'duplicate-tool-call':
        return `${n('tool call id appears', 'tool call ids appear')} more than once${at}. Later records were attached to the most recent matching call.`
      case 'orphan-response':
        return `${n('recorded response has', 'recorded responses have')} no matching question${at}.`
      case 'step-limit':
        return `Stopped drawing after ${this.maxSteps.toLocaleString('en-US')} steps. Later records were counted but not drawn.`
      case 'empty-file':
        return 'The file contains no events.'
      default:
        return `${count} × ${code}${extra.thresholdMs ? '' : ''}`
    }
  }

  // ---- assembly ------------------------------------------------------------------------------------------------

  private build(): ParsedSession {
    if (this.records === 0 && this.malformed === 0) this.diag('empty-file')
    if (this.work.length >= this.maxSteps) this.diag('step-limit')

    let unfinished = 0
    for (const w of this.work) {
      if (w.status === 'unfinished') unfinished++
      if (w.kind === 'input' && w.op === 'question' && w.answer === undefined && w.responseKind === undefined) {
        w.flags.push({ id: 'no-response-recorded', label: 'No response to this question is recorded in the log', provenance: 'derived' })
      }
    }
    if (unfinished > 0) for (let i = 0; i < unfinished; i++) this.diag('unfinished-tool')

    const { gaps, thresholdMs } = this.gaps.resolve()
    const merged = this.mergeQuiet(gaps, thresholdMs)
    flagRetries(
      merged,
      merged.map((w) => (w.x.seq >= 0 && !w.x.housekeeping ? retryKey(w, w.x.command) : undefined))
    )
    const files = this.collectFiles(merged)
    const steps: TraceStep[] = merged.map((w) => {
      w.search = haystack(w)
      const { x: _side, ...step } = w
      return step
    })

    if (this.meta.startedAt === undefined && this.firstT !== undefined) this.meta.startedAt = this.firstT
    if (this.lastT !== undefined && this.lastT > 0) this.meta.endedAt = this.lastT

    const diagnostics: ImportDiagnostic[] = [...this.diags.entries()]
      .map(([code, d]) => ({ code, severity: SEVERITY[code], message: this.message(code, d.count, d.line, { thresholdMs }), line: d.line, count: d.count }))
      .sort((a, b) => order(a.severity) - order(b.severity) || b.count - a.count)

    const report: ImportReport = {
      bytes: this.splitter.bytesSeen,
      lines: this.splitter.linesSeen,
      blankLines: this.blank,
      records: this.records,
      malformedLines: this.malformed,
      oversizeRecords: this.oversize,
      withheldReasoning: this.withheld,
      recognizedTypes: Object.fromEntries(this.recognized),
      unknownTypes: Object.fromEntries(this.unknown),
      diagnostics,
      elapsedMs: Math.max(0, now() - this.started)
    }

    return {
      meta: this.meta,
      steps,
      files,
      report,
      source: { kind: 'file', label: 'events.jsonl', size: this.splitter.bytesSeen, ...this.sourceHint },
      turns: this.turns
    }
  }

  private mergeQuiet(gaps: GapCandidate[], thresholdMs: number): Work[] {
    const out: Work[] = []
    const newIndex = new Array<number>(this.work.length)
    let g = 0
    for (let i = 0; i <= this.work.length; i++) {
      while (g < gaps.length && gaps[g].at <= i) out.push(this.quietStep(gaps[g++], thresholdMs, i > 0 ? this.work[i - 1].turn : 0))
      if (i < this.work.length) {
        newIndex[i] = out.length
        out.push(this.work[i])
      }
    }
    out.forEach((w, i) => {
      w.index = i
      w.id = `s${i}`
      if (w.x.parentSeq !== undefined) w.parent = newIndex[w.x.parentSeq]
    })
    return out
  }

  private quietStep(g: GapCandidate, thresholdMs: number, turn: number | undefined): Work {
    const span = formatDuration(g.t1 - g.t0)
    const flag: StepFlag = g.idle
      ? { id: 'idle-between-turns', label: 'No assistant turn was in progress', provenance: 'derived' }
      : { id: 'quiet-gap', label: 'Long interval with no records', provenance: 'heuristic' }
    return {
      id: '',
      index: 0,
      kind: 'quiet',
      op: g.idle ? 'idle' : 'gap',
      title: g.idle ? `Idle for ${span}` : `Quiet for ${span}`,
      detail: g.idle
        ? `No assistant turn was in progress for ${span} before the next record, so the session was waiting. The log records nothing for this interval.`
        : `No records were written for ${span} and no tool call was running. The log does not say why, and this is not evidence of hidden thought. Shown because the gap is at least ${formatDuration(thresholdMs)} (heuristic: the larger of 45 s and 8× the median gap between records).`,
      paths: [],
      t0: g.t0,
      t1: g.t1,
      status: 'info',
      turn,
      refs: {},
      flags: [flag],
      search: '',
      x: { seq: -1, housekeeping: false }
    }
  }

  private collectFiles(steps: Work[]): FileTouch[] {
    const files = new Map<string, FileTouch>()
    for (const w of steps) {
      if (w.x.housekeeping || (w.kind !== 'read' && w.kind !== 'edit')) continue
      if (w.op === 'ls' || w.op === 'list_dir' || w.op === 'list_directory') continue
      const per = new Map((w.x.perFile ?? []).map((f) => [f.path, f]))
      for (const path of w.paths) {
        let file = files.get(path)
        if (!file) {
          file = { path, dir: dirname(path), base: basename(path), ext: extLabel(path), reads: 0, edits: 0, failures: 0, firstStep: w.index, lastStep: w.index, add: 0, del: 0 }
          files.set(path, file)
        }
        file.lastStep = w.index
        if (w.status === 'failed') {
          file.failures++
          continue
        }
        if (w.kind === 'read') {
          file.reads++
          continue
        }
        file.edits++
        const counts = per.get(path) ?? (w.paths.length === 1 ? w.lines : undefined)
        if (counts) {
          file.add += counts.add
          file.del += counts.del
        }
      }
    }
    return [...files.values()].sort((a, b) => a.path.localeCompare(b.path))
  }
}

function order(s: ImportDiagnostic['severity']): number {
  return s === 'error' ? 0 : s === 'warn' ? 1 : 2
}

function statusOf(info: CompleteInfo): StepStatus {
  if (info.success === false || info.errorText || (info.exitCode !== undefined && info.exitCode !== 0)) return 'failed'
  if (info.success === true || info.exitCode === 0) return 'ok'
  return 'info'
}

function previewOf(result: unknown): string | undefined {
  const rec = obj(result)
  const text = typeof result === 'string' ? result : (str(rec?.content) ?? str(rec?.detailedContent) ?? str(rec?.output) ?? str(rec?.text))
  if (!text) return undefined
  if (looksBinary(text)) return `[binary-looking output omitted · ${formatBytes(text.length)}]`
  const shown = redactText(text.slice(0, 2400)).slice(0, 700)
  return text.length > shown.length ? `${shown}… [truncated]` : shown
}

function scalar(v: unknown): string {
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  if (v === null || v === undefined) return ''
  try {
    return clip(JSON.stringify(v), 200)
  } catch {
    return ''
  }
}

/** The recorded answer, with option titles substituted for their values when the question's own schema provides them. */
export function answerText(content: unknown, schema: unknown): string | undefined {
  if (content === undefined || content === null) return undefined
  if (typeof content !== 'object') return clip(redactText(scalar(content)), 600)
  const rec = obj(content)
  if (!rec) return clip(redactText(scalar(content)), 600)
  const props = obj(obj(schema)?.properties) ?? {}
  const rows: string[] = []
  for (const [key, value] of Object.entries(rec).slice(0, 8)) {
    const spec = obj(props[key]) ?? {}
    const alts = Array.isArray(spec.oneOf) ? spec.oneOf : Array.isArray(spec.anyOf) ? spec.anyOf : []
    const title = (v: unknown): string => {
      const hit = alts.map(obj).find((a) => a && a.const === v)
      return str(hit?.title) ?? scalar(v)
    }
    const shown = Array.isArray(value) ? value.slice(0, 10).map(title).join(', ') : title(value)
    rows.push(`${str(spec.title) ?? key}: ${shown}`)
  }
  return rows.length ? clip(redactText(rows.join('\n')), 1200) : undefined
}

function haystack(w: TraceStep): string {
  return [w.title, w.kind, w.op, w.tool, w.paths.join(' '), w.detail?.slice(0, 240), w.errorText?.slice(0, 200), w.skill?.name, w.answer, w.choices?.join(' '), w.agent, w.status === 'failed' ? 'failed error' : undefined]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
    .slice(0, 800)
}

const CHUNK = 1 << 20

/** Imports a complete in-memory log. Used by the demo, tests and the parser worker for small inputs. */
export function importBytes(bytes: Uint8Array, options: ImportOptions = {}): ParsedSession {
  const importer = new SessionImporter({ ...options, source: { size: bytes.length, ...options.source } })
  for (let i = 0; i < bytes.length; i += CHUNK) importer.push(bytes.subarray(i, Math.min(bytes.length, i + CHUNK)))
  return importer.finish()
}

export function importText(text: string, options: ImportOptions = {}): ParsedSession {
  return importBytes(new TextEncoder().encode(text), options)
}
