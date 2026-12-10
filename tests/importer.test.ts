import { describe, expect, it } from 'vitest'
import { answerText, importBytes, SessionImporter } from '@core/importer'
import { byTitle, fake, flagIds, importLog, LogBuilder, stable, T0 } from './helpers'

const CWD = '/workspace/acme-portal'
const schema = {
  properties: {
    choice: {
      type: 'string',
      title: 'Timeout',
      oneOf: [
        { const: 'keep', title: 'Keep 30 minutes' },
        { const: 'change', title: 'Change timeout' }
      ]
    }
  }
}

describe('basic session', () => {
  const log = new LogBuilder()
    .start(CWD)
    .user('Fix the login redirect')
    .turnStart()
    .tool('t1', 'view', { path: `${CWD}/src/auth.ts` }, { text: 'export const x = 1' })
    .tool('t2', 'edit', { path: `${CWD}/src/auth.ts`, old_str: 'a\nb', new_str: 'a\nc\nd' }, { text: 'ok' })
    .tool('t3', 'bash', { command: 'npm test', description: 'Run tests' }, { text: 'all passed', exitCode: 0 })
    .assistant('Done. The redirect now works.')
    .turnEnd()
  const session = importLog(log)

  it('turns user prompts, tool calls and replies into steps in file order', () => {
    expect(session.steps.map((s) => [s.kind, s.title])).toEqual([
      ['other', 'Session started'],
      ['prompt', 'Fix the login redirect'],
      ['read', 'Read auth.ts'],
      ['edit', 'Edit auth.ts'],
      ['command', 'Run tests'],
      ['reply', 'Done. The redirect now works.']
    ])
    expect(session.steps.map((s) => s.index)).toEqual([0, 1, 2, 3, 4, 5])
    expect(session.turns).toBe(1)
  })

  it('records metadata without leaking the working directory', () => {
    expect(session.meta).toMatchObject({ sessionId: 'demo-session', workspaceName: 'acme-portal', model: 'test-model', producer: 'copilot-agent' })
    expect(JSON.stringify(session)).not.toContain('/workspace/acme-portal')
    expect(session.steps[2].paths).toEqual(['src/auth.ts'])
    expect(session.steps[2].ext).toBe('ts')
  })

  it('pairs start and completion into one span with a duration', () => {
    const read = session.steps[2]
    expect(read.status).toBe('ok')
    expect(read.t1).toBeGreaterThan(read.t0)
    expect(read.refs.start?.line).toBeLessThan(read.refs.end!.line)
    expect(read.resultPreview).toBe('export const x = 1')
  })

  it('derives line counts from the recorded edit arguments', () => {
    expect(session.steps[3].lines).toEqual({ add: 2, del: 1 })
    expect(session.files).toEqual([expect.objectContaining({ path: 'src/auth.ts', reads: 1, edits: 1, add: 2, del: 1, ext: 'ts' })])
  })

  it('labels a validation command as a heuristic, not a fact', () => {
    const run = session.steps[4]
    expect(run.exitCode).toBe(0)
    expect(run.flags).toContainEqual(expect.objectContaining({ id: 'validation', provenance: 'heuristic' }))
  })

  it('reports clean counts', () => {
    expect(session.report).toMatchObject({ records: log.lines().length, lines: log.lines().length, malformedLines: 0, oversizeRecords: 0, withheldReasoning: 0 })
    expect(session.report.diagnostics).toEqual([])
    expect(session.report.recognizedTypes['user.message']).toBe(1)
  })

  it('keeps byte references that point at the exact source lines', () => {
    const text = log.toString()
    const bytes = new TextEncoder().encode(text)
    for (const step of session.steps) {
      const ref = step.refs.start!
      const slice = new TextDecoder().decode(bytes.subarray(ref.offset, ref.offset + ref.length))
      expect(() => JSON.parse(slice)).not.toThrow()
      expect(text.split('\n')[ref.line - 1]).toBe(slice)
    }
  })

  it('ignores an empty injected user message and a reply made only of tool requests', () => {
    const quiet = importLog(new LogBuilder().start().event('user.message', { content: '', source: 'memory' }).assistant('', { toolRequests: [{ toolCallId: 'x' }] }))
    expect(quiet.steps.map((s) => s.kind)).toEqual(['other'])
    expect(quiet.turns).toBe(0)
  })
})

