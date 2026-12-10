// Tests for the pure modules behind the scene: filters, layout, timeline axis, playback, tree and evidence.
import { describe, expect, it } from 'vitest'
import { buildEvidence, EVIDENCE_MAX_BYTES, EVIDENCE_MAX_CHARS } from '@core/evidence'
import { defaultFilters, facets, positionAtOrAfter, visibleIndices, type FilterState } from '@core/filters'
import { buildLayout, LANE_PITCH, LANE_RISE, MAX_DIR_LANES } from '@core/layout'
import { advance, dwellFor, findStep, initialPlayState, MAX_DWELL_MS, MIN_DWELL_MS, pause, play, seek, stepBy, trackOf, type PlayState } from '@core/playback'
import { buildAxis, gapWidth, positionAtAxis, spanWidth, trackOf as timelineTrack } from '@core/timeline'
import { buildTree, defaultExpanded, flattenTree } from '@core/tree'
import type { TraceStep } from '@core/types'
import { importLog, LogBuilder } from './helpers'

/** A small realistic session: reads, an edit, a failing test run, a question, a retry and a skill. */
function sampleSteps(): TraceStep[] {
  const log = new LogBuilder().start().turnStart()
  log.user('Fix the session refresh bug')
  log.tool('c1', 'view', { path: '/workspace/acme-portal/src/auth/session.ts' }, { text: 'x' })
  log.tool('c2', 'view', { path: '/workspace/acme-portal/src/api/client.ts' }, { text: 'x' })
  log.tool('c3', 'edit', { path: '/workspace/acme-portal/src/auth/session.ts', old_str: 'a', new_str: 'b' }, { text: 'ok' })
  log.tool('c4', 'bash', { command: 'npm test', description: 'Run tests' }, { success: false, exitCode: 1, error: 'tests failed' })
  log.toolStart('c5', 'ask_user', { message: 'Keep the timeout?', requestedSchema: { properties: { choice: { oneOf: [{ const: 'keep', title: 'Keep 30 minutes' }, { const: 'change', title: 'Change it' }] } } } })
  log.event('human_response.recorded', { toolCallId: 'c5', response: { responseKind: 'accept', content: { choice: 'keep' } } })
  log.toolDone('c5', { text: 'answered' })
  log.tool('c6', 'edit', { path: '/workspace/acme-portal/tests/auth.test.ts', old_str: 'a', new_str: 'b' }, { text: 'ok' })
  log.tool('c7', 'bash', { command: 'npm test' }, { text: 'pass', exitCode: 0 })
  log.assistant('All done.')
  log.turnEnd()
  return importLog(log, { cwd: '/workspace/acme-portal' }).steps
}

const all = (steps: TraceStep[]): number[] => steps.map((_, i) => i)

