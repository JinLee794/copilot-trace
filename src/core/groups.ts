// Groupings for the timeline: contiguous runs of visible steps that belong together (the work after one prompt, one
// resumed session, one agent, one calendar day). Pure functions over the imported steps. The timeline decides how to
// draw them, and a group is only a way to read the same recorded steps, never a new claim about them.
import { formatDuration } from './format'
import { isQuestion } from './playback'
import type { TraceStep } from './types'

export type GroupMode = 'off' | 'prompts' | 'sessions' | 'agents' | 'days'

export const GROUP_MODES: ReadonlyArray<{ id: GroupMode; label: string; short: string }> = [
  { id: 'off', label: 'Ungrouped', short: '' },
  { id: 'prompts', label: 'By prompt', short: 'Prompt' },
  { id: 'sessions', label: 'By session', short: 'Session' },
  { id: 'agents', label: 'By agent', short: 'Agent' },
  { id: 'days', label: 'By day', short: 'Day' }
]

export function nextGroupMode(mode: GroupMode): GroupMode {
  const at = GROUP_MODES.findIndex((m) => m.id === mode)
  return GROUP_MODES[(at + 1) % GROUP_MODES.length].id
}

/** A silence this long between two recorded steps starts a new "session" even without a resume marker. */
export const SESSION_IDLE_MS = 60 * 60_000

export interface StepGroup {
  /** First and last position in the visible order, inclusive. Groups tile the whole order. */
  from: number
  to: number
  label: string
  /** A second line for tooltips: why the group starts here. */
  sub: string
  /** Time of the first step and the latest end among the steps. Milliseconds since epoch. */
  t0: number
  t1: number
  count: number
  failed: number
  questions: number
}

interface Open {
  from: number
  /** The session this group starts in, when grouping by session. */
  session: number
  why: string
}

const LABEL_MAX = 80

function clip(text: string, max = LABEL_MAX): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/** The step that spawned the sub-agent run this step belongs to, or -1 for the main agent. */
function agentRoots(steps: readonly TraceStep[]): Int32Array {
  const root = new Int32Array(steps.length).fill(-2)
  const find = (i: number): number => {
    let at = i
    for (let hops = 0; hops < 64; hops++) {
      if (root[at] !== -2) return root[at]
      const step = steps[at]
      if (step.agent === undefined) return -1
      const parent = step.parent
      if (parent === undefined || parent < 0 || parent >= steps.length || steps[parent].agent === undefined) return at
      at = parent
    }
    return at
  }
  for (let i = 0; i < steps.length; i++) root[i] = find(i)
  return root
}

/**
 * The session each step belongs to, counted over the whole log so a filter that hides steps never invents or loses a
 * boundary. A session starts at a resume marker or after an idle gap between two recorded (non-quiet) steps.
 */
function sessionIds(steps: readonly TraceStep[]): { id: Int32Array; why: string[] } {
  const id = new Int32Array(steps.length)
  const why = ['']
  let current = 0
  let prevEnd = Number.NEGATIVE_INFINITY
  let seen = false
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]
    if (step.kind !== 'quiet') {
      const gap = step.t0 - prevEnd
      if (seen && step.op === 'resume') {
        current++
        why.push('Resumed')
      } else if (seen && gap > SESSION_IDLE_MS) {
        current++
        why.push(`After ${formatDuration(gap)} with no records`)
      }
      seen = true
      prevEnd = Math.max(prevEnd, step.t1)
    }
    id[i] = current
  }
  return { id, why }
}

function dayKey(t: number): number {
  const d = new Date(t)
  return d.getFullYear() * 10_000 + (d.getMonth() + 1) * 100 + d.getDate()
}

function dayLabel(t: number): { label: string; sub: string } {
  const d = new Date(t)
  return {
    label: d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }),
    sub: d.toLocaleDateString(undefined, { dateStyle: 'long' })
  }
}

