import { describe, expect, it } from 'vitest'
import { buildDemoSession } from '@demo/buildDemo'
import { demoChangeSet } from '@demo/demoGit'
import type { ChangeSet, ChangedFile } from '@core/gitTypes'
import { beatAtStep, buildBeats, buildReview, directoryArea } from '@core/review'
import type { StepFlag, TraceStep } from '@core/types'

let n = 0
function step(kind: TraceStep['kind'], extra: Partial<TraceStep> = {}): TraceStep {
  const index = n++
  return { id: `s${index}`, index, kind, op: kind, title: `${kind} ${index}`, paths: [], t0: index * 1000, t1: index * 1000 + 500, status: 'ok', refs: {} as TraceStep['refs'], flags: [], search: '', ...extra }
}
const flag = (id: string): StepFlag => ({ id, label: id, provenance: 'heuristic' }) as StepFlag
const set = (files: ChangedFile[]): ChangeSet =>
  ({ compareId: 'c', repoName: 'r', base: 'main', head: 'h', baseSha: 'b', mergeBaseSha: 'b', headSha: 'h', files, truncated: false, totals: { files: files.length, additions: 0, deletions: 0 }, generatedAt: '' }) as ChangeSet
const file = (path: string, status: ChangedFile['status'], add = 1, del = 0): ChangedFile => ({ path, status, additions: add, deletions: del, binary: false })

function session(): TraceStep[] {
  n = 0
  return [
    step('prompt', { title: 'Fix the login bug' }),
    step('read', { paths: ['~/w/app/src/auth/login.ts'] }),
    step('search'),
    step('quiet'),
    step('read', { paths: ['~/w/app/src/auth/token.ts'] }),
    step('edit', { paths: ['~/w/app/src/auth/login.ts'], lines: { add: 3, del: 1 } }),
    step('command', { title: 'npm test', status: 'failed', flags: [flag('validation')] }),
    step('edit', { paths: ['~/w/app/src/auth/login.ts'], flags: [flag('retry')] }),
    step('input', { op: 'question', title: 'Keep the old API?' }),
    step('input', { op: 'response', title: 'Yes' }),
    step('prompt', { title: 'Also update the docs', flags: [flag('course-correction')] }),
    step('edit', { paths: ['~/w/app/docs/login.md'] })
  ]
}

describe('review beats', () => {
  it('splits chapters at user messages and merges runs of the same action, skipping quiet gaps and answers', () => {
    const { chapters, beats } = buildBeats(session())
    expect(beats.map((b) => b.kind)).toEqual(['request', 'explore', 'edit', 'check', 'edit', 'ask', 'request', 'edit'])
    expect(beats[1].steps).toEqual([1, 2, 4])
    expect(chapters.map((c) => [c.title, c.beats.length, c.correction])).toEqual([
      ['Fix the login bug', 6, false],
      ['Also update the docs', 2, true]
    ])
    expect(beats[3]).toMatchObject({ provenance: 'heuristic', failures: 1 })
    expect(beats[4].retries).toBe(1)
    expect(beats[1].title).toBe('Read 2 files, searched 1 time')
    expect(beats[5].title).toBe('Asked: Keep the old API?')
  })

  it('keeps steps before the first message in their own chapter and finds the beat at a step', () => {
    n = 0
    const steps = [step('read', { paths: ['a.ts'] }), step('prompt', { title: 'Go' }), step('edit', { paths: ['a.ts'] })]
    const { chapters, beats } = buildBeats(steps)
    expect(chapters.map((c) => c.promptStep)).toEqual([-1, 1])
    expect([0, 1, 2].map((i) => beatAtStep(beats, i))).toEqual([0, 1, 2])
  })
})

describe('review join', () => {
  it('associates changes with recorded steps by path and keeps the unassociated ones apart', () => {
    const changes = set([file('src/auth/login.ts', 'M', 3, 1), file('src/auth/old.ts', 'D', 0, 9), file('README.md', 'R')])
    const r = buildReview(session(), changes)
    expect(r.named).toEqual(['src/auth/login.ts'])
    expect(r.unnamed).toEqual(['src/auth/old.ts', 'README.md'])
    // docs/login.md was edited in the log but is not part of the comparison.
    expect(r.editedNotChanged).toEqual(['docs/login.md'])
    const auth = r.areas.find((a) => a.key === 'dir:src/auth')!
    expect(auth.counts).toMatchObject({ modified: 1, deleted: 1 })
    expect(auth).toMatchObject({ changed: 2, added: 3, removed: 10, reads: 2, edits: 2 })
    // Changed files first, then files the session only read.
    expect(auth.files.map((f) => [f.path, f.kind])).toEqual([
      ['src/auth/login.ts', 'modified'],
      ['src/auth/old.ts', 'deleted'],
      ['src/auth/token.ts', null]
    ])
    expect(r.areas.find((a) => a.label === 'Repository root')!.counts.renamed).toBe(1)
  })

  it('places paths with no changed match using the session prefix, and keeps outside paths apart', () => {
    n = 0
    const steps = [step('read', { paths: ['lib/a.ts'] }), step('read', { paths: ['~/elsewhere/notes.md'] })]
    const r = buildReview(steps, set([]), { sessionPrefix: 'packages/web' })
    expect(r.areas.map((a) => [a.label, a.files.map((f) => f.path)])).toEqual([
      ['packages/web', ['packages/web/lib/a.ts']],
      ['Outside the compared repository', ['~/elsewhere/notes.md']]
    ])
  })

  it('reports whether a check was recorded after the last edit', () => {
    const r = buildReview(session(), null)
    expect(r.verification).toMatchObject({ checks: [6], lastEdit: 11, after: -1, afterStatus: null })
    expect(r.hasChanges).toBe(false)
    expect(r.editedNotChanged).toEqual([])
    n = 0
    const ok = buildReview([step('edit', { paths: ['a.ts'] }), step('command', { flags: [flag('validation')] })], null)
    expect(ok.verification).toMatchObject({ after: 1, afterStatus: 'ok' })
  })

  it('uses a supplied area mapping', () => {
    const r = buildReview(session(), set([file('src/auth/login.ts', 'M')]), { areaOf: (p) => ({ key: p.startsWith('src') ? 'code' : 'other', label: p.startsWith('src') ? 'Code' : 'Other' }) })
    expect(r.areas.map((a) => a.label)).toEqual(['Code', 'Other'])
  })

  it('groups paths by up to two folder levels by default', () => {
    expect(directoryArea('a/b/c/d.ts')).toEqual({ key: 'dir:a/b', label: 'a/b' })
    expect(directoryArea('x.md').label).toBe('Repository root')
  })

  it('tells the demo story: changes named and not named in the log, and no check after the last edit', () => {
    const r = buildReview(buildDemoSession().steps, demoChangeSet())
    expect(r.chapters).toHaveLength(2)
    expect(r.unnamed).toEqual(['docs/auth.md', 'src/auth/legacyTimeout.ts'])
    expect(r.named).toHaveLength(6)
    expect(r.editedNotChanged).toEqual(['src/ui/SessionBanner.tsx'])
    expect(r.verification.after).toBe(-1)
    expect(r.counts).toMatchObject({ request: 2, check: 3, ask: 2, skill: 1 })
  })
})