describe('filters', () => {
  it('hides replies by default and shows them when the chip is on', () => {
    const steps = sampleSteps()
    const base = visibleIndices(steps, defaultFilters())
    expect(base.every((i) => steps[i].kind !== 'reply')).toBe(true)
    const f: FilterState = { ...defaultFilters(), chips: { ...defaultFilters().chips, reply: true } }
    expect(visibleIndices(steps, f).some((i) => steps[i].kind === 'reply')).toBe(true)
  })

  it('failed-only keeps exactly the failed steps', () => {
    const steps = sampleSteps()
    const idx = visibleIndices(steps, { ...defaultFilters(), failedOnly: true })
    expect(idx.length).toBeGreaterThan(0)
    expect(idx.every((i) => steps[i].status === 'failed')).toBe(true)
    expect(idx.length).toBe(steps.filter((s) => s.status === 'failed' && s.kind !== 'reply').length)
  })

  it('extension filter narrows file steps to the chosen extensions and leaves steps without one alone', () => {
    const log = new LogBuilder().start()
    log.tool('a', 'view', { path: '/workspace/acme-portal/src/a.ts' }, { text: 'x' })
    log.tool('b', 'view', { path: '/workspace/acme-portal/README.md' }, { text: 'x' })
    log.tool('c', 'bash', { command: 'npm test' }, { text: 'ok', exitCode: 0 })
    const steps = importLog(log, { cwd: '/workspace/acme-portal' }).steps
    expect(steps.some((s) => s.ext === 'md')).toBe(true)
    const kept = visibleIndices(steps, { ...defaultFilters(), exts: ['ts'] }).map((i) => steps[i])
    expect(kept.some((s) => s.ext === 'ts')).toBe(true)
    expect(kept.some((s) => s.ext === 'md')).toBe(false)
    expect(kept.some((s) => s.kind === 'command')).toBe(true)
    expect(visibleIndices(steps, { ...defaultFilters(), exts: ['md', 'ts'] }).map((i) => steps[i].ext).filter(Boolean)).toEqual(expect.arrayContaining(['ts', 'md']))
  })

  it('search requires every token to match', () => {
    const steps = sampleSteps()
    expect(visibleIndices(steps, { ...defaultFilters(), query: 'session.ts' }).length).toBeGreaterThan(0)
    expect(visibleIndices(steps, { ...defaultFilters(), query: 'session.ts zzzznotthere' })).toEqual([])
    expect(visibleIndices(steps, { ...defaultFilters(), query: '  SESSION.TS ' }).length).toBeGreaterThan(0)
  })

  it('counts facets over the whole session', () => {
    const steps = sampleSteps()
    const f = facets(steps)
    expect(f.chips.edit).toBe(2)
    expect(f.chips.read).toBe(2)
    expect(f.chips.command).toBe(2)
    expect(f.chips.input).toBe(1)
    expect(f.failed).toBeGreaterThanOrEqual(1)
    expect(f.exts[0].count).toBeGreaterThanOrEqual(f.exts[f.exts.length - 1].count)
  })

  it('finds the nearest visible position at or after a step index', () => {
    const order = [2, 5, 9]
    expect(positionAtOrAfter(order, 0)).toBe(0)
    expect(positionAtOrAfter(order, 5)).toBe(1)
    expect(positionAtOrAfter(order, 6)).toBe(2)
    expect(positionAtOrAfter(order, 99)).toBe(2)
    expect(positionAtOrAfter([], 3)).toBe(0)
  })
})

describe('layout', () => {
  it('puts file steps in directory lanes and everything else in the front lane', () => {
    const steps = sampleSteps()
    const order = all(steps)
    const layout = buildLayout(steps, order)
    expect(layout.lanes[0]).toMatchObject({ id: 'session', z: 0 })
    order.forEach((stepIdx, pos) => {
      const s = steps[stepIdx]
      const lane = layout.lanes[layout.lane[pos]]
      if (s.kind === 'read' || s.kind === 'edit') expect(lane.kind).not.toBe('session')
      else expect(lane.kind).toBe('session')
    })
    const labels = layout.lanes.map((l) => l.label)
    expect(labels).toContain('src/auth')
    expect(labels).toContain('src/api')
    expect(labels).toContain('tests')
  })

  it('x never decreases and lanes recede in depth', () => {
    const steps = sampleSteps()
    const layout = buildLayout(steps, all(steps))
    for (let i = 1; i < layout.x.length; i++) expect(layout.x[i]).toBeGreaterThan(layout.x[i - 1])
    layout.lanes.forEach((lane, i) => {
      expect(lane.z).toBeCloseTo(-i * LANE_PITCH)
      if (i > 0) expect(lane.y).toBeGreaterThan(layout.lanes[i - 1].y)
    })
    expect(layout.maxX).toBe(layout.x[layout.x.length - 1])
  })

  it('groups nearby steps of a lane into islands and bridges only the splits of one run', () => {
    const steps = sampleSteps()
    const order = all(steps)
    const layout = buildLayout(steps, order)
    expect(layout.islands.length).toBeGreaterThan(0)
    layout.islands.forEach((island, id) => {
      if (id > 0) expect(island.from).toBeGreaterThan(layout.islands[id - 1].from)
      for (let pos = island.from; pos <= island.to; pos++) {
        if (layout.island[pos] !== id) continue
        expect(layout.lane[pos]).toBe(island.lane)
        expect(layout.y[pos]).toBeCloseTo(island.y, 5)
        expect(layout.x[pos]).toBeGreaterThan(island.x0)
        expect(layout.x[pos]).toBeLessThan(island.x1)
      }
      expect(layout.island[island.from]).toBe(id)
      expect(layout.island[island.to]).toBe(id)
      // Islands never claim a different height means anything: they stay within the lane's own terrace band.
      expect(island.y).toBeGreaterThanOrEqual(layout.lanes[island.lane].y)
      expect(island.y).toBeLessThan(layout.lanes[island.lane].y + LANE_RISE)
      if (island.bridgeTo >= 0) {
        const after = layout.islands[island.bridgeTo]
        expect(after.lane).toBe(island.lane)
        expect(after.x0).toBeGreaterThan(island.x1)
        expect(after.y).not.toBe(island.y)
        for (let pos = island.to + 1; pos < after.from; pos++) expect(layout.lane[pos]).not.toBe(island.lane)
      }
    })
    for (let pos = 0; pos < order.length; pos++) expect(layout.island[pos]).toBeGreaterThanOrEqual(0)
    // Islands of one lane never overlap.
    layout.lanes.forEach((_, lane) => {
      const own = layout.islands.filter((island) => island.lane === lane)
      for (let k = 1; k < own.length; k++) expect(own[k].x0).toBeGreaterThan(own[k - 1].x1)
    })
  })

  it('caps directory lanes and groups the rest', () => {
    const log = new LogBuilder().start()
    for (let i = 0; i < 12; i++) log.tool(`c${i}`, 'view', { path: `/workspace/acme-portal/pkg${i}/file.ts` }, { text: 'x' })
    const steps = importLog(log, { cwd: '/workspace/acme-portal' }).steps
    const layout = buildLayout(steps, all(steps))
    expect(layout.lanes.filter((l) => l.kind === 'dir').length).toBe(MAX_DIR_LANES)
    expect(layout.lanes[layout.lanes.length - 1]).toMatchObject({ kind: 'other', label: 'other folders' })
    expect(layout.lanes.reduce((n, l) => n + l.count, 0)).toBe(steps.length)
  })

  it('handles an empty selection', () => {
    const layout = buildLayout([], [])
    expect(layout.order).toEqual([])
    expect(layout.maxX).toBe(0)
    expect(layout.lanes).toHaveLength(1)
  })

  it('lays out only the visible subset', () => {
    const steps = sampleSteps()
    const order = visibleIndices(steps, { ...defaultFilters(), failedOnly: true })
    const layout = buildLayout(steps, order)
    expect(layout.order).toEqual(order)
    expect(layout.x.length).toBe(order.length)
  })
})