describe('tool spans', () => {
  it('keeps overlapping and out-of-order completions on the right steps', () => {
    const s = importLog(
      new LogBuilder()
        .start(CWD)
        .toolStart('a', 'view', { path: `${CWD}/a.ts` })
        .toolStart('b', 'view', { path: `${CWD}/b.ts` })
        .toolDone('b', { text: 'B' }, 100)
        .toolDone('a', { text: 'A' }, 900)
    )
    const [, a, b] = s.steps
    expect([a.title, b.title]).toEqual(['Read a.ts', 'Read b.ts'])
    expect([a.resultPreview, b.resultPreview]).toEqual(['A', 'B'])
    expect(a.t1).toBeGreaterThan(b.t1)
    expect(s.report.diagnostics).toEqual([])
  })

  it('marks failures from the recorded error and exit code', () => {
    const s = importLog(new LogBuilder().start().tool('c', 'bash', { command: 'false' }, { error: 'boom', exitCode: 2 }))
    const step = s.steps[1]
    expect(step.status).toBe('failed')
    expect(step.errorText).toBe('boom')
    expect(step.flags).toContainEqual(expect.objectContaining({ id: 'nonzero-exit', provenance: 'recorded' }))
  })

  it('treats a tool that never reports a result as unfinished and says so', () => {
    const s = importLog(new LogBuilder().start().toolStart('u', 'bash', { command: 'sleep 9' }))
    expect(s.steps[1].status).toBe('unfinished')
    expect(s.report.diagnostics).toContainEqual(expect.objectContaining({ code: 'unfinished-tool', count: 1 }))
  })

  it('keeps a result with no start as a labelled orphan', () => {
    const s = importLog(new LogBuilder().start().toolDone('ghost', { text: 'x' }))
    const orphan = s.steps[1]
    expect(orphan.op).toBe('orphan-complete')
    expect(flagIds(orphan)).toContain('orphan-complete')
    expect(s.report.diagnostics.map((d) => d.code)).toContain('orphan-tool-complete')
  })

  it('attaches a repeated completion to the same step instead of changing it', () => {
    const s = importLog(new LogBuilder().start().tool('d', 'view', { path: 'a.ts' }, { text: 'first' }).toolDone('d', { text: 'second' }))
    expect(s.steps).toHaveLength(2)
    expect(s.steps[1].resultPreview).toBe('first')
    expect(s.steps[1].refs.extra).toHaveLength(1)
    expect(s.report.diagnostics.map((d) => d.code)).toContain('duplicate-tool-call')
  })

  it('merges a later skill.invoked record into the Skill tool step and keeps the skill body out', () => {
    const s = importLog(
      new LogBuilder()
        .start()
        .tool('k', 'skill', { skill: 'impeccable' }, { text: 'loaded' })
        .event('skill.invoked', { name: 'impeccable', path: '/Users/someone/.copilot/skills/impeccable/SKILL.md', source: 'personal', content: 'CANARY-SKILL-BODY' })
    )
    const skills = s.steps.filter((x) => x.kind === 'skill')
    expect(skills).toHaveLength(1)
    expect(skills[0].skill).toEqual({ name: 'impeccable', source: 'personal', path: '~/.copilot/skills/impeccable/SKILL.md' })
    expect(skills[0].refs.extra).toHaveLength(1)
    expect(JSON.stringify(s)).not.toContain('CANARY-SKILL-BODY')
  })

  it('creates a skill step when the invocation has no matching tool call', () => {
    const s = importLog(new LogBuilder().start().event('skill.invoked', { name: 'lonely', source: 'project' }))
    expect(s.steps[1]).toMatchObject({ kind: 'skill', title: 'Skill: lonely', status: 'ok' })
  })

  it('finishes a sub-agent step made from subagent.started so it cannot hide later quiet time', () => {
    const log = new LogBuilder()
      .start()
      .turnStart()
      .event('subagent.started', { toolCallId: 'sa', agentName: 'reviewer' })
      .event('subagent.completed', { toolCallId: 'sa', agentName: 'reviewer' }, 5000)
      .wait(180_000)
      .assistant('Back again')
    const s = importLog(log)
    const agent = s.steps.find((x) => x.kind === 'agent')!
    expect(agent).toMatchObject({ title: 'Agent: reviewer', status: 'ok' })
    expect(agent.t1 - agent.t0).toBe(5000)
    expect(s.steps.some((x) => x.kind === 'quiet')).toBe(true)
    expect(s.report.diagnostics.map((d) => d.code)).not.toContain('unfinished-tool')
  })

  it('links sub-agent tool calls to the call that spawned them', () => {
    const s = importLog(
      new LogBuilder()
        .start()
        .toolStart('p', 'task', { description: 'Explore the repo', agent_type: 'explore' })
        .toolStart('c', 'view', { path: 'x.ts' }, { parentToolCallId: 'p' })
        .toolDone('c', { text: 'x' })
        .toolDone('p', { text: 'report' })
    )
    const parent = byTitle(s.steps, 'Agent: Explore the repo')
    const child = byTitle(s.steps, 'Read x.ts')
    expect(child.parent).toBe(parent.index)
    expect(child.agent).toBe('explore')
  })
})

