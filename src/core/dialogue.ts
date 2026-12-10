// Story dialogue: the recorded messages worth putting in a speech box while the session replays.
//
// Every line is a verbatim excerpt of a recorded public message: what was sent to the agent (user messages) and what
// the agent wrote (assistant messages, `report_intent` text). Nothing here paraphrases, summarises or generates text,
// and reasoning fields never reach a step in the first place. A quiet stretch with no message gets no line.
//
// What is a heuristic is the choice of moments: Copilot messages only get a line just after a request, around a
// failure, retry or answer, before a new kind of activity or area, or as the last word before the next request, and
// they are rate-limited so the stage does not get chatty. Each line says which of those moments picked it.
import { isQuestion } from './playback'
import { BEAT_INFO, beatKindOf, type Beat, type BeatKind } from './review'
import type { TraceStep } from './types'

export type Speaker = 'user' | 'copilot' | 'session'
export type LineKind = 'kickoff' | 'request' | 'said' | 'intent'
export type Moment = 'reply' | 'failure' | 'retry' | 'answer' | 'new-area' | 'new-activity' | 'closing'

export interface DialogueLine {
  id: string
  /** Index of the recorded step the text comes from. */
  step: number
  speaker: Speaker
  kind: LineKind
  /** The recorded text, as sanitised by the importer, shown when the line is expanded. */
  text: string
  /** What the box shows first: about one sentence of Copilot text, or the start of a request. Never cut mid-word. */
  excerpt: string
  /** True when `excerpt` leaves part of `text` out. */
  truncated: boolean
  t: number
  /** Why a Copilot message got a line. A heuristic; requests always get one. */
  moment?: Moment
  momentText?: string
  /** Step-index window in which the playhead shows this line: from `from` up to, not including, `until`. */
  from: number
  until: number
}

export const DIALOGUE_LIMITS = {
  /** Longest Copilot excerpt, in characters, before it is cut at a word. */
  saidChars: 160,
  /** Longest request excerpt before the box offers to show the rest. */
  requestChars: 150,
  /** Work steps a line stays up for after its own step. */
  hold: 3,
  /** Work steps that must pass between two Copilot lines, by moment. A first reply to a request always gets one. */
  gap: { reply: 0, failure: 2, retry: 2, answer: 2, 'new-area': 4, 'new-activity': 4, closing: 4 } satisfies Record<Moment, number>
}

/** Steps that do something (read, edit, run, ask, ...). Replies, notes, housekeeping and quiet gaps are not work. */
function activityOf(step: TraceStep): BeatKind | null {
  const kind = beatKindOf(step)
  return kind === 'request' ? null : kind
}

function isPrompt(step: TraceStep): boolean {
  return step.kind === 'prompt'
}

/** Cuts at the last space before `max`. A single token longer than that is kept whole rather than broken. */
export function cutAtWord(text: string, max: number): string {
  if (text.length <= max) return text
  const at = text.lastIndexOf(' ', max)
  if (at > 0) return `${text.slice(0, at).replace(/[\s,;:(–—-]+$/u, '')}…`
  const end = text.indexOf(' ', max)
  return end < 0 ? text : `${text.slice(0, end)}…`
}

const squash = (s: string): string => s.replace(/\s+/g, ' ').trim()