describe('timeline axis', () => {
  it('is monotone, draws a long silence as one capped tile, and marks it as a break when that tile is hidden', () => {
    const log = new LogBuilder().start()
    log.tool('a', 'view', { path: '/workspace/acme-portal/a.ts' }, { text: 'x' })
    log.wait(10 * 60_000)
    log.tool('b', 'view', { path: '/workspace/acme-portal/b.ts' }, { text: 'x' })
    const steps = importLog(log, { cwd: '/workspace/acme-portal' }).steps
    const quietIdx = steps.findIndex((s) => s.kind === 'quiet')
    expect(quietIdx).toBeGreaterThan(0)

    const shown = buildAxis(steps, visibleIndices(steps, defaultFilters()))
    for (let i = 1; i < shown.left.length; i++) expect(shown.left[i]).toBeGreaterThan(shown.left[i - 1])
    expect(shown.breaks).toEqual([])
    expect(shown.width[quietIdx]).toBeCloseTo(spanWidth(10 * 60_000))
    expect(shown.width[quietIdx]).toBeLessThanOrEqual(4.5)

    const hidden = visibleIndices(steps, { ...defaultFilters(), showQuiet: false })
    const axis = buildAxis(steps, hidden)
    expect(axis.breaks).toHaveLength(1)
    expect(axis.breaks[0].ms).toBeGreaterThan(9 * 60_000)
    expect(axis.total).toBeCloseTo(axis.left[axis.left.length - 1] + axis.width[axis.width.length - 1])
    expect(axis.total).toBeLessThan(shown.total)
  })

  it('a ten-minute silence takes about as much room as one break marker, not ten minutes', () => {
    expect(gapWidth(10 * 60_000)).toBe(gapWidth(60_000))
    expect(gapWidth(0)).toBe(0)
    expect(gapWidth(500)).toBeLessThan(gapWidth(10_000))
  })

  it('span width grows with duration but is capped', () => {
    expect(spanWidth(0)).toBe(1)
    expect(spanWidth(10_000)).toBeGreaterThan(spanWidth(1_000))
    expect(spanWidth(24 * 3_600_000)).toBeLessThanOrEqual(4.5)
  })

  it('maps an axis coordinate back to a position', () => {
    const steps = sampleSteps()
    const axis = buildAxis(steps, all(steps))
    for (let p = 0; p < steps.length; p++) expect(positionAtAxis(axis, axis.left[p] + axis.width[p] / 2)).toBe(p)
    expect(positionAtAxis(axis, -5)).toBe(0)
    expect(positionAtAxis(axis, 1e9)).toBe(steps.length - 1)
  })

  it('assigns each step to a track', () => {
    const steps = sampleSteps()
    const edit = steps.find((s) => s.kind === 'edit')!
    const cmd = steps.find((s) => s.kind === 'command')!
    const ask = steps.find((s) => s.op === 'question')!
    expect(timelineTrack(edit)).toBe('files')
    expect(timelineTrack(cmd)).toBe('tools')
    expect(timelineTrack(ask)).toBe('input')
  })
})

