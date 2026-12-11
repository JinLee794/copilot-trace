// Tests for timeline grouping, collapsing a group on the axis, and binning narrow steps into pixel columns.
import { describe, expect, it } from 'vitest'
import { defaultFilters, visibleIndices } from '@core/filters'
import { buildGroups, groupIndexAt, nextGroupMode, SESSION_IDLE_MS, type GroupMode, type StepGroup } from '@core/groups'
import { axisSpan, binColumns, buildAxis, collapseAxis, COLLAPSED_WIDTH, positionAtAxis, TRACKS, trackOf } from '@core/timeline'
import type { TraceStep } from '@core/types'
import { importLog, LogBuilder } from './helpers'

const CWD = '/workspace/acme-portal'
const file = (name: string): Record<string, unknown> => ({ path: `${CWD}/src/${name}` })

function groupsOf(log: LogBuilder, mode: GroupMode): { steps: TraceStep[]; order: number[]; groups: StepGroup[] } {
  const steps = importLog(log, { cwd: CWD }).steps
  const order = visibleIndices(steps, defaultFilters())
  return { steps, order, groups: buildGroups(steps, order, mode) }
}

/** Groups must tile the visible order exactly: no gaps, no overlaps, nothing left over. */
function expectTiling(groups: StepGroup[], length: number): void {
  expect(groups[0].from).toBe(0)
  expect(groups[groups.length - 1].to).toBe(length - 1)
  for (let i = 1; i < groups.length; i++) expect(groups[i].from).toBe(groups[i - 1].to + 1)
  expect(groups.reduce((sum, g) => sum + g.count, 0)).toBe(length)
}