/** Removes inline markdown marks only: the words stay exactly as recorded. */
function unmark(line: string): string {
  return line
    .replace(/\[([^\]]{1,200})\]\([^)\s]{1,400}\)/g, '$1')
    .replace(/^\s{0,3}(?:#{1,6}|>|[-*+]|\d{1,3}[.)])\s+/, '')
    .replace(/(\*\*|__|~~|`)/g, '')
}

/** The first paragraph of prose: code fences and blank-only paragraphs are skipped. */
function firstProse(text: string): string {
  const withoutFences = text.replace(/```[\s\S]*?(?:```|$)/g, '\n\n')
  for (const para of withoutFences.split(/\n\s*\n/)) {
    const flat = squash(para.split(/\r?\n/).map(unmark).join(' '))
    if (/[A-Za-z]{2}/.test(flat)) return flat
  }
  return ''
}

/** About one sentence: whole sentences while they fit in `max`, at least the first one (cut at a word if it is long). */
export function sentenceExcerpt(text: string, max: number): { excerpt: string; truncated: boolean } {
  const prose = firstProse(text)
  const whole = squash(text.replace(/```[\s\S]*?(?:```|$)/g, ' '))
  const ends: number[] = []
  const re = /[.!?…](?=["')\]]?(?:\s+["'(`[]?[A-Z0-9]|\s*$))/g
  for (let m = re.exec(prose); m; m = re.exec(prose)) ends.push(m.index + 1)
  let excerpt = ''
  for (const end of ends) {
    const candidate = prose.slice(0, end).trim()
    if (candidate.length > max && excerpt) break
    excerpt = candidate
    if (candidate.length > max) break
  }
  if (!excerpt) excerpt = prose
  if (excerpt.length > max) excerpt = cutAtWord(excerpt, max)
  const shown = excerpt.endsWith('…') ? excerpt.slice(0, -1) : excerpt
  return { excerpt, truncated: excerpt.endsWith('…') || squash(unmark(whole)).length > shown.length + 1 }
}

/** The start of a request, whitespace flattened, cut at a word. The full text stays available. */
export function requestExcerpt(text: string, max: number): { excerpt: string; truncated: boolean } {
  const flat = squash(text)
  const excerpt = cutAtWord(flat, max)
  return { excerpt, truncated: excerpt !== flat }
}

/** The recorded message without the importer's "Source: …" header. */
function promptText(step: TraceStep): string {
  const detail = step.detail ?? step.title
  if (step.source && detail.startsWith('Source: ')) {
    const cut = detail.indexOf('\n\n')
    return cut >= 0 ? detail.slice(cut + 2) : step.title
  }
  return detail
}

function saidText(step: TraceStep): string | null {
  if (step.kind === 'reply' && step.op === 'message' && !step.continued) return step.detail ?? step.title
  if (step.op === 'report_intent' && step.title.startsWith('Intent: ')) return step.title.slice('Intent: '.length)
  return null
}

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

function dirOf(path: string | undefined): string | null {
  if (!path) return null
  const parts = path.replace(/\\/g, '/').split('/').filter(Boolean)
  parts.pop()
  return parts.slice(0, 2).join('/') || '.'
}

const activityWord = (kind: BeatKind): string => BEAT_INFO[kind].label.toLowerCase()

/** Picks the lines. `steps` is the whole recorded session, in order. */
export function buildDialogue(steps: readonly TraceStep[]): DialogueLine[] {
  // Index of the next step that is work or a request, for each index (-1 when there is none).
  const next = new Int32Array(steps.length).fill(-1)
  for (let i = steps.length - 1, upcoming = -1; i >= 0; i--) {
    next[i] = upcoming
    if (activityOf(steps[i]) !== null || isPrompt(steps[i])) upcoming = i
  }

  const lines: Array<Omit<DialogueLine, 'from' | 'until'>> = []
  const seen = new Set<string>()
  const editedDirs = new Set<string>()
  let work = 0
  let lastSaidAtWork = Number.NEGATIVE_INFINITY
  let workSinceRequest = 0
  let saidSinceRequest = false
  let gapTaken = false
  let prevWork: TraceStep | null = null
  let prompts = 0

  steps.forEach((step, i) => {
    if (isPrompt(step)) {
      const text = promptText(step)
      const { excerpt, truncated } = requestExcerpt(text, DIALOGUE_LIMITS.requestChars)
      lines.push({
        id: `d${i}`,
        step: i,
        speaker: step.source ? 'session' : 'user',
        kind: prompts === 0 ? 'kickoff' : 'request',
        text,
        excerpt: excerpt || step.title,
        truncated,
        t: step.t0
      })
      prompts++
      workSinceRequest = 0
      saidSinceRequest = false
      gapTaken = false
      prevWork = null
      return
    }
    const kind = activityOf(step)
    if (kind !== null) {
      work++
      workSinceRequest++
      gapTaken = false
      if (step.kind === 'edit') for (const p of step.paths) editedDirs.add(dirOf(p) ?? '.')
      prevWork = step
      return
    }
    const text = saidText(step)
    if (text === null || gapTaken) return

    const ahead = next[i] >= 0 ? steps[next[i]] : null
    const nextWork = ahead && !isPrompt(ahead) ? ahead : null
    const nextKind = nextWork ? activityOf(nextWork) : null
    const prevKind = prevWork ? activityOf(prevWork) : null
    let moment: Moment | null = null
    let momentText = ''
    if (prompts > 0 && !saidSinceRequest && workSinceRequest === 0) {
      moment = 'reply'
      momentText = 'First message after the request'
    } else if (prevWork && (prevWork.status === 'failed' || prevWork.kind === 'error')) {
      moment = 'failure'
      momentText = 'Right after a failed step'
    } else if (nextWork?.flags.some((f) => f.id === 'retry')) {
      moment = 'retry'
      momentText = 'Just before a retry'
    } else if (prevWork?.kind === 'input' && prevWork.op === 'question' && (prevWork.answer !== undefined || prevWork.responseKind !== undefined)) {
      moment = 'answer'
      momentText = 'Right after an answer to a question'
    } else if (nextWork?.kind === 'edit' && nextWork.paths.length > 0 && !nextWork.paths.some((p) => editedDirs.has(dirOf(p) ?? '.'))) {
      moment = 'new-area'
      momentText = `Before the first edit in ${dirOf(nextWork.primaryPath ?? nextWork.paths[0])}`
    } else if (nextKind && prevKind && nextKind !== prevKind) {
      moment = 'new-activity'
      momentText = `Before a new kind of step: ${activityWord(prevKind)} → ${activityWord(nextKind)}`
    } else if (!nextWork && prevWork) {
      moment = 'closing'
      momentText = ahead ? 'Last message before the next request' : 'Last message in the log'
    }
    if (!moment) return
    if (work - lastSaidAtWork < DIALOGUE_LIMITS.gap[moment]) return

    const { excerpt, truncated } = sentenceExcerpt(text, DIALOGUE_LIMITS.saidChars)
    const key = norm(excerpt)
    if (key.length < 6 || seen.has(key)) return
    seen.add(key)
    lines.push({
      id: `d${i}`,
      step: i,
      speaker: 'copilot',
      kind: step.op === 'report_intent' ? 'intent' : 'said',
      text,
      excerpt,
      truncated,
      t: step.t0,
      moment,
      momentText
    })
    lastSaidAtWork = work
    saidSinceRequest = true
    gapTaken = true
  })

  return withWindows(lines, steps)
}

/** How long each line stays up: until `hold` more work steps have happened, a question, or the next line starts. */
function withWindows(lines: Array<Omit<DialogueLine, 'from' | 'until'>>, steps: readonly TraceStep[]): DialogueLine[] {
  const out: DialogueLine[] = []
  lines.forEach((line, k) => {
    let from = line.step
    if (line.kind === 'kickoff') {
      let before = false
      for (let i = 0; i < line.step && !before; i++) before = activityOf(steps[i]) !== null
      if (!before) from = 0
    }
    let until = steps.length
    for (let i = line.step + 1, seen = 0; i < steps.length; i++) {
      // A recorded question has the stage to itself: the line ends where the question starts.
      if (isPrompt(steps[i]) || isQuestion(steps[i])) {
        until = i
        break
      }
      if (activityOf(steps[i]) !== null && ++seen > DIALOGUE_LIMITS.hold) {
        until = i
        break
      }
    }
    const following = lines[k + 1]
    if (following) until = Math.min(until, following.step)
    out.push({ ...line, from, until: Math.max(until, line.step + 1) })
  })
  return out
}

/** The line the playhead shows at a recorded step, if any. */
export function lineAt(lines: readonly DialogueLine[], stepIndex: number | null): DialogueLine | null {
  if (stepIndex === null) return null
  for (let k = lines.length - 1; k >= 0; k--) {
    const line = lines[k]
    if (line.from <= stepIndex) return stepIndex < line.until ? line : null
  }
  return null
}

/** Positions in a visible order where a line begins, for pausing playback there. A line shown from the start is not a stop. */
export function dialogueStops(lines: readonly DialogueLine[], order: readonly number[]): Set<number> {
  const stops = new Set<number>()
  let p = 0
  for (const line of lines) {
    if (line.from !== line.step) continue
    while (p < order.length && order[p] < line.step) p++
    if (p < order.length && p > 0 && order[p] < line.until) stops.add(p)
  }
  return stops
}

/**
 * Copilot lines attached to review beats: a line belongs to the first beat after it (what it introduced), or, for a
 * closing message, to the last beat before it. A beat keeps its first note.
 */
export function beatNotes(lines: readonly DialogueLine[], beats: readonly Beat[]): Map<number, DialogueLine> {
  const notes = new Map<number, DialogueLine>()
  const starts = beats.map((b) => b.steps[0] ?? -1)
  for (const line of lines) {
    if (line.speaker !== 'copilot') continue
    let target = -1
    if (line.moment === 'closing') {
      for (let b = starts.length - 1; b >= 0; b--) {
        if (starts[b] < line.step) {
          target = b
          break
        }
      }
    } else {
      target = starts.findIndex((s) => s > line.step)
      if (target >= 0 && beats[target].kind === 'request') target = -1
    }
    if (target >= 0 && !notes.has(target)) notes.set(target, line)
  }
  return notes
}

/** The request line that opened a beat, when the beat is a request. */
export function requestLine(lines: readonly DialogueLine[], beat: Beat | undefined): DialogueLine | null {
  if (!beat || beat.kind !== 'request') return null
  return lines.find((l) => l.step === beat.steps[0]) ?? null
}