describe('playback', () => {
  const flat = (length: number, stops: number[] = [], dwell = 1000) => ({ length, dwell: () => dwell, stop: (p: number) => stops.includes(p) })
  const playing = (over: Partial<PlayState> = {}): PlayState => ({ u: 0, playing: true, speed: 1, ...over })

  it('moves at one step per dwell at 1x and scales with speed', () => {
    expect(advance(playing(), 500, flat(5)).u).toBeCloseTo(0.5)
    expect(advance(playing({ speed: 4 }), 500, flat(5)).u).toBeCloseTo(2)
    expect(advance(playing({ speed: 0.5 }), 500, flat(5)).u).toBeCloseTo(0.25)
  })

  it('returns the same object while paused or when no time passes', () => {
    const paused = { u: 1, playing: false, speed: 1 }
    expect(advance(paused, 100, flat(5))).toBe(paused)
    const live = playing()
    expect(advance(live, 0, flat(5))).toBe(live)
  })

  it('stops exactly on a recorded question, then passes it when resumed', () => {
    const track = flat(6, [3])
    const hit = advance(playing(), 10_000, track)
    expect(hit).toMatchObject({ u: 3, playing: false })
    const resumed = advance(play(hit, 6), 1500, track)
    expect(resumed.u).toBeCloseTo(4.5)
    expect(resumed.playing).toBe(true)
  })

  it('stops at the end and restarts from the start when played again', () => {
    const end = advance(playing(), 60_000, flat(4))
    expect(end).toMatchObject({ u: 3, playing: false })
    expect(play(end, 4).u).toBe(0)
    expect(play(end, 4).playing).toBe(true)
  })

  it('does nothing for sessions with fewer than two steps', () => {
    const s = playing()
    expect(advance(s, 1000, flat(1))).toBe(s)
    expect(play(initialPlayState(), 1).playing).toBe(false)
  })

  it('seeks, steps and clamps', () => {
    const s = initialPlayState()
    expect(seek(s, 99, 5).u).toBe(4)
    expect(seek(s, -3, 5).u).toBe(0)
    expect(seek(s, Number.NaN, 5).u).toBe(0)
    expect(stepBy({ ...s, u: 2.4, playing: true }, 1, 5)).toMatchObject({ u: 3, playing: false })
    expect(stepBy(s, -1, 5).u).toBe(0)
    expect(pause(playing()).playing).toBe(false)
  })

  it('steps from the step the timeline shows, even when paused past halfway to the next one', () => {
    const midFlight = { ...initialPlayState(), u: 2.7 }
    expect(stepBy(midFlight, 1, 6).u).toBe(3)
    expect(stepBy(midFlight, -1, 6).u).toBe(1)
    expect(stepBy({ ...midFlight, u: 2.9999999 }, 1, 6).u).toBe(4)
  })

  it('crosses many short dwells in one tick without skipping a stop', () => {
    const track = flat(50, [7], 40)
    const hit = advance(playing({ speed: 8 }), 5_000, track)
    expect(hit.u).toBe(7)
    expect(hit.playing).toBe(false)
  })

  it('paces real steps within the dwell bounds and stops on questions from a real import', () => {
    const steps = sampleSteps()
    for (const s of steps) {
      const d = dwellFor(s)
      expect(d).toBeGreaterThanOrEqual(MIN_DWELL_MS)
      expect(d).toBeLessThanOrEqual(MAX_DWELL_MS)
    }
    const order = all(steps)
    const track = trackOf(steps, order)
    const questionPos = steps.findIndex((s) => s.op === 'question')
    expect(track.stop(questionPos)).toBe(true)
    const hit = advance(playing({ speed: 8 }), 600_000, track)
    expect(hit.u).toBe(questionPos)
  })

  it('finds the next and previous matching step', () => {
    const steps = sampleSteps()
    const order = all(steps)
    const next = findStep(order, steps, 0, 1, (s) => s.status === 'failed')
    expect(next).toBeGreaterThan(0)
    expect(steps[order[next]].status).toBe('failed')
    expect(findStep(order, steps, next, -1, (s) => s.status === 'failed')).toBe(-1)
    expect(findStep(order, steps, 0, -1, () => true)).toBe(-1)
  })
})

