import { describe, expect, it } from 'vitest'
import { buildDemoLog, buildDemoSession, demoEvidence, DEMO_SOURCES } from '@demo/buildDemo'
import { demoChangeSet, demoGit } from '@demo/demoGit'
import { flagIds } from './helpers'

describe('fictional demo', () => {
  const session = buildDemoSession()
  const { steps } = session
  const step = (pattern: RegExp) => {
    const found = steps.find((s) => pattern.test(s.title))
    if (!found) throw new Error(`no step matches ${pattern}; titles: ${steps.map((s) => s.title).join(' | ')}`)
    return found
  }

  if (process.env.TRACE_DEMO_DUMP) {
    it('dump', () => {
      for (const [i, s] of steps.entries()) {
        console.log(`${String(i).padStart(2)} ${s.kind.padEnd(8)} ${s.op.padEnd(12)} ${s.status.padEnd(10)} ${s.title.slice(0, 60).padEnd(60)} ${flagIds(s).join(',')}`)
      }
      console.log(JSON.stringify(session.report, null, 1))
    })
  }

  it('imports cleanly and is marked as a demo', () => {
    expect(session.source.kind).toBe('demo')
    expect(session.report.malformedLines).toBe(0)
    expect(session.meta.workspaceName).toBe('acme-portal')
    expect(buildDemoLog()).toBe(buildDemoLog())
  })

  it('exercises every kind of step the viewer has to show', () => {
    const kinds = new Set(steps.map((s) => s.kind))
    for (const kind of ['prompt', 'reply', 'read', 'edit', 'command', 'search', 'skill', 'input', 'quiet']) {
      expect(kinds, kind).toContain(kind)
    }
  })

  it('records the question with its choices and the recorded answer', () => {
    const question = steps.find((s) => s.kind === 'input' && s.op === 'question')
    expect(question?.choices).toEqual(['Keep 30 minutes', 'Change the length'])
    expect(question?.answer).toContain('Keep 30 minutes')
    expect(question!.t1 - question!.t0).toBeGreaterThan(60_000)
  })

  it('shows the failed test, the retry and the failed edit', () => {
    const runs = steps.filter((s) => s.kind === 'command' && s.title === 'Run the refresh tests')
    expect(runs.map((s) => s.status)).toEqual(['failed', 'ok'])
    expect(flagIds(runs[0])).toEqual(expect.arrayContaining(['nonzero-exit', 'validation', 'retried-as']))
    expect(flagIds(runs[1])).toContain('retry')
    const failedEdit = steps.find((s) => s.kind === 'edit' && s.status === 'failed')
    expect(failedEdit?.paths[0]).toBe('src/api/routes.ts')
  })

  it('reports the silent stretch as a quiet gap, not as thinking', () => {
    const quiet = steps.find((s) => s.kind === 'quiet')
    expect(quiet).toBeDefined()
    expect(quiet!.t1 - quiet!.t0).toBeGreaterThan(60_000)
    expect(flagIds(quiet!)).toContain('quiet-gap')
  })

  it('shows the interruption and the correction that followed it', () => {
    const interrupted = steps.find((s) => s.paths.includes('src/ui/SessionBanner.tsx'))
    expect(interrupted?.status).toBe('unfinished')
    expect(flagIds(interrupted!)).toContain('interrupted')
    expect(steps.some((s) => s.kind === 'input' && s.op === 'interrupt')).toBe(true)
    const correction = step(/^Actually, skip the banner/)
    // Sent straight after the recorded abort, so this is a structural fact about record order, not a wording guess.
    expect(correction.flags.find((f) => f.id === 'course-correction')).toMatchObject({ provenance: 'derived', label: 'Sent right after an interruption' })
  })

  it('records the skill invocation', () => {
    const skill = step(/^Skill: test-first/)
    expect(skill.skill).toMatchObject({ name: 'test-first', source: 'project' })
    expect(skill.skill?.path).toBe('.agents/skills/test-first/SKILL.md')
  })

  it('serves evidence for every step from the demo log, without hidden reasoning', () => {
    const refs = steps.flatMap((s) => (s.kind !== 'quiet' && s.refs.start ? [s.refs.start] : [])).slice(0, 12)
    const evidence = demoEvidence(refs)
    expect(evidence).toHaveLength(refs.length)
    for (const item of evidence) {
      expect(item.error).toBeUndefined()
      expect(item.type).toBeTruthy()
      expect(JSON.parse(item.json)).toBeTypeOf('object')
    }
    expect(buildDemoLog()).not.toMatch(/reasoning/i)
  })

  it('shares one set of file texts between the log and the change set', () => {
    const changes = demoChangeSet()
    expect(changes.files.map((f) => f.path)).toEqual([...changes.files.map((f) => f.path)].sort())
    expect(changes.files.map((f) => [f.path, f.status])).toEqual(
      expect.arrayContaining([
        ['src/auth/session.ts', 'M'],
        ['tests/auth/refresh.test.ts', 'A']
      ])
    )
    expect(changes.files.some((f) => f.path === 'src/ui/SessionBanner.tsx')).toBe(false)
    expect(changes.totals.additions).toBeGreaterThan(30)
    // Every demo source file was touched in the process, so the two views can be linked; two extra changes deliberately
    // were not, so the review has changes it cannot associate with the session (one of them a deletion).
    const touched = new Set(session.files.map((f) => f.path))
    const untouched = changes.files.filter((f) => !touched.has(f.path)).map((f) => [f.path, f.status])
    expect(untouched).toEqual([
      ['docs/auth.md', 'M'],
      ['src/auth/legacyTimeout.ts', 'D']
    ])
    expect(Object.keys(DEMO_SOURCES)).toHaveLength(changes.files.length - 2)
  })

  it('answers diff and content requests and rejects anything else', async () => {
    const changes = demoChangeSet()
    const diff = await demoGit.fileDiff(changes.compareId, 'src/auth/session.ts')
    expect(diff.ok && diff.value.hunks.length).toBeGreaterThan(0)
    const added = await demoGit.fileContent(changes.compareId, 'tests/auth/refresh.test.ts', 'base')
    expect(added.ok && added.value.exists).toBe(false)
    expect((await demoGit.fileDiff(changes.compareId, '../secret')).ok).toBe(false)
    expect((await demoGit.compare('demo-repo', 'main', 'nope')).ok).toBe(false)
  })
})