describe('timeline groups', () => {
  it('has none when ungrouped or when nothing is visible', () => {
    const log = new LogBuilder().start().user('Hello').tool('a', 'view', file('a.ts'), { text: 'x' })
    const { steps, order } = groupsOf(log, 'off')
    expect(buildGroups(steps, order, 'off')).toEqual([])
    expect(buildGroups(steps, [], 'prompts')).toEqual([])
  })

  it('starts a group at each prompt, labelled with what was asked, and counts failures', () => {
    const log = new LogBuilder().start()
    log.user('Fix the refresh bug')
    log.tool('a', 'view', file('a.ts'), { text: 'x' })
    log.tool('b', 'bash', { command: 'npm test' }, { success: false, exitCode: 1, error: 'failed' })
    log.user('Now add a test')
    log.tool('c', 'view', file('c.ts'), { text: 'x' })
    const { steps, order, groups } = groupsOf(log, 'prompts')

    expectTiling(groups, order.length)
    // The recorded session start comes before anyone has typed anything.
    expect(groups[0]).toMatchObject({ label: 'Before the first prompt', sub: 'Session start' })
    const labels = groups.map((g) => g.label)
    expect(labels).toContain('Fix the refresh bug')
    expect(labels).toContain('Now add a test')
    const first = groups.find((g) => g.label === 'Fix the refresh bug')!
    expect(first.failed).toBe(1)
    expect(steps[order[first.from]].kind).toBe('prompt')
    expect(groups.find((g) => g.label === 'Now add a test')!.failed).toBe(0)
  })

  it('never starts a group at a quiet gap: a silence stays with the work before it', () => {
    const log = new LogBuilder().start()
    log.user('Run it')
    log.tool('a', 'view', file('a.ts'), { text: 'x' })
    log.wait(20 * 60_000)
    log.tool('b', 'view', file('b.ts'), { text: 'x' })
    const { steps, order, groups } = groupsOf(log, 'prompts')
    expect(order.some((i) => steps[i].kind === 'quiet')).toBe(true)
    for (const g of groups) if (g.from > 0) expect(steps[order[g.from]].kind).not.toBe('quiet')
    expectTiling(groups, order.length)
  })

  it('splits sessions at a resume marker and at a long silence', () => {
    const log = new LogBuilder().start()
    log.user('First job')
    log.tool('a', 'view', file('a.ts'), { text: 'x' })
    log.event('session.resume', {})
    log.tool('b', 'view', file('b.ts'), { text: 'x' })
    log.wait(SESSION_IDLE_MS + 60_000)
    log.tool('c', 'view', file('c.ts'), { text: 'x' })
    const { groups, order } = groupsOf(log, 'sessions')

    expect(groups.map((g) => g.label)).toEqual(['Session 1', 'Session 2', 'Session 3'])
    expect(groups[1].sub).toBe('Resumed')
    expect(groups[2].sub).toMatch(/^After .* with no records$/)
    expectTiling(groups, order.length)
  })

  it('does not split sessions for a short pause', () => {
    const log = new LogBuilder().start()
    log.tool('a', 'view', file('a.ts'), { text: 'x' })
    log.wait(5 * 60_000)
    log.tool('b', 'view', file('b.ts'), { text: 'x' })
    expect(groupsOf(log, 'sessions').groups).toHaveLength(1)
  })

  it('finds session boundaries in the whole log, not only among the steps a filter leaves visible', () => {
    const fail = { success: false, exitCode: 1, error: 'failed' }
    const log = new LogBuilder().start()
    log.tool('a', 'bash', { command: 'npm test' }, fail)
    for (let i = 0; i < 6; i++) {
      log.wait(20 * 60_000)
      log.tool(`r${i}`, 'view', file(`r${i}.ts`), { text: 'x' })
    }
    log.tool('z', 'bash', { command: 'npm test' }, fail)
    const steps = importLog(log, { cwd: CWD }).steps
    const order = visibleIndices(steps, { ...defaultFilters(), failedOnly: true })

    expect(order).toHaveLength(2)
    expect(buildGroups(steps, order, 'sessions')).toHaveLength(1)

    const idle = new LogBuilder().start()
    idle.tool('a', 'bash', { command: 'npm test' }, fail)
    idle.wait(SESSION_IDLE_MS + 60_000)
    idle.tool('b', 'bash', { command: 'npm test' }, fail)
    const idleSteps = importLog(idle, { cwd: CWD }).steps
    const idleOrder = visibleIndices(idleSteps, { ...defaultFilters(), failedOnly: true })
    expect(buildGroups(idleSteps, idleOrder, 'sessions').map((g) => g.label)).toEqual(['Session 1', 'Session 2'])
  })

  it('groups by agent: the main agent, then the sub-agent run with its children, then the main agent again', () => {
    const log = new LogBuilder().start()
    log.tool('m1', 'view', file('a.ts'), { text: 'x' })
    log.toolStart('p', 'task', { description: 'Explore the repo', agent_type: 'explore' })
    log.toolStart('c1', 'view', file('b.ts'), { parentToolCallId: 'p' }).toolDone('c1', { text: 'x' })
    log.toolStart('c2', 'view', file('c.ts'), { parentToolCallId: 'p' }).toolDone('c2', { text: 'x' })
    log.toolDone('p', { text: 'report' })
    log.tool('m2', 'view', file('d.ts'), { text: 'x' })
    const { groups, order } = groupsOf(log, 'agents')

    expect(groups.map((g) => g.label)).toEqual(['Copilot', 'explore', 'Copilot'])
    expect(groups[1].sub).toBe('Sub-agent')
    expect(groups[1].count).toBe(3)
    expectTiling(groups, order.length)
  })

  it('starts a new group when the local calendar day changes', () => {
    const log = new LogBuilder(new Date(2026, 2, 3, 23, 50, 0).getTime())
    log.tool('a', 'view', file('a.ts'), { text: 'x' })
    log.wait(30 * 60_000)
    log.tool('b', 'view', file('b.ts'), { text: 'x' })
    log.tool('c', 'view', file('c.ts'), { text: 'x' })
    const { groups, order, steps } = groupsOf(log, 'days')

    expect(groups).toHaveLength(2)
    expect(groups[0].label).not.toBe(groups[1].label)
    expect(new Date(steps[order[groups[1].from]].t0).getDate()).toBe(4)
    expectTiling(groups, order.length)
  })

  it('finds the group of a position and cycles through the modes', () => {
    const groups = [
      { from: 0, to: 3 },
      { from: 4, to: 4 },
      { from: 5, to: 9 }
    ] as StepGroup[]
    expect([0, 3, 4, 5, 9, 99].map((p) => groupIndexAt(groups, p))).toEqual([0, 0, 1, 2, 2, 2])
    expect(groupIndexAt([], 0)).toBe(-1)
    expect(nextGroupMode('off')).toBe('prompts')
    expect(nextGroupMode('days')).toBe('off')
  })
})