/**
 * Splits the visible steps into groups. A "quiet" step (a recorded gap) never starts a group, so a long silence stays
 * with the work before it. With nothing to group by (`off`) or nothing visible there are no groups.
 */
export function buildGroups(steps: readonly TraceStep[], order: readonly number[], mode: GroupMode): StepGroup[] {
  const n = order.length
  if (mode === 'off' || n === 0) return []

  const promptOfTurn = new Map<number, TraceStep>()
  if (mode === 'prompts') {
    for (const s of steps) if (s.kind === 'prompt' && s.turn !== undefined && !promptOfTurn.has(s.turn)) promptOfTurn.set(s.turn, s)
  }
  const roots = mode === 'agents' ? agentRoots(steps) : null
  const sessions = mode === 'sessions' ? sessionIds(steps) : null

  const starts: Open[] = []
  let key: number | undefined
  for (let pos = 0; pos < n; pos++) {
    const step = steps[order[pos]]
    if (step.kind === 'quiet' && pos > 0) continue
    let why = ''
    let begins = pos === 0
    switch (mode) {
      case 'prompts': {
        const turn = step.turn ?? 0
        if (turn !== key) begins = true
        key = turn
        break
      }
      case 'sessions': {
        const id = sessions!.id[order[pos]]
        if (id !== key) {
          begins = true
          why = sessions!.why[id]
        }
        key = id
        break
      }
      case 'agents': {
        const root = roots![order[pos]]
        if (root !== key) begins = true
        key = root
        break
      }
      case 'days': {
        const day = dayKey(step.t0)
        if (day !== key) begins = true
        key = day
        break
      }
    }
    if (begins) starts.push({ from: pos, session: sessions ? sessions.id[order[pos]] : 0, why })
  }

  const groups: StepGroup[] = []
  for (let g = 0; g < starts.length; g++) {
    const from = starts[g].from
    const to = g + 1 < starts.length ? starts[g + 1].from - 1 : n - 1
    const first = steps[order[from]]
    let t1 = first.t1
    let failed = 0
    let questions = 0
    for (let pos = from; pos <= to; pos++) {
      const step = steps[order[pos]]
      if (step.t1 > t1) t1 = step.t1
      if (step.status === 'failed') failed++
      if (isQuestion(step)) questions++
    }
    const { label, sub } = describe(mode, starts[g], first, promptOfTurn, roots ? roots[order[from]] : -1, steps)
    groups.push({ from, to, label, sub, t0: first.t0, t1, count: to - from + 1, failed, questions })
  }
  return groups
}

function describe(
  mode: GroupMode,
  open: Open,
  first: TraceStep,
  prompts: ReadonlyMap<number, TraceStep>,
  root: number,
  steps: readonly TraceStep[]
): { label: string; sub: string } {
  switch (mode) {
    case 'prompts': {
      const turn = first.turn ?? 0
      if (turn === 0) return { label: 'Before the first prompt', sub: 'Session start' }
      const prompt = prompts.get(turn)
      const from = prompt?.source ? ` · from ${prompt.source}` : ''
      return { label: clip(prompt?.title ?? `Turn ${turn}`), sub: `Turn ${turn}${from}` }
    }
    case 'sessions':
      return { label: `Session ${open.session + 1}`, sub: open.why || (open.session === 0 ? 'Start of the log' : 'Started here') }
    case 'agents': {
      if (root < 0) return { label: 'Copilot', sub: 'Main agent' }
      const spawn = steps[root]
      return { label: clip(spawn.agent ?? 'Sub-agent', 60), sub: 'Sub-agent' }
    }
    case 'days':
      return dayLabel(first.t0)
    default:
      return { label: '', sub: '' }
  }
}

/** Index of the group that contains `pos`, clamped to the ends. Binary search over `from`. */
export function groupIndexAt(groups: readonly StepGroup[], pos: number): number {
  let lo = 0
  let hi = groups.length - 1
  if (hi < 0) return -1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (groups[mid].from <= pos) lo = mid
    else hi = mid - 1
  }
  return lo
}