describe('questions and recorded answers', () => {
  const asked = (id: string): LogBuilder =>
    new LogBuilder().start().turnStart().toolStart(id, 'ask_user', { message: 'Keep the existing session timeout?', requestedSchema: schema })

  it('shows the recorded answer with its option title and stretches the span over the wait', () => {
    const log = asked('q1')
      .event(
        'human_response.recorded',
        { toolCallId: 'q1', response: { responseKind: 'accept', content: { choice: 'keep' }, message: 'Keep the existing session timeout?', requestedSchema: schema } },
        42_000
      )
      .toolDone('q1', { text: 'User responded' }, 100)
    const step = importLog(log).steps.find((x) => x.kind === 'input')!
    expect(step).toMatchObject({
      op: 'question',
      title: 'Keep the existing session timeout?',
      choices: ['Keep 30 minutes', 'Change timeout'],
      answer: 'Timeout: Keep 30 minutes',
      responseKind: 'accept',
      status: 'ok'
    })
    expect(step.t1 - step.t0).toBeGreaterThanOrEqual(42_000)
    expect(step.refs.extra).toHaveLength(1)
    expect(flagIds(step)).not.toContain('no-response-recorded')
  })

  it('does not invent an answer when none was recorded', () => {
    const step = importLog(asked('q2').toolDone('q2', { text: 'ok' })).steps.find((x) => x.kind === 'input')!
    expect(step.answer).toBeUndefined()
    expect(step.flags).toContainEqual(expect.objectContaining({ id: 'no-response-recorded', provenance: 'derived' }))
  })

  it('treats a declined response as a recorded outcome without an answer', () => {
    const log = asked('q3')
      .event('human_response.recorded', { toolCallId: 'q3', response: { responseKind: 'decline' } })
      .toolDone('q3', { text: 'declined' })
    const step = importLog(log).steps.find((x) => x.kind === 'input')!
    expect(step).toMatchObject({ responseKind: 'decline' })
    expect(step.answer).toBeUndefined()
    expect(flagIds(step)).not.toContain('no-response-recorded')
  })

  it('keeps a response with no matching question as its own step and reports it', () => {
    const s = importLog(new LogBuilder().start().event('human_response.recorded', { toolCallId: 'nope', response: { responseKind: 'accept', message: 'Orphaned?' } }))
    expect(s.steps[1]).toMatchObject({ kind: 'input', op: 'response', title: 'Orphaned?' })
    expect(s.report.diagnostics.map((d) => d.code)).toContain('orphan-response')
  })

  it('substitutes option titles in answers and tolerates odd shapes', () => {
    expect(answerText({ choice: 'change' }, schema)).toBe('Timeout: Change timeout')
    expect(answerText({ tags: ['a', 'b'] }, { properties: { tags: { title: 'Tags', anyOf: [{ const: 'a', title: 'Alpha' }] } } })).toBe('Tags: Alpha, b')
    expect(answerText('yes', undefined)).toBe('yes')
    expect(answerText({ n: 3, ok: true }, null)).toBe('n: 3\nok: true')
    expect(answerText(undefined, schema)).toBeUndefined()
    expect(answerText(null, schema)).toBeUndefined()
  })
})