describe('file tree', () => {
  const files = [
    { path: 'src/auth/session.ts', dir: 'src/auth', base: 'session.ts', ext: 'ts', reads: 2, edits: 1, failures: 0, firstStep: 1, lastStep: 5, add: 3, del: 1 },
    { path: 'src/auth/types.ts', dir: 'src/auth', base: 'types.ts', ext: 'ts', reads: 1, edits: 0, failures: 0, firstStep: 2, lastStep: 2, add: 0, del: 0 },
    { path: 'tests/auth.test.ts', dir: 'tests', base: 'auth.test.ts', ext: 'ts', reads: 0, edits: 1, failures: 1, firstStep: 6, lastStep: 6, add: 4, del: 0 },
    { path: '~/notes/todo.md', dir: '~/notes', base: 'todo.md', ext: 'md', reads: 1, edits: 0, failures: 0, firstStep: 7, lastStep: 7, add: 0, del: 0 }
  ]

  it('groups files by folder, folds single-child chains, aggregates counts and lists outside-project paths last', () => {
    const roots = buildTree(files)
    expect(roots.map((r) => r.name)).toEqual(['src/auth', 'tests', '~/notes'])
    const auth = roots[0]
    expect(auth.reads).toBe(3)
    expect(auth.edits).toBe(1)
    expect(auth.children.map((c) => c.name)).toEqual(['session.ts', 'types.ts'])
    expect(auth.children[0]).toMatchObject({ path: 'src/auth/session.ts', ext: 'ts', kind: 'file' })
    expect(roots[1].failures).toBe(1)
  })

  it('joins absolute paths without doubling the slash', () => {
    const abs = [{ ...files[0], path: '/opt/tools/bin/run.sh', dir: '/opt/tools/bin', base: 'run.sh', ext: 'sh' }]
    const roots = buildTree(abs)
    expect(roots).toHaveLength(1)
    expect(roots[0].name).toBe('/opt/tools/bin')
    expect(roots[0].name).not.toContain('//')
    expect(roots[0].children[0].path).toBe('/opt/tools/bin/run.sh')
  })

  it('flattens only expanded folders', () => {
    const roots = buildTree(files)
    expect(flattenTree(roots, new Set()).map((r) => r.node.name)).toEqual(['src/auth', 'tests', '~/notes'])
    const open = flattenTree(roots, defaultExpanded(roots))
    expect(open.map((r) => r.node.name)).toContain('session.ts')
    expect(open.find((r) => r.node.name === 'session.ts')?.depth).toBe(1)
  })

  it('does not throw on an empty list', () => {
    expect(buildTree([])).toEqual([])
    expect(flattenTree([], new Set())).toEqual([])
  })
})

