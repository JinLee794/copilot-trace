import { describe, expect, it } from 'vitest'
import { buildDemoSession } from '@demo/buildDemo'
import { beatNotes, buildDialogue, cutAtWord, dialogueStops, lineAt, requestLine, sentenceExcerpt, type DialogueLine } from '@core/dialogue'
import { buildBeats } from '@core/review'
import { LogBuilder, importLog } from './helpers'

const CANARY = ['CANARY-REASONING-TEXT', 'CANARY-OPAQUE-BLOB', 'CANARY-ENCRYPTED']

/** Reasoning fields as the real logs carry them on assistant messages. None of them may ever reach a line. */
const reasoning = { reasoningText: `${CANARY[0]} I should look at the token code.`, reasoningOpaque: CANARY[1], encryptedContent: CANARY[2] }

const lines = (log: LogBuilder): DialogueLine[] => buildDialogue(importLog(log).steps)
const said = (all: DialogueLine[]): string[] => all.filter((l) => l.speaker === 'copilot').map((l) => l.excerpt)

describe('dialogue from recorded event shapes', () => {
  it('speaks the kickoff and the first public reply, never reasoning fields', () => {
    const log = new LogBuilder()
      .start()
      .user('Make the session refresh itself before it expires.')
      .turnStart()
      .assistant('', { ...reasoning, toolRequests: [{ toolCallId: 'r1', name: 'grep', intentionSummary: 'CANARY-INTENTION' }] })
      .assistant("I'll start by finding where sessions get their expiry. Then I'll read the token code.", { ...reasoning, phase: 'commentary' })
      .tool('r1', 'grep', { pattern: 'expiresAt' }, { text: 'src/auth/session.ts:6' })
    const session = importLog(log)
    const all = buildDialogue(session.steps)

    expect(all.map((l) => [l.kind, l.speaker])).toEqual([
      ['kickoff', 'user'],
      ['said', 'copilot']
    ])
    expect(all[0]).toMatchObject({ excerpt: 'Make the session refresh itself before it expires.', truncated: false, from: 0 })
    expect(all[1]).toMatchObject({ moment: 'reply', momentText: 'First message after the request' })
    expect(all[1].excerpt).toBe("I'll start by finding where sessions get their expiry. Then I'll read the token code.")
    const reply = session.steps[all[1].step]
    expect(reply.phase).toBe('commentary')
    const shown = JSON.stringify({ all, steps: session.steps })
    for (const canary of [...CANARY, 'CANARY-INTENTION']) expect(shown).not.toContain(canary)
  })

  it('labels a message from another session and skips injected empty messages', () => {
    const all = lines(
      new LogBuilder()
        .start()
        .user('', { source: 'memory' })
        .user('Please review the cache layer and report back.', { source: 'agent-1234abcd' })
        .assistant('Reading the cache module first.')
    )
    expect(all[0]).toMatchObject({ kind: 'kickoff', speaker: 'session', text: 'Please review the cache layer and report back.' })
    expect(all).toHaveLength(2)
  })

  it('does not speak a continuation chunk, only the start of a message', () => {
    const log = new LogBuilder()
      .start()
      .user('Fix the build.')
      .turnStart()
      .tool('a', 'view', { path: '/workspace/acme-portal/src/a.ts' })
      .tool('b', 'view', { path: '/workspace/acme-portal/src/b.ts' })
      .tool('c', 'bash', { command: 'npm run build' }, { error: 'Build failed', exitCode: 1 })
      .assistant('the rest of an earlier message continues here.', { chunkIndex: 1, chunkCount: 2 })
    const session = importLog(log)
    expect(session.steps.find((s) => s.kind === 'reply')?.continued).toBe(true)
    expect(said(buildDialogue(session.steps))).toEqual([])
  })

  it('uses report_intent text when the log has it', () => {
    const all = lines(new LogBuilder().start().user('Tidy the docs.').turnStart().tool('i', 'report_intent', { intent: 'Tidying the docs' }).tool('v', 'view', { path: '/workspace/acme-portal/docs/a.md' }))
    expect(all[1]).toMatchObject({ kind: 'intent', speaker: 'copilot', excerpt: 'Tidying the docs', moment: 'reply' })
  })
})

