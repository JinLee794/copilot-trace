// The "what and how" of a review, computed from two independent sources and never mixed up:
//
// - WHAT: the Git comparison (`ChangeSet`). These are the net changes between two states of the repository. Nothing here
//   says who or what made them.
// - HOW: the recorded session steps, grouped into chronological beats (explored, edited, ran a check, asked, ...).
//
// The only join between the two is a path match. A changed file that a recorded step names is "named in the log", which
// is an association, not proof that the session authored that change. Quiet stretches are skipped, not explained, and
// reasoning text is never part of a step, so nothing here can describe what the model was thinking.
import { isHousekeeping } from './filters'
import type { ChangedFile, ChangeSet, ChangeStatus } from './gitTypes'
import { basename, isAbsoluteLike, pathsMatchBySuffix, toPosix } from './paths'
import type { Provenance, TraceStep } from './types'

export type BeatKind = 'request' | 'explore' | 'edit' | 'check' | 'run' | 'ask' | 'skill' | 'delegate' | 'error'

export const BEAT_INFO: Record<BeatKind, { label: string; blurb: string }> = {
  request: { label: 'Request', blurb: 'A message the user sent. Starts a new chapter.' },
  explore: { label: 'Explored', blurb: 'Recorded reads and searches.' },
  edit: { label: 'Edited', blurb: 'Recorded edits and file creations.' },
  check: { label: 'Checked', blurb: 'Commands whose wording looks like a test, build or lint run. Matched by name only.' },
  run: { label: 'Ran', blurb: 'Other recorded commands.' },
  ask: { label: 'Asked', blurb: 'A recorded question for the user, or an interruption.' },
  skill: { label: 'Skill', blurb: 'A recorded skill invocation.' },
  delegate: { label: 'Delegated', blurb: 'A recorded sub-agent.' },
  error: { label: 'Error', blurb: 'An error the session log recorded.' }
}

/** Beats of these kinds are never merged with their neighbours: each one is a moment worth seeing on its own. */
const SINGLE: ReadonlySet<BeatKind> = new Set(['request', 'ask', 'skill', 'delegate', 'error'])

export interface Beat {
  id: string
  kind: BeatKind
  /** Index into `Review.chapters`. */
  chapter: number
  /** Step indices, in recorded order. */
  steps: number[]
  t0: number
  t1: number
  /** Distinct paths the steps name, most often named first. Session display paths, not repository paths. */
  paths: string[]
  /** Area keys the beat's paths fall in. */
  areas: string[]
  failures: number
  /** Steps flagged as a retry of an earlier step (derived from recorded order). */
  retries: number
  /** Lines from recorded edit arguments, when the steps carry them. */
  lines: { add: number; del: number }
  title: string
  /** `heuristic` when the kind itself is a guess (a check is matched by command wording). */
  provenance: Provenance
}

export interface Chapter {
  index: number
  /** The user message that opened it, or -1 for steps before the first recorded message. */
  promptStep: number
  title: string
  beats: number[]
  /** Steps of this chapter flagged as a possible course correction. */
  correction: boolean
}

export type ChangeKind = 'added' | 'modified' | 'deleted' | 'renamed' | 'other'

export const CHANGE_INFO: Record<ChangeKind, { label: string; short: string }> = {
  added: { label: 'Added', short: 'ADD' },
  modified: { label: 'Modified', short: 'MOD' },
  deleted: { label: 'Deleted', short: 'DEL' },
  renamed: { label: 'Renamed', short: 'REN' },
  other: { label: 'Changed', short: 'CHG' }
}

export function changeKind(status: ChangeStatus): ChangeKind {
  switch (status) {
    case 'A':
      return 'added'
    case 'M':
    case 'T':
      return 'modified'
    case 'D':
      return 'deleted'
    case 'R':
    case 'C':
      return 'renamed'
    default:
      return 'other'
  }
}

export interface AreaFile {
  /** Repository-relative path. */
  path: string
  change: ChangedFile | null
  kind: ChangeKind | null
  reads: number
  edits: number
  failures: number
  /** Indices into `Review.beats` whose steps name this file. */
  beats: number[]
}

export interface Area {
  key: string
  label: string
  /** Changed files first, then files the session only touched. */
  files: AreaFile[]
  counts: Record<ChangeKind, number>
  changed: number
  added: number
  removed: number
  reads: number
  edits: number
  failures: number
  beats: number[]
  /** First beat that touched this area, or Infinity: areas are ordered by it so the board reads left to right in time. */
  firstBeat: number
}