describe('collapsing groups on the axis', () => {
  function threeGroups(): { steps: TraceStep[]; order: number[]; groups: StepGroup[]; axis: ReturnType<typeof buildAxis> } {
    const log = new LogBuilder().start()
    for (let turn = 0; turn < 3; turn++) {
      log.user(`Job ${turn + 1}`)
      for (let i = 0; i < 12; i++) log.tool(`t${turn}-${i}`, 'view', file(`f${turn}${i}.ts`), { text: 'x' })
    }
    const { steps, order, groups } = groupsOf(log, 'prompts')
    return { steps, order, groups, axis: buildAxis(steps, order) }
  }

  it('squeezes every group but the kept one and keeps the axis monotone', () => {
    const { groups, axis } = threeGroups()
    expect(groups.map((g) => g.label)).toEqual(['Before the first prompt', 'Job 1', 'Job 2', 'Job 3'])
    const collapsed = collapseAxis(axis, groups, 2)

    const span = (a: typeof axis, g: StepGroup): number => {
      const [start, end] = axisSpan(a, g.from, g.to)
      return end - start
    }
    expect(span(collapsed, groups[1])).toBeCloseTo(COLLAPSED_WIDTH)
    expect(span(collapsed, groups[3])).toBeCloseTo(COLLAPSED_WIDTH)
    expect(span(collapsed, groups[2])).toBeCloseTo(span(axis, groups[2]))
    expect(axisSpan(collapsed, groups[3].from, groups[3].to)[1]).toBeCloseTo(collapsed.total)
    expect(collapsed.total).toBeLessThan(axis.total)
    for (let p = 1; p < collapsed.left.length; p++) expect(collapsed.left[p]).toBeGreaterThan(collapsed.left[p - 1])
    expect(collapsed.left[0]).toBe(0)
  })

  it('still maps an axis coordinate back to the same position', () => {
    const { axis, groups } = threeGroups()
    const collapsed = collapseAxis(axis, groups, 1)
    for (let p = 0; p < collapsed.left.length; p++) expect(positionAtAxis(collapsed, collapsed.left[p] + collapsed.width[p] / 2)).toBe(p)
  })

  it('collapses everything when no group is kept, and leaves the axis alone with no groups', () => {
    const { axis, groups } = threeGroups()
    expect(collapseAxis(axis, [], 0)).toBe(axis)
    const all = collapseAxis(axis, groups, -1)
    expect(all.total).toBeLessThan(axis.total / 2)
    for (const g of groups) {
      const [start, end] = axisSpan(all, g.from, g.to)
      expect(end - start).toBeLessThanOrEqual(COLLAPSED_WIDTH + 1e-9)
    }
  })

  it('does not stretch a group that is already smaller than a collapsed one', () => {
    const log = new LogBuilder().start()
    log.user('Tiny')
    log.user('Big')
    for (let i = 0; i < 12; i++) log.tool(`t${i}`, 'view', file(`f${i}.ts`), { text: 'x' })
    const { groups, axis } = (() => {
      const g = groupsOf(log, 'prompts')
      return { groups: g.groups, axis: buildAxis(g.steps, g.order) }
    })()
    const [start, end] = axisSpan(axis, groups[0].from, groups[0].to)
    expect(end - start).toBeLessThanOrEqual(COLLAPSED_WIDTH)
    const collapsed = collapseAxis(axis, groups, 1)
    const [cs, ce] = axisSpan(collapsed, groups[0].from, groups[0].to)
    expect(ce - cs).toBeCloseTo(end - start)
  })
})

describe('binning narrow steps into pixel columns', () => {
  function session(): { steps: TraceStep[]; order: number[]; axis: ReturnType<typeof buildAxis> } {
    const log = new LogBuilder().start()
    for (let i = 0; i < 60; i++) log.tool(`v${i}`, 'view', file(`v${i}.ts`), { text: 'x' })
    log.tool('bad', 'bash', { command: 'npm test' }, { success: false, exitCode: 1, error: 'failed' })
    const steps = importLog(log, { cwd: CWD }).steps
    const order = visibleIndices(steps, defaultFilters())
    return { steps, order, axis: buildAxis(steps, order) }
  }

  it('counts every step that is too narrow to draw as a chip, in the lane of its track', () => {
    const { steps, order, axis } = session()
    const cols = 20
    const scale = cols / axis.total
    const bins = binColumns(steps, order, axis, 0, order.length - 1, 0, scale, cols, 3)
    const lane = (t: number): number => bins.count.slice(t * cols, (t + 1) * cols).reduce((a, b) => a + b, 0)
    for (let t = 0; t < TRACKS.length; t++) expect(lane(t)).toBe(order.filter((i) => trackOf(steps[i]) === TRACKS[t].id).length)
    expect(lane(0)).toBe(steps.filter((s) => s.kind === 'read').length)
    expect(bins.max[0]).toBeGreaterThan(1)
    expect(bins.kinds[bins.kind[bins.count.findIndex((c) => c > 0)]]).toBe('read')
  })

  it('flags the column holding a failure', () => {
    const { steps, order, axis } = session()
    const cols = 100
    const bins = binColumns(steps, order, axis, 0, order.length - 1, 0, cols / axis.total, cols, 3)
    const failed = [...bins.failed].reduce((a, b) => a + b, 0)
    expect(failed).toBe(1)
    expect(bins.failed[1 * cols + Math.floor((axis.left[order.findIndex((i) => steps[i].status === 'failed')] * cols) / axis.total)]).toBe(1)
  })

  it('leaves steps wide enough for a chip to the caller', () => {
    const { steps, order, axis } = session()
    const bins = binColumns(steps, order, axis, 0, order.length - 1, 0, 50, 4000, 3)
    expect(bins.count.every((c) => c === 0)).toBe(true)
  })
})
