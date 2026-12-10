// Guesses made from names, wording and timing. Each one is attached to a step with provenance `heuristic`
// (or `derived` where it is a plain structural consequence of recorded order) and is explained in the UI.
import type { TraceStep } from './types'

/** Command names that usually mean "run the tests / build / lint / type check". Matched by name only. */
export const VALIDATION =
  /\b(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|lint|build|typecheck|type-check|check|e2e|ci)\b|npx\s+(?:tsc|eslint|vitest|jest|playwright|prettier)\b|vitest|jest|pytest|py\.test|tox|nox|mocha|go\s+(?:test|vet|build)|cargo\s+(?:test|check|clippy|build)|dotnet\s+(?:test|build)|mvn\s+(?:test|verify|package)|gradlew?\s+(?:test|build|check)|make\s+(?:test|check|build|lint|typecheck)|tsc|eslint|ruff|mypy|pyright|flake8|rubocop|phpunit|rspec|swift\s+(?:test|build)|xcodebuild|msbuild|ctest|playwright\s+test|cypress\s+run)(?![\w-])/i

export function looksLikeValidation(command: string): boolean {
  return VALIDATION.test(command.slice(0, 600))
}

/** Opening words that often signal the user redirecting the agent. Only the first 40 characters are inspected. */
const CORRECTION =
  /^\s*(?:no\b|nope\b|actually\b|instead\b|wait\b|stop\b|don'?t\b|do not\b|that'?s (?:not|wrong)\b|wrong\b|undo\b|revert\b|rather\b|hold on\b|not what i)/i

export function looksLikeCorrection(text: string): boolean {
  return CORRECTION.test(text.slice(0, 40))
}

export const MIN_QUIET_MS = 45_000
export const QUIET_PREFILTER_MS = 20_000
export const QUIET_MEDIAN_FACTOR = 8
export const MAX_QUIET_STEPS = 500
const BUCKETS_PER_OCTAVE = 4
const MAX_PENDING_CANDIDATES = 4000

export interface GapCandidate {
  /** Number of steps that existed when the gap ended: the quiet step is inserted before step `at`. */
  at: number
  t0: number
  t1: number
  /** No assistant turn was in progress, so nothing was expected to be happening. */
  idle: boolean
}

/**
 * Finds stretches with no log records at all. The threshold adapts to the session: a gap counts as quiet when it is
 * at least 45 s and at least 8x the median gap between records. The median comes from a log-bucket histogram so the
 * tracker needs constant memory however large the log is.
 */
export class GapTracker {
  private readonly hist = new Uint32Array(220)
  private count = 0
  private candidates: GapCandidate[] = []

  /** `covered` means a tool call was running, so the interval is attributed to that call rather than called quiet. */
  observe(t0: number, t1: number, at: number, covered: boolean, idle: boolean): void {
    const gap = t1 - t0
    if (!(gap >= 0)) return
    const bucket = Math.min(this.hist.length - 1, Math.floor(Math.log2(Math.max(1, gap)) * BUCKETS_PER_OCTAVE))
    this.hist[bucket]++
    this.count++
    if (gap >= QUIET_PREFILTER_MS && !covered) {
      this.candidates.push({ at, t0, t1, idle })
      if (this.candidates.length > MAX_PENDING_CANDIDATES) this.prune(MAX_PENDING_CANDIDATES / 2)
    }
  }

  medianGapMs(): number {
    if (this.count === 0) return 0
    let seen = 0
    for (let i = 0; i < this.hist.length; i++) {
      seen += this.hist[i]
      if (seen * 2 >= this.count) return Math.pow(2, (i + 0.5) / BUCKETS_PER_OCTAVE)
    }
    return 0
  }

  thresholdMs(): number {
    return Math.max(MIN_QUIET_MS, QUIET_MEDIAN_FACTOR * this.medianGapMs())
  }

  resolve(): { gaps: GapCandidate[]; thresholdMs: number; medianMs: number } {
    const thresholdMs = this.thresholdMs()
    let gaps = this.candidates.filter((c) => c.t1 - c.t0 >= thresholdMs)
    if (gaps.length > MAX_QUIET_STEPS) {
      gaps = gaps.sort((a, b) => b.t1 - b.t0 - (a.t1 - a.t0)).slice(0, MAX_QUIET_STEPS)
    }
    gaps.sort((a, b) => a.at - b.at || a.t0 - b.t0)
    return { gaps, thresholdMs, medianMs: this.medianGapMs() }
  }

  private prune(keep: number): void {
    this.candidates = this.candidates.sort((a, b) => b.t1 - b.t0 - (a.t1 - a.t0)).slice(0, keep)
  }
}

/** Key used to decide whether two calls are "the same call again". Undefined means never treat as a retry. */
export function retryKey(step: TraceStep, command?: string): string | undefined {
  if (!step.tool) return undefined
  switch (step.kind) {
    case 'read':
    case 'edit':
      return step.primaryPath ? `${step.tool}|${step.op}|${step.primaryPath}` : undefined
    case 'command': {
      const text = (command ?? step.title).replace(/\s+/g, ' ').trim().slice(0, 240)
      return text ? `${step.tool}|${text}` : undefined
    }
    case 'search':
    case 'skill':
    case 'other':
    case 'agent':
      return `${step.tool}|${step.title}`
    default:
      return undefined
  }
}

/**
 * Pairs a failed call with a later call that has the same tool and target within a short window. This is a
 * guess: the log never says a call was a retry. Each later call can be the retry of at most one failure.
 */
export function flagRetries(steps: TraceStep[], keys: Array<string | undefined>, window = 8): void {
  const claimed = new Set<number>()
  for (let i = 0; i < steps.length; i++) {
    const failed = steps[i]
    const key = keys[i]
    if (failed.status !== 'failed' || !key) continue
    let looked = 0
    for (let j = i + 1; j < steps.length && looked < window; j++) {
      const next = steps[j]
      if (next.kind === 'quiet' || next.flags.some((f) => f.id === 'housekeeping')) continue
      looked++
      if (claimed.has(j) || keys[j] !== key) continue
      claimed.add(j)
      failed.flags.push({ id: 'retried-as', label: 'A similar call follows', provenance: 'heuristic', link: j })
      next.flags.push({ id: 'retry', label: 'Looks like a retry of an earlier failed call', provenance: 'heuristic', link: i })
      break
    }
  }
}