export interface Verification {
  /** Steps that look like checks, in order. */
  checks: number[]
  /** Last recorded edit step, or -1. */
  lastEdit: number
  /** First check after the last edit, or -1 when no check followed it. */
  after: number
  /** Status of that check as recorded. */
  afterStatus: TraceStep['status'] | null
}

export interface Review {
  chapters: Chapter[]
  beats: Beat[]
  areas: Area[]
  /** Changed files a recorded step names. Association only. */
  named: string[]
  /** Changed files no recorded step names. They may have changed outside this session or before it. */
  unnamed: string[]
  /** Session paths with recorded edits that are not in the comparison (reverted, outside the repository, or not compared). */
  editedNotChanged: string[]
  verification: Verification
  counts: Record<BeatKind, number>
  questions: number
  retries: number
  failures: number
  hasChanges: boolean
}

/** Maps a repository-relative path to an area. The default groups by up to two folder levels. */
export type AreaOf = (path: string) => { key: string; label: string }

export function directoryArea(path: string): { key: string; label: string } {
  const parts = toPosix(path).split('/').filter(Boolean)
  parts.pop()
  if (parts.length === 0) return { key: 'dir:', label: 'Repository root' }
  const dir = parts.slice(0, 2).join('/')
  return { key: `dir:${dir}`, label: dir }
}

export function beatKindOf(step: TraceStep): BeatKind | null {
  if (step.kind === 'quiet' || isHousekeeping(step)) return null
  switch (step.kind) {
    case 'prompt':
      return 'request'
    case 'read':
    case 'search':
      return 'explore'
    case 'edit':
      return 'edit'
    case 'command':
      return step.flags.some((f) => f.id === 'validation') ? 'check' : 'run'
    case 'input':
      return step.op === 'response' ? null : 'ask'
    case 'skill':
      return 'skill'
    case 'agent':
      return 'delegate'
    case 'error':
      return 'error'
    default:
      return null
  }
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

function beatTitle(kind: BeatKind, steps: readonly TraceStep[], paths: readonly string[], failures: number): string {
  const first = steps[0]
  const files = paths.length
  const failed = failures > 0 ? ` · ${failures} failed` : ''
  switch (kind) {
    case 'request':
      return clip(first.title, 90)
    case 'explore': {
      const reads = steps.filter((s) => s.kind === 'read').length
      const searches = steps.length - reads
      const bits = [reads > 0 ? `read ${plural(files || reads, 'file')}` : '', searches > 0 ? `searched ${plural(searches, 'time')}` : ''].filter(Boolean)
      const where = files === 1 ? ` (${basename(paths[0])})` : ''
      return `${bits.join(', ').replace(/^./, (c) => c.toUpperCase())}${where}${failed}`
    }
    case 'edit': {
      const where = files === 1 ? basename(paths[0]) : plural(files, 'file')
      return `Edited ${where}${steps.length > files ? ` in ${plural(steps.length, 'step')}` : ''}${failed}`
    }
    case 'check': {
      const last = steps[steps.length - 1]
      const outcome = last.status === 'failed' ? 'last one failed' : last.status === 'unfinished' ? 'last one unfinished' : 'last one succeeded'
      return steps.length === 1 ? `Ran a check: ${clip(first.title, 60)} (${last.status === 'failed' ? 'failed' : last.status === 'unfinished' ? 'unfinished' : 'succeeded'})` : `Ran ${plural(steps.length, 'check')}, ${outcome}`
    }
    case 'run':
      return steps.length === 1 ? `Ran ${clip(first.title, 70)}${failed}` : `Ran ${plural(steps.length, 'command')}${failed}`
    case 'ask':
      return first.op === 'interrupt' ? 'Interrupted by the user' : `Asked: ${clip(first.title, 80)}`
    case 'skill':
      return `Used skill ${first.skill?.name ?? clip(first.title.replace(/^Skill:\s*/, ''), 60)}`
    case 'delegate':
      return `Started agent ${first.agent ?? clip(first.title, 60)}`
    case 'error':
      return `Error: ${clip(first.errorText ?? first.title, 80)}`
  }
}

/** Groups the steps into chapters (one per user message) and beats (runs of the same kind of action). */
export function buildBeats(steps: readonly TraceStep[]): { chapters: Chapter[]; beats: Beat[] } {
  const chapters: Chapter[] = []
  const beats: Beat[] = []
  let open: { kind: BeatKind; steps: number[] } | null = null

  const chapter = (): Chapter => {
    if (chapters.length === 0) chapters.push({ index: 0, promptStep: -1, title: 'Before the first recorded message', beats: [], correction: false })
    return chapters[chapters.length - 1]
  }
  const close = (): void => {
    if (!open) return
    const list = open.steps.map((i) => steps[i])
    const counts = new Map<string, number>()
    for (const s of list) for (const p of s.paths) counts.set(p, (counts.get(p) ?? 0) + 1)
    const paths = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([p]) => p)
    const failures = list.filter((s) => s.status === 'failed').length
    const lines = { add: 0, del: 0 }
    for (const s of list) {
      lines.add += s.lines?.add ?? 0
      lines.del += s.lines?.del ?? 0
    }
    const ch = chapter()
    ch.beats.push(beats.length)
    beats.push({
      id: `b${beats.length}`,
      kind: open.kind,
      chapter: ch.index,
      steps: open.steps,
      t0: list[0].t0,
      t1: Math.max(...list.map((s) => s.t1 || s.t0)),
      paths,
      areas: [],
      failures,
      retries: list.filter((s) => s.flags.some((f) => f.id === 'retry')).length,
      lines,
      title: beatTitle(open.kind, list, paths, failures),
      provenance: open.kind === 'check' ? 'heuristic' : 'recorded'
    })
    open = null
  }

  steps.forEach((step, i) => {
    const kind = beatKindOf(step)
    if (!kind) return
    if (kind === 'request') {
      close()
      const index = chapters.length === 0 && i === 0 ? 0 : chapters.length
      chapters.push({ index, promptStep: i, title: clip(step.title, 90), beats: [], correction: step.flags.some((f) => f.id === 'course-correction') })
    }
    if (open && open.kind === kind && !SINGLE.has(kind)) {
      open.steps.push(i)
      return
    }
    close()
    open = { kind, steps: [i] }
    if (SINGLE.has(kind)) close()
  })
  close()
  // Chapters are numbered by position; an empty leading chapter is dropped.
  const kept = chapters.filter((c) => c.beats.length > 0)
  kept.forEach((c, k) => {
    for (const b of c.beats) beats[b].chapter = k
    c.index = k
  })
  return { chapters: kept, beats }
}

