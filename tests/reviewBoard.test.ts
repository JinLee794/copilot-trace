import { describe, expect, it } from 'vitest'
import { analyzeCodebase } from '@core/arch/analyze'
import { buildReview, type Area } from '@core/review'
import { chapterRoute, layoutBoard, mapAreaOf, MAX_ISLANDS } from '@core/reviewBoard'
import { buildDemoSession } from '@demo/buildDemo'
import { demoSnapshot } from '@demo/demoCodebase'
import { demoChangeSet } from '@demo/demoGit'

const area = (key: string, files: number): Area => ({
  key,
  label: key,
  files: Array.from({ length: files }, (_, i) => ({ path: `${key}/f${i}.ts`, change: null, kind: null, reads: 1, edits: 0, failures: 0, beats: [] })),
  counts: { added: 0, modified: 0, deleted: 0, renamed: 0, other: 0 },
  changed: 0,
  added: 0,
  removed: 0,
  reads: files,
  edits: 0,
  failures: 0,
  beats: [],
  firstBeat: 0
})

describe('review board layout', () => {
  it('groups by folder without a map, caps islands and cards, and reports what it left out', () => {
    const areas = Array.from({ length: MAX_ISLANDS + 3 }, (_, i) => area(`a${i}`, i === 0 ? 40 : 2))
    const board = layoutBoard(areas, null)
    expect(board.source).toBe('folders')
    expect(board.islands).toHaveLength(MAX_ISLANDS)
    expect(board.hidden).toBe(3)
    const big = board.islands[board.byKey.get('a0')!]
    expect(big.slots.length + big.more).toBe(40)
    expect(big.slots.length).toBeLessThanOrEqual(16)
    // The first area in review order sits in the back row, top left; painting goes far to near.
    for (let i = 1; i < board.islands.length; i++) expect(board.islands[i].z).toBeLessThanOrEqual(board.islands[i - 1].z)
    expect(board.bounds.w).toBeGreaterThan(0)
  })

  it('with a map of the compared head, puts parts where the Architecture tab does and keeps other areas in front', () => {
    const map = analyzeCodebase(demoSnapshot('after'))
    const review = buildReview(buildDemoSession().steps, demoChangeSet(), { areaOf: mapAreaOf(map) })
    const board = layoutBoard(review.areas, map)
    expect(board.source).toBe('map')
    const auth = map.nodes.findIndex((n) => n.name === 'auth')
    const island = board.islands[board.byKey.get(`node:${auth}`)!]
    expect(island.area?.changed).toBeGreaterThan(0)
    // Parts nobody touched are context islands without an area.
    expect(board.islands.some((i) => i.area === null)).toBe(true)
    const loose = board.islands.filter((i) => i.node < 0)
    const placedOnMap = board.islands.filter((i) => i.node >= 0)
    expect(loose.length).toBeGreaterThan(0)
    for (const l of loose) expect(l.z).toBeLessThan(Math.min(...placedOnMap.map((p) => p.z)))
    // Every review area got an island.
    for (const a of review.areas) expect(board.byKey.has(a.key)).toBe(true)
  })

  it('routes a chapter through the areas it visits in order, collapsing repeats and capping the length', () => {
    expect(chapterRoute([['a'], ['a', 'b'], ['b'], [], ['a']])).toEqual(['a', 'b', 'a'])
    expect(chapterRoute([['a', 'b', 'c', 'd']], 3)).toEqual(['a', 'b', 'c'])
  })
})