describe('what is never shown', () => {
  const canary = 'CANARY-HIDDEN-7c1e'
  const log = new LogBuilder()
    .start()
    .event('hook.start', { hookType: 'userPromptSubmitted', input: { initialPrompt: `${canary} hook` } })
    .event('user.message', { content: 'Please check the build', transformedContent: `${canary} transformed`, source: 'user' })
    .turnStart()
    .assistant('Visible reply', { reasoningText: `${canary} text`, reasoningOpaque: `${canary} opaque`, responsesReasoning: `${canary} responses` })
    .event('assistant.reasoning', { content: `${canary} typed record` })
    .toolStart('r1', 'view', { path: 'a.ts' }, { reasoningText: `${canary} on a tool` })
    .toolDone('r1', { text: 'fine' })
  const session = importLog(log)

  it('never copies reasoning fields, reasoning records or injected prompt text into the result', () => {
    expect(JSON.stringify(session)).not.toContain(canary)
    expect(session.steps.find((s) => s.kind === 'reply')?.title).toBe('Visible reply')
  })

  it('counts records that carried reasoning so the user can see something was withheld', () => {
    expect(session.report.withheldReasoning).toBe(3)
    expect(session.report.recognizedTypes['assistant.reasoning']).toBe(1)
    expect(session.report.recognizedTypes['hook.start']).toBe(1)
  })

  it('masks tokens, passwords and home directories in anything it does show', () => {
    const token = `ghp_${'A1b2'.repeat(9)}`
    const key = `sk-${'q'.repeat(30)}`
    const password = fake('fake-', 'not-', 'secret')
    const s = importLog(
      new LogBuilder()
        .start()
        .user(`Use ${token} and ${key} then open /Users/grace-hopper/private-project/file.txt with password=${password}`)
        .tool('x', 'bash', { command: `curl -H "Authorization: Bearer ${'z'.repeat(40)}" https://example.test` }, { text: `saved to C:\\Users\\Someone\\file.txt token=${'t'.repeat(20)}` })
    )
    const json = JSON.stringify(s)
    for (const secret of [token, key, 'grace-hopper', password, 'Someone', 'z'.repeat(40), 't'.repeat(20)]) expect(json).not.toContain(secret)
    expect(json).toContain('[secret')
    expect(json).toContain('~')
  })
})