/** Joins the beats to the comparison by path and summarises both. `changes` is null when no comparison is available. */
export interface ReviewOptions {
  areaOf?: AreaOf
  /** Path from the repository root to the session's working directory (`RepoInfo.sessionPrefix`), when known. */
  sessionPrefix?: string | null
}

export const OUTSIDE_AREA = { key: 'outside', label: 'Outside the compared repository' }

/**
 * Turns session display paths (relative to the session's working directory, or `~/...` when outside it) into
 * repository-relative paths. A path that suffix-matches a changed file becomes that file. The prefixes those matches
 * reveal are then stripped from the other paths, so files the session only read land in the right folder. Paths that
 * still look absolute are kept with a `~/` or `/` start and are grouped as outside the repository.
 */
export function repoPathResolver(steps: readonly TraceStep[], changed: readonly ChangedFile[], sessionPrefix: string | null): (path: string) => string {
  const cache = new Map<string, string>()
  const match = (path: string): ChangedFile | undefined => changed.filter((f) => pathsMatchBySuffix(path, f.path)).sort((a, b) => b.path.length - a.path.length)[0]
  const prefixes = new Map<string, number>()
  for (const s of steps)
    for (const raw of s.paths) {
      const p = toPosix(raw)
      const hit = match(p)
      if (hit && p.length > hit.path.length) {
        const prefix = p.slice(0, p.length - hit.path.length)
        prefixes.set(prefix, (prefixes.get(prefix) ?? 0) + 1)
      }
    }
  const known = [...prefixes.keys()].sort((a, b) => b.length - a.length)
  const lead = sessionPrefix ? `${sessionPrefix.replace(/\/+$/, '')}/` : ''
  return (raw) => {
    let out = cache.get(raw)
    if (out !== undefined) return out
    const p = toPosix(raw).replace(/^\.\//, '')
    const hit = match(p)
    const prefix = hit ? undefined : known.find((k) => p.startsWith(k))
    out = hit ? hit.path : prefix !== undefined ? p.slice(prefix.length) : isAbsoluteLike(p) ? p : lead + p
    cache.set(raw, out)
    return out
  }
}

export function buildReview(steps: readonly TraceStep[], changes: ChangeSet | null, options: ReviewOptions = {}): Review {
  const areaOf: AreaOf = (path) => (isAbsoluteLike(path) ? OUTSIDE_AREA : (options.areaOf ?? directoryArea)(path))
  const { chapters, beats } = buildBeats(steps)
  const changed = changes?.files ?? []

  const resolve = repoPathResolver(steps, changed, options.sessionPrefix ?? null)
  const areas = new Map<string, Area>()
  const files = new Map<string, AreaFile>()
  const fileOf = (path: string, change: ChangedFile | null): AreaFile => {
    let f = files.get(path)
    if (!f) {
      f = { path, change, kind: change ? changeKind(change.status) : null, reads: 0, edits: 0, failures: 0, beats: [] }
      files.set(path, f)
      const { key, label } = areaOf(path)
      let a = areas.get(key)
      if (!a) {
        a = { key, label, files: [], counts: { added: 0, modified: 0, deleted: 0, renamed: 0, other: 0 }, changed: 0, added: 0, removed: 0, reads: 0, edits: 0, failures: 0, beats: [], firstBeat: Infinity }
        areas.set(key, a)
      }
      a.files.push(f)
      if (change) {
        a.counts[f.kind!]++
        a.changed++
        a.added += change.additions ?? 0
        a.removed += change.deletions ?? 0
      }
    }
    return f
  }
  for (const c of changed) fileOf(c.path, c)

  const named = new Set<string>()
  const edited = new Set<string>()
  beats.forEach((beat, b) => {
    const keys = new Set<string>()
    for (const i of beat.steps) {
      const s = steps[i]
      for (const p of s.paths) {
        const path = resolve(p)
        const f = fileOf(path, files.get(path)?.change ?? null)
        if (s.kind === 'read') f.reads++
        if (s.kind === 'edit') {
          f.edits++
          edited.add(path)
        }
        if (s.status === 'failed') f.failures++
        if (f.beats[f.beats.length - 1] !== b) f.beats.push(b)
        if (f.change) named.add(path)
        keys.add(areaOf(path).key)
      }
    }
    beat.areas = [...keys]
    for (const key of keys) {
      const a = areas.get(key)!
      a.beats.push(b)
      a.firstBeat = Math.min(a.firstBeat, b)
    }
  })
  for (const a of areas.values()) {
    for (const f of a.files) {
      a.reads += f.reads
      a.edits += f.edits
      a.failures += f.failures
    }
    a.files.sort((x, y) => Number(!x.change) - Number(!y.change) || y.edits - x.edits || x.path.localeCompare(y.path))
  }

  const ordered = [...areas.values()].sort((x, y) => Number(x.key === OUTSIDE_AREA.key) - Number(y.key === OUTSIDE_AREA.key) || Number(y.changed > 0) - Number(x.changed > 0) || x.firstBeat - y.firstBeat || y.changed - x.changed || x.label.localeCompare(y.label))

  const checks: number[] = []
  let lastEdit = -1
  steps.forEach((s, i) => {
    const kind = beatKindOf(s)
    if (kind === 'check') checks.push(i)
    if (kind === 'edit') lastEdit = i
  })
  const after = checks.find((i) => i > lastEdit) ?? -1

  const counts = { request: 0, explore: 0, edit: 0, check: 0, run: 0, ask: 0, skill: 0, delegate: 0, error: 0 } as Record<BeatKind, number>
  for (const b of beats) counts[b.kind]++

  return {
    chapters,
    beats,
    areas: ordered,
    named: changed.filter((c) => named.has(c.path)).map((c) => c.path),
    unnamed: changed.filter((c) => !named.has(c.path)).map((c) => c.path),
    editedNotChanged: changes ? [...edited].filter((p) => !files.get(p)?.change).sort() : [],
    verification: { checks, lastEdit, after, afterStatus: after >= 0 ? steps[after].status : null },
    counts,
    questions: steps.filter((s) => s.kind === 'input' && s.op === 'question').length,
    retries: beats.reduce((n, b) => n + b.retries, 0),
    failures: beats.reduce((n, b) => n + b.failures, 0),
    hasChanges: changes !== null
  }
}

/** The beat that contains `step`, or the last beat before it. -1 before the first beat. */
export function beatAtStep(beats: readonly Beat[], step: number): number {
  let lo = 0
  let hi = beats.length - 1
  let found = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (beats[mid].steps[0] <= step) {
      found = mid
      lo = mid + 1
    } else hi = mid - 1
  }
  return found
}