describe('dialogue rate limits', () => {
  const view = (log: LogBuilder, id: string, file: string): LogBuilder => log.tool(id, 'view', { path: `/workspace/acme-portal/${file}` })

  it('keeps one line per gap between work steps and drops repeats', () => {
    let log = new LogBuilder().start().user('Fix the login bug.').turnStart()
    log = log.assistant('Looking at the login code first.').assistant('Still looking at the login code.').assistant('And a third note.')
    log = view(log, 'v1', 'src/auth/login.ts').tool('f1', 'bash', { command: 'npm test' }, { error: 'Tests failed', exitCode: 1 })
    log = view(log, 'v2', 'src/auth/token.ts')
    log = log.tool('f2', 'bash', { command: 'npm test' }, { error: 'Tests failed again', exitCode: 1 })
    log = log.assistant('The test fails because the token is stale.').assistant('Another thought in the same gap.')
    log = view(log, 'v3', 'src/auth/token.ts').tool('f3', 'bash', { command: 'npm test' }, { error: 'Still failing', exitCode: 1 })
    log = log.assistant('The test fails because the token is stale.')
    expect(said(lines(log))).toEqual(['Looking at the login code first.', 'The test fails because the token is stale.'])
  })

  it('waits longer before a new area or activity than after a failure', () => {
    let log = new LogBuilder().start().user('Add a refresh timer.').turnStart().assistant('Reading the session code.')
    log = view(log, 'v1', 'src/auth/session.ts')
    log = log.assistant('Now editing the docs.').tool('e1', 'edit', { path: '/workspace/acme-portal/docs/auth.md', old_str: 'a', new_str: 'b' })
    for (const n of [2, 3, 4]) log = view(log, `v${n}`, `src/auth/f${n}.ts`)
    log = log.assistant('Next, the API client.').tool('e2', 'edit', { path: '/workspace/acme-portal/src/api/client.ts', old_str: 'a', new_str: 'b' })
    const all = lines(log)
    expect(said(all)).toEqual(['Reading the session code.', 'Next, the API client.'])
    expect(all.at(-1)).toMatchObject({ moment: 'new-area', momentText: 'Before the first edit in src/api' })
  })

  it('shows nothing where nothing public was said', () => {
    let log = new LogBuilder().start().user('Run the tests.').turnStart()
    for (const n of [1, 2, 3, 4, 5, 6]) log = view(log, `v${n}`, `src/f${n}.ts`)
    const all = lines(log)
    expect(all).toHaveLength(1)
    expect(lineAt(all, all[0].until)).toBeNull()
  })
})

describe('excerpts', () => {
  it('never cuts inside a word', () => {
    expect(cutAtWord('alpha beta gamma delta', 13)).toBe('alpha beta…')
    expect(cutAtWord('alpha, beta gamma', 8)).toBe('alpha…')
    expect(cutAtWord('a-very-long-token-without-spaces and more', 10)).toBe('a-very-long-token-without-spaces…')
    expect(cutAtWord('short', 10)).toBe('short')
  })

  it('takes whole sentences of prose, skipping code and markdown marks', () => {
    const text = '```ts\nconst x = 1\n```\n\n**Found it.** The `expiresAt` check runs after the request. This third sentence makes it too long to keep.'
    expect(sentenceExcerpt(text, 70)).toEqual({ excerpt: 'Found it. The expiresAt check runs after the request.', truncated: true })
    expect(sentenceExcerpt('One sentence only.', 70)).toEqual({ excerpt: 'One sentence only.', truncated: false })
    const long = sentenceExcerpt('word '.repeat(60).trim(), 40)
    expect(long.excerpt.endsWith('word…')).toBe(true)
    expect(long.excerpt.length).toBeLessThanOrEqual(41)
  })
})

describe('dialogue on the demo session', () => {
  const session = buildDemoSession()
  const all = buildDialogue(session.steps)
  const { beats } = buildBeats(session.steps)

  it('has a kickoff, a later request and labelled Copilot lines quoted from their own messages', () => {
    expect(all[0]).toMatchObject({ kind: 'kickoff', speaker: 'user', from: 0, truncated: true })
    expect(all.some((l) => l.kind === 'request')).toBe(true)
    const copilot = all.filter((l) => l.speaker === 'copilot')
    expect(copilot.length).toBeGreaterThanOrEqual(4)
    for (const line of copilot) {
      expect(line.moment && line.momentText).toBeTruthy()
      const source = (session.steps[line.step].detail ?? '').replace(/[`*_~]/g, '').replace(/\s+/g, ' ')
      expect(source).toContain(line.excerpt.replace(/…$/, ''))
    }
    for (let k = 1; k < all.length; k++) expect(all[k].from).toBeGreaterThanOrEqual(all[k - 1].until)
    const question = session.steps.findIndex((s) => s.kind === 'input' && s.op === 'question')
    expect(question).toBeGreaterThan(0)
    expect(lineAt(all, question)).toBeNull()
  })

  it('finds the line at each step and stops where a line begins', () => {
    const order = session.steps.map((s) => s.index)
    for (const line of all) {
      expect(lineAt(all, line.step)).toBe(line)
      expect(lineAt(all, line.until - 1)).toBe(line)
    }
    const stops = dialogueStops(all, order)
    expect(stops.has(0)).toBe(false)
    expect([...stops].sort((a, b) => a - b)).toEqual(all.filter((l) => l.from === l.step).map((l) => order.indexOf(l.step)))
    const sparse = order.filter((i) => !all.some((l) => l.step === i))
    for (const p of dialogueStops(all, sparse)) expect(lineAt(all, sparse[p])).not.toBeNull()
  })

  it('attaches Copilot notes to the beat they introduce and requests to their beats', () => {
    const notes = beatNotes(all, beats)
    expect(notes.size).toBeGreaterThanOrEqual(3)
    for (const [b, line] of notes) {
      expect(line.speaker).toBe('copilot')
      expect(beats[b].kind).not.toBe('request')
      if (line.moment === 'closing') expect(beats[b].steps[0]).toBeLessThan(line.step)
      else expect(beats[b].steps[0]).toBeGreaterThan(line.step)
    }
    const requests = beats.filter((b) => b.kind === 'request')
    expect(requests.map((b) => requestLine(all, b)?.kind)).toEqual(['kickoff', 'request'])
  })
})