describe('provenance of guesses', () => {
  it('flags a similar call after a failure as a heuristic retry with links both ways', () => {
    const s = importLog(
      new LogBuilder()
        .start()
        .tool('c1', 'bash', { command: 'npm test' }, { error: 'failed', exitCode: 1 })
        .tool('e1', 'edit', { path: 'x.ts', old_str: 'a', new_str: 'b' }, { text: 'ok' })
        .tool('c2', 'bash', { command: 'npm test' }, { text: 'ok', exitCode: 0 })
    )
    const [, failed, edit, again] = s.steps
    expect(failed.flags).toContainEqual({ id: 'retried-as', label: expect.any(String), provenance: 'heuristic', link: again.index })
    expect(again.flags).toContainEqual({ id: 'retry', label: expect.any(String), provenance: 'heuristic', link: failed.index })
    expect(flagIds(edit)).not.toContain('retry')
  })

  it('does not call two successful identical calls a retry', () => {
    const s = importLog(new LogBuilder().start().tool('a', 'view', { path: 'a.ts' }, { text: 'x' }).tool('b', 'view', { path: 'a.ts' }, { text: 'x' }))
    expect(s.steps.flatMap(flagIds)).not.toContain('retry')
  })

  it('treats a prompt right after an abort as a derived course correction and marks the interrupted tool', () => {
    const s = importLog(
      new LogBuilder()
        .start()
        .user('Rename everything')
        .turnStart()
        .toolStart('long', 'bash', { command: 'sleep 100' })
        .event('abort', { reason: 'user_initiated' })
        .user('Do it differently')
    )
    const stop = byTitle(s.steps, 'Stopped by the user')
    expect(stop).toMatchObject({ kind: 'input', op: 'interrupt' })
    expect(flagIds(byTitle(s.steps, 'sleep 100'))).toContain('interrupted')
    expect(byTitle(s.steps, 'Do it differently').flags).toContainEqual(expect.objectContaining({ id: 'course-correction', provenance: 'derived' }))
  })

  it('uses wording only as a heuristic and never on the first prompt', () => {
    const s = importLog(new LogBuilder().start().user('No thanks, start with the tests').turnStart().turnEnd().user('No, use the other approach'))
    const [, first, second] = s.steps.filter((x) => x.kind === 'prompt' || x.kind === 'other')
    expect(flagIds(first)).not.toContain('course-correction')
    expect(second.flags).toContainEqual(expect.objectContaining({ id: 'course-correction', provenance: 'heuristic' }))
  })

  it('records steering messages sent mid-turn as a recorded fact', () => {
    const s = importLog(new LogBuilder().start().user('Start').turnStart().user('Also add docs', { delivery: 'steering' }))
    expect(byTitle(s.steps, 'Also add docs').flags).toContainEqual(expect.objectContaining({ id: 'mid-turn', provenance: 'recorded' }))
  })

  it('flags bookkeeping tools as derived housekeeping', () => {
    const s = importLog(new LogBuilder().start().tool('h', 'report_intent', { intent: 'Exploring' }, { text: 'ok' }))
    expect(s.steps[1].flags).toContainEqual(expect.objectContaining({ id: 'housekeeping', provenance: 'derived' }))
  })
})

describe('quiet time', () => {
  it('calls an in-turn interval with no records quiet, and says it is not evidence of thought', () => {
    const s = importLog(new LogBuilder().start().user('go').turnStart().wait(120_000).assistant('Finished'))
    const quiet = s.steps.find((x) => x.kind === 'quiet')!
    expect(quiet).toMatchObject({ op: 'gap', title: expect.stringMatching(/^Quiet for 2 min/) })
    expect(quiet.flags).toEqual([expect.objectContaining({ id: 'quiet-gap', provenance: 'heuristic' })])
    expect(quiet.detail).toContain('not evidence of hidden thought')
    expect(quiet.t1 - quiet.t0).toBeGreaterThanOrEqual(120_000)
  })

  it('calls an interval between turns idle, as a derived fact', () => {
    const s = importLog(new LogBuilder().start().user('go').turnStart().assistant('ok').turnEnd().wait(300_000).user('next'))
    const idle = s.steps.find((x) => x.kind === 'quiet')!
    expect(idle).toMatchObject({ op: 'idle', title: expect.stringMatching(/^Idle for 5 min/) })
    expect(idle.flags).toEqual([expect.objectContaining({ id: 'idle-between-turns', provenance: 'derived' })])
  })

  it('does not claim idle time when the log never records turn boundaries', () => {
    const s = importLog(new LogBuilder().start().user('go').wait(300_000).assistant('ok'))
    const gap = s.steps.find((x) => x.kind === 'quiet')!
    expect(gap.op).toBe('gap')
    expect(gap.flags[0]).toMatchObject({ id: 'quiet-gap', provenance: 'heuristic' })
  })

  it('attributes a long wait to the running tool instead of calling it quiet', () => {
    const s = importLog(new LogBuilder().start().turnStart().toolStart('slow', 'bash', { command: 'make' }).toolDone('slow', { text: 'done' }, 240_000))
    expect(s.steps.some((x) => x.kind === 'quiet')).toBe(false)
    const slow = s.steps[1]
    expect(slow.t1 - slow.t0).toBe(240_000)
  })

  it('ignores gaps shorter than 45 seconds', () => {
    const s = importLog(new LogBuilder().start().turnStart().wait(30_000).assistant('ok'))
    expect(s.steps.some((x) => x.kind === 'quiet')).toBe(false)
  })

  it('adapts the threshold to a session that normally moves slowly', () => {
    const log = new LogBuilder().start().turnStart()
    for (let i = 0; i < 40; i++) log.event('session.info', { message: `note ${i}` }, 10_000)
    log.event('session.info', { message: 'after one minute' }, 60_000)
    log.event('session.info', { message: 'after two minutes' }, 120_000)
    const quiet = importLog(log).steps.filter((x) => x.kind === 'quiet')
    expect(quiet).toHaveLength(1)
    expect(quiet[0].t1 - quiet[0].t0).toBe(120_000)
  })
})