describe('evidence', () => {
  const enc = (s: string): Uint8Array => new TextEncoder().encode(s)
  const ref = (length: number) => ({ line: 4, offset: 100, length })

  it('pretty-prints a sanitised record and reports what was redacted', () => {
    const line = JSON.stringify({ type: 'tool.execution_start', timestamp: '2026-03-03T10:00:00.000Z', data: { toolName: 'bash', arguments: { command: `echo ghp_${'a'.repeat(36)} /Users/ada/x` } } })
    const ev = buildEvidence({ ref: ref(line.length), bytes: enc(line) })
    expect(ev.type).toBe('tool.execution_start')
    expect(ev.timestamp).toBe('2026-03-03T10:00:00.000Z')
    expect(ev.json).toContain('\n  "type"')
    expect(ev.json).not.toContain('ghp_')
    expect(ev.json).not.toContain('/Users/ada')
    expect(ev.redactions.secrets).toBe(1)
    expect(ev.error).toBeUndefined()
  })

  it('never shows reasoning, even from a record that merely carries the field', () => {
    const line = JSON.stringify({ type: 'assistant.message', timestamp: '2026-03-03T10:00:00.000Z', data: { content: 'hello', reasoningText: 'CANARY-THOUGHT', reasoningOpaque: 'CANARY-OPAQUE' } })
    const ev = buildEvidence({ ref: ref(line.length), bytes: enc(line) })
    expect(ev.json).not.toContain('CANARY')
    expect(ev.json).toContain('hello')
    expect(ev.redactions.reasoning).toBe(2)
  })

  it('shows a damaged line as plain text, with an error and the same safeguards', () => {
    const text = `{"type":"assistant.message","data":{"content":"x","reasoningText":"CANARY-BROKEN token=abcdefghijklmnop`
    const ev = buildEvidence({ ref: ref(text.length), bytes: enc(text) })
    expect(ev.error).toMatch(/not valid JSON/)
    expect(ev.json).not.toContain('CANARY')
    expect(ev.json).toContain('withheld')
  })

  it('withholds an array-valued reasoning field in a damaged line', () => {
    const text = `{"type":"assistant.message","data":{"reasoningBlocks":[{"text":"CANARY-ARR"},{"text":"more"}], "content": "tail"`
    const ev = buildEvidence({ ref: ref(text.length), bytes: enc(text) })
    expect(ev.json).not.toContain('CANARY')
  })

  it('strips a byte order mark', () => {
    const ev = buildEvidence({ ref: ref(30), bytes: enc('\ufeff{"type":"abort","data":{}}') })
    expect(ev.error).toBeUndefined()
    expect(ev.type).toBe('abort')
  })

  it('clips very large pretty-printed output and says so', () => {
    const prose = (i: number): string => `entry ${i}: ` + 'alpha beta gamma delta '.repeat(150)
    const line = JSON.stringify({ type: 'x', data: Object.fromEntries(Array.from({ length: 59 }, (_, i) => [`k${i}`, prose(i)])) })
    const ev = buildEvidence({ ref: ref(line.length), bytes: enc(line) })
    expect(ev.json.length).toBe(EVIDENCE_MAX_CHARS)
    expect(ev.note).toMatch(/first 60,000 are shown/)
    expect(ev.redactions.truncated).toBeGreaterThan(0)
  })

  it('omits base64-looking blobs instead of showing them', () => {
    const blob = 'iVBORw0KGgo'.repeat(200)
    const line = JSON.stringify({ type: 'tool.execution_complete', data: { result: { content: blob } } })
    const ev = buildEvidence({ ref: ref(line.length), bytes: enc(line) })
    expect(ev.json).not.toContain('iVBORw0KGgo')
    expect(ev.json).toMatch(/binary-looking data omitted/)
    expect(ev.redactions.binary).toBe(1)
  })

  it('reads only the type, id and time of an oversize record and does not load the body', () => {
    const head = enc('{"type":"tool.execution_complete","data":{"toolCallId":"call_9","success":true,"result":{"content":"AAAA')
    const tail = enc('BBBB"}},"id":"e1","timestamp":"2026-03-03T10:05:00.000Z","parentId":null}')
    const ev = buildEvidence({ ref: ref(EVIDENCE_MAX_BYTES + 500), head, tail })
    expect(JSON.parse(ev.json)).toEqual({ type: 'tool.execution_complete', toolCallId: 'call_9', success: true, timestamp: '2026-03-03T10:05:00.000Z' })
    expect(ev.note).toMatch(/not loaded/)
    expect(ev.json).not.toContain('AAAA')
  })

  it('passes the source-changed marker through', () => {
    const ev = buildEvidence({ ref: ref(2), bytes: enc('{}'), sourceChanged: true })
    expect(ev.sourceChanged).toBe(true)
    expect(buildEvidence({ ref: ref(2), bytes: enc('{}') }).sourceChanged).toBeUndefined()
  })
})
