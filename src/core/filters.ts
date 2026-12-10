// Which steps are shown. Pure functions over the imported steps; the UI only decides how to draw the result.
import type { StepKind, TraceStep } from './types'

export type ChipId = 'read' | 'edit' | 'command' | 'search' | 'skill' | 'input' | 'prompt' | 'reply' | 'error' | 'other'

export const CHIPS: ReadonlyArray<{ id: ChipId; label: string; kinds: readonly StepKind[] }> = [
  { id: 'read', label: 'Reads', kinds: ['read'] },
  { id: 'edit', label: 'Edits', kinds: ['edit'] },
  { id: 'command', label: 'Commands', kinds: ['command'] },
  { id: 'search', label: 'Search', kinds: ['search'] },
  { id: 'skill', label: 'Skills', kinds: ['skill'] },
  { id: 'input', label: 'Input', kinds: ['input'] },
  { id: 'prompt', label: 'Prompts', kinds: ['prompt'] },
  { id: 'reply', label: 'Replies', kinds: ['reply'] },
  { id: 'error', label: 'Errors', kinds: ['error'] },
  { id: 'other', label: 'Other', kinds: ['other', 'agent'] }
]

const CHIP_OF_KIND: Partial<Record<StepKind, ChipId>> = {}
for (const chip of CHIPS) for (const kind of chip.kinds) CHIP_OF_KIND[kind] = chip.id

export interface FilterState {
  chips: Record<ChipId, boolean>
  /** Keep only steps whose recorded status is `failed`, whatever their kind. */
  failedOnly: boolean
  /** Gaps in the log with no recorded activity. These are drawn as gaps, never as thinking. */
  showQuiet: boolean
  showHousekeeping: boolean
  /** Extensions to keep among steps that carry one. Steps without an extension are not affected. Empty means all. */
  exts: string[]
  query: string
}

export function defaultFilters(): FilterState {
  return {
    chips: { read: true, edit: true, command: true, search: true, skill: true, input: true, prompt: true, reply: false, error: true, other: true },
    failedOnly: false,
    showQuiet: true,
    showHousekeeping: false,
    exts: [],
    query: ''
  }
}

export function isHousekeeping(step: TraceStep): boolean {
  return step.flags.some((f) => f.id === 'housekeeping')
}

export function queryTokens(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8)
}

export function matchesStep(step: TraceStep, f: FilterState, tokens: string[], exts: ReadonlySet<string>): boolean {
  if (step.kind === 'quiet') {
    if (!f.showQuiet) return false
  } else {
    const chip = CHIP_OF_KIND[step.kind]
    if (chip && !f.chips[chip]) return false
  }
  if (f.failedOnly && step.status !== 'failed') return false
  if (!f.showHousekeeping && isHousekeeping(step)) return false
  if (exts.size > 0 && step.ext && !exts.has(step.ext)) return false
  for (const token of tokens) if (!step.search.includes(token)) return false
  return true
}

/** Indices of the steps to show, in log order. */
export function visibleIndices(steps: readonly TraceStep[], f: FilterState): number[] {
  const tokens = queryTokens(f.query)
  const exts = new Set(f.exts)
  const out: number[] = []
  for (let i = 0; i < steps.length; i++) if (matchesStep(steps[i], f, tokens, exts)) out.push(i)
  return out
}

export interface Facets {
  chips: Record<ChipId, number>
  exts: Array<{ ext: string; count: number }>
  failed: number
  quiet: number
  housekeeping: number
}

/** Counts over the whole session, so the controls can say how much each one would add. */
export function facets(steps: readonly TraceStep[]): Facets {
  const chips = Object.fromEntries(CHIPS.map((c) => [c.id, 0])) as Record<ChipId, number>
  const exts = new Map<string, number>()
  let failed = 0
  let quiet = 0
  let housekeeping = 0
  for (const s of steps) {
    if (s.kind === 'quiet') quiet++
    else {
      const chip = CHIP_OF_KIND[s.kind]
      if (chip) chips[chip]++
    }
    if (s.status === 'failed') failed++
    if (isHousekeeping(s)) housekeeping++
    if (s.ext) exts.set(s.ext, (exts.get(s.ext) ?? 0) + 1)
  }
  return {
    chips,
    exts: [...exts.entries()].map(([ext, count]) => ({ ext, count })).sort((a, b) => b.count - a.count || a.ext.localeCompare(b.ext)),
    failed,
    quiet,
    housekeeping
  }
}

/** Position of the nearest visible step at or after `index`, or the last one when none follows. */
export function positionAtOrAfter(order: readonly number[], index: number): number {
  let lo = 0
  let hi = order.length - 1
  if (hi < 0) return 0
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (order[mid] < index) lo = mid + 1
    else hi = mid
  }
  return lo
}