describe('untrusted and damaged input', () => {
  const ts = (ms: number): string => new Date(T0 + ms).toISOString()
  const rec = (type: string | undefined, data: unknown, ms: number): string => JSON.stringify({ ...(type ? { type } : {}), data, id: 'x', timestamp: ts(ms), parentId: null })

  it('survives a BOM, CRLF, blank lines, junk lines and a cut-off final record, and counts each', () => {
    const text = [
      `\uFEFF${rec('session.start', { sessionId: 's', context: { cwd: CWD } }, 0)}`,
      '{not json',
      '[1,2,3]',
      '"just a string"',
      rec(undefined, {}, 500),
      '',
      '   ',
      rec('user.message', { content: 'hi there' }, 1000),
      '{"type":"assistant.message","data":{"content":"cut'
    ].join('\r\n')
    const s = importBytes(new TextEncoder().encode(text))
    expect(s.report).toMatchObject({ lines: 9, blankLines: 2, records: 2, malformedLines: 5 })
    expect(s.report.recognizedTypes['session.start']).toBe(1)
    expect(s.steps.map((x) => x.title)).toEqual(['Session started', 'hi there'])
    const codes = Object.fromEntries(s.report.diagnostics.map((d) => [d.code, d]))
    expect(codes['json-parse-error']).toMatchObject({ severity: 'error', count: 1, line: 2 })
    expect(codes['not-an-object']).toMatchObject({ severity: 'warn', count: 2, line: 3 })
    expect(codes['missing-type']).toMatchObject({ severity: 'warn', count: 1, line: 5 })
    expect(codes['truncated-final-record']).toMatchObject({ severity: 'warn', count: 1, line: 9 })
  })

  it('reuses the previous time for a bad timestamp and clamps one that goes backwards', () => {
    const text = [rec('user.message', { content: 'one' }, 1000), JSON.stringify({ type: 'user.message', data: { content: 'two' }, timestamp: 'yesterday-ish' }), rec('user.message', { content: 'three' }, 0)].join('\n')
    const s = importBytes(new TextEncoder().encode(text))
    expect(s.steps.map((x) => x.t0)).toEqual([T0 + 1000, T0 + 1000, T0 + 1000])
    expect(s.report.diagnostics.map((d) => d.code).sort()).toEqual(['bad-timestamp', 'out-of-order'])
  })

  it('counts unknown event types without drawing them and still draws *.error records', () => {
    const s = importLog(new LogBuilder().start().event('totally.new_event', { a: 1 }).event('totally.new_event', {}).event('hook.end', {}).event('provider.failed', { message: 'It broke **badly**' }))
    expect(s.report.unknownTypes).toEqual({ 'totally.new_event': 2 })
    expect(s.report.diagnostics).toContainEqual(expect.objectContaining({ code: 'unknown-event-type', severity: 'info' }))
    expect(s.steps.map((x) => x.kind)).toEqual(['other', 'error'])
    expect(s.steps[1]).toMatchObject({ title: 'It broke badly', status: 'failed' })
  })

  it('reports an empty file instead of silently showing nothing', () => {
    const s = importBytes(new Uint8Array(0))
    expect(s.steps).toEqual([])
    expect(s.report.diagnostics.map((d) => d.code)).toEqual(['empty-file'])
  })

  it('stops drawing at the step limit and says so', () => {
    const log = new LogBuilder().start()
    for (let i = 0; i < 10; i++) log.tool(`t${i}`, 'view', { path: `f${i}.ts` }, { text: 'x' })
    const s = importLog(log, { maxSteps: 5 })
    expect(s.steps).toHaveLength(5)
    expect(s.report.diagnostics.map((d) => d.code)).toContain('step-limit')
  })

  it('never throws on arguments with unexpected shapes', () => {
    const log = new LogBuilder().start()
    log.toolStart('a', 'view', 'not an object' as never)
    log.toolStart('b', 'edit', { path: 42, old_str: { nested: true } })
    log.toolStart('c', 'bash', null as never)
    log.toolStart('d', 'ask_user', { message: 7, requestedSchema: 'nope' })
    log.toolStart('e', '', { path: ['x'] })
    log.event('tool.execution_start', { toolCallId: 5, toolName: { x: 1 }, arguments: [] })
    log.event('tool.execution_complete', { toolCallId: 'a', success: 'yes', result: 12, error: 'plain string' })
    log.event('user.message', { content: ['not', 'a', 'string'] })
    log.event('assistant.message', { content: { a: 1 } })
    log.event('session.start', 'not an object' as never)
    expect(() => importLog(log)).not.toThrow()
  })

  describe('records too large to read', () => {
    const big = (type: string, data: Record<string, unknown>, filler: number): string =>
      JSON.stringify({ type, data: { ...data, blob: 'x'.repeat(filler) }, id: 'big', timestamp: new Date(T0 + 5_000).toISOString(), parentId: null })

    it('takes only the type, call id, success flag and time, and flags the result', () => {
      const log = new LogBuilder().start().toolStart('img', 'image_generation', { prompt: 'a cat' })
      log.raw(big('tool.execution_complete', { toolCallId: 'img', success: true }, 4000))
      const s = importLog(log, { maxLineBytes: 512 })
      const step = s.steps[1]
      expect(step).toMatchObject({ status: 'ok', t1: T0 + 5_000 })
      expect(step.resultPreview).toContain('result not read')
      expect(step.flags).toContainEqual(expect.objectContaining({ id: 'oversize-result', provenance: 'derived' }))
      expect(s.report).toMatchObject({ oversizeRecords: 1, records: 3 })
      expect(s.report.diagnostics.map((d) => d.code)).toContain('oversize-record')
      expect(JSON.stringify(s)).not.toContain('xxxxxxxxxx')
    })

    it('reads a failure flag from the head of the record', () => {
      const log = new LogBuilder().start().toolStart('img', 'image_generation', {})
      log.raw(big('tool.execution_complete', { toolCallId: 'img', success: false }, 4000))
      expect(importLog(log, { maxLineBytes: 512 }).steps[1].status).toBe('failed')
    })

    it('counts oversize records of other types without drawing them', () => {
      const log = new LogBuilder().start()
      log.raw(big('session.binary_asset', { id: 'a' }, 4000))
      const s = importLog(log, { maxLineBytes: 512 })
      expect(s.steps).toHaveLength(1)
      expect(s.report.recognizedTypes['session.binary_asset']).toBe(1)
      expect(s.report.oversizeRecords).toBe(1)
    })

    it('counts an oversize line with no readable type as malformed', () => {
      const log = new LogBuilder().start()
      log.raw(`{"data":{"blob":"${'y'.repeat(4000)}"}}`)
      const s = importLog(log, { maxLineBytes: 512 })
      expect(s.report.malformedLines).toBe(1)
    })
  })
})

describe('other recorded events', () => {
  it('adds an ending step with the CLI’s own code-change tally and no file paths', () => {
    const s = importLog(
      new LogBuilder()
        .start()
        .event('session.shutdown', { accountingSnapshot: { codeChanges: { linesAdded: 12, linesRemoved: 3, filesModifiedCount: 2, filesModified: ['/Users/grace-hopper/a.ts'] } } })
    )
    const end = s.steps.find((x) => x.op === 'shutdown')!
    expect(end.title).toBe('Session ended')
    expect(end.detail).toBe('The CLI recorded code changes of +12 −3 across 2 files for this session.')
    expect(JSON.stringify(s)).not.toContain('grace-hopper')
    expect(s.meta.endedAt).toBe(T0 + 800)
  })

  it('summarises the fictional paths of a patch per file', () => {
    const patch = ['*** Begin Patch', '*** Update File: src/a.ts', '@@', '-old', '+new', '+more', '*** Add File: src/b.ts', '+one', '+two', '*** End Patch'].join('\n')
    const s = importLog(new LogBuilder().start(CWD).tool('p', 'apply_patch', { input: patch }, { text: 'ok' }))
    expect(s.steps[1]).toMatchObject({ kind: 'edit', op: 'patch', title: 'Patch 2 files', lines: { add: 4, del: 1 }, paths: ['src/a.ts', 'src/b.ts'] })
    expect(s.files.map((f) => [f.path, f.add, f.del])).toEqual([
      ['src/a.ts', 2, 1],
      ['src/b.ts', 2, 0]
    ])
  })

  it('aggregates per-file touches, counting failed edits as failures only and skipping directory listings', () => {
    const s = importLog(
      new LogBuilder()
        .start(CWD)
        .tool('1', 'view', { path: `${CWD}/src/a.ts` }, { text: 'x' })
        .tool('2', 'edit', { path: `${CWD}/src/a.ts`, old_str: 'a', new_str: 'b\nc' }, { text: 'ok' })
        .tool('3', 'edit', { path: `${CWD}/src/a.ts`, old_str: 'zzz', new_str: 'y' }, { error: 'no match' })
        .tool('4', 'create', { path: `${CWD}/src/new.md`, file_text: 'l1\nl2\nl3' }, { text: 'ok' })
        .tool('5', 'ls', { path: `${CWD}/src` }, { text: 'a.ts' })
        .tool('6', 'view', { path: '/Users/someone/notes.txt' }, { text: 'n' })
    )
    expect(s.files.map((f) => ({ path: f.path, reads: f.reads, edits: f.edits, failures: f.failures, add: f.add, del: f.del }))).toEqual([
      { path: '~/notes.txt', reads: 1, edits: 0, failures: 0, add: 0, del: 0 },
      { path: 'src/a.ts', reads: 1, edits: 1, failures: 1, add: 2, del: 1 },
      { path: 'src/new.md', reads: 0, edits: 1, failures: 0, add: 3, del: 0 }
    ])
  })

  it('builds a lower-case search haystack that includes failure wording', () => {
    const s = importLog(new LogBuilder().start(CWD).tool('1', 'edit', { path: `${CWD}/Src/Auth.TS`, old_str: 'a', new_str: 'b' }, { error: 'Nope' }))
    expect(s.steps[1].search).toBe(s.steps[1].search.toLowerCase())
    expect(s.steps[1].search).toContain('src/auth.ts')
    expect(s.steps[1].search).toContain('failed error')
  })
})

describe('chunking', () => {
  it('gives identical results however the bytes arrive', () => {
    const log = new LogBuilder()
      .start(CWD)
      .user('Fix it — é ✓')
      .turnStart()
      .tool('a', 'view', { path: `${CWD}/a.ts` }, { text: 'one' })
      .toolStart('q', 'ask_user', { message: 'Which?', requestedSchema: schema })
      .event('human_response.recorded', { toolCallId: 'q', response: { responseKind: 'accept', content: { choice: 'keep' } } }, 90_000)
      .toolDone('q', { text: 'ok' })
      .raw('{broken')
      .assistant('Done')
      .turnEnd()
      .wait(200_000)
      .user('Thanks')
    const bytes = new TextEncoder().encode(log.toString('\r\n'))
    const whole = stable(importBytes(bytes))
    let seed = 7
    const next = (): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff)
    for (let run = 0; run < 12; run++) {
      const importer = new SessionImporter({ source: { size: bytes.length } })
      const scratch = new Uint8Array(64)
      for (let at = 0; at < bytes.length; ) {
        const n = Math.min(bytes.length - at, 1 + (next() % 63))
        scratch.set(bytes.subarray(at, at + n))
        importer.push(scratch.subarray(0, n))
        scratch.fill(0x7f)
        at += n
      }
      expect(stable(importer.finish())).toEqual(whole)
    }
  })

  it('refuses more input after finish and returns the same result twice', () => {
    const importer = new SessionImporter()
    importer.push(new TextEncoder().encode('{"type":"session.info","data":{"message":"hi"},"timestamp":"2026-03-03T10:00:00Z"}\n'))
    const first = importer.finish()
    expect(importer.finish()).toBe(first)
    expect(() => importer.push(new Uint8Array(1))).toThrow()
  })
})
