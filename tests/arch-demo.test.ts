import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { analyzeCodebase } from '../src/core/arch/analyze'
import { buildOverlay } from '../src/core/arch/overlay'
import type { CodebaseMap } from '../src/core/arch/types'
import { demoSnapshot } from '../src/demo/demoCodebase'
import { DEMO_SOURCES } from '../src/demo/buildDemo'

const after = analyzeCodebase(demoSnapshot('after'))
const before = analyzeCodebase(demoSnapshot('before'))
const index = (map: CodebaseMap, name: string): number => map.nodes.findIndex((n) => n.name === name)
const titles = (map: CodebaseMap): string[] => map.findings.map((f) => f.title)

describe('the demo repository, run through the real analyzer', () => {
  it('has the tiers a small web portal should have, in order', () => {
    expect(after.tiers).toEqual(['quality', 'interface', 'bridge', 'services', 'data', 'infra'])
    expect(after.nodes[index(after, 'ui')]?.tier).toBe('interface')
    expect(after.nodes[index(after, 'api')]?.tier).toBe('bridge')
    expect(after.nodes[index(after, 'auth')]?.tier).toBe('services')
    expect(after.nodes[index(after, 'Redis')]?.tier).toBe('data')
    expect(after.nodes[index(after, 'Dockerfile')]?.tier).toBe('infra')
  })

  it('finds the page-to-API seam for reports and the login routes', () => {
    const seam = after.interfaces.find((i) => i.name === 'GET /api/reports')
    expect(seam?.status).toBe('matched')
    expect(after.interfaces.map((i) => i.name)).toEqual(expect.arrayContaining(['POST /login', 'POST /session/refresh']))
    const edge = after.edges.find((e) => e.kind === 'http' && e.labels.includes('GET /api/reports'))
    expect(edge && [after.nodes[edge.from]?.name, after.nodes[edge.to]?.name]).toEqual(['ui', 'reports'])
  })

  it('shows the rough edges that were put there on purpose', () => {
    const all = titles(after).join('\n')
    expect(all).toMatch(/2 parts import each other/)
    expect(all).toMatch(/jobs \(Services\) imports ui \(Interface\)/)
    expect(all).toMatch(/import in ui point at files that are not there/)
    expect(all).toMatch(/large file in reports/)
    expect(all).toMatch(/file in legacy that no other file imports/)
    expect(all).toMatch(/request to paths no route here serves/)
  })

  it('lists entry points of different kinds with the file they were read from', () => {
    const labels = after.entries.map((e) => e.label)
    expect(labels).toEqual(expect.arrayContaining(['npm run dev', 'npm run start']))
    expect(after.entries.some((e) => /dockerfile/i.test(e.path) || /Dockerfile/i.test(e.label))).toBe(true)
    expect(after.entries.every((e) => e.path !== '' && e.provenance !== 'recorded')).toBe(true)
  })

  it('reads the same repository before the session as it does after, minus what the session added', () => {
    expect(before.ref).toBe('main')
    expect(after.ref).toBe('session-refresh')
    expect(after.stats.analyzed).toBeGreaterThanOrEqual(before.stats.analyzed)
    expect(after.nodes.length).toBeGreaterThanOrEqual(before.nodes.length)
  })

  it('contains every code file the demo session touched, so the session lens can match them by path', () => {
    const paths = new Set(after.files.map((f) => f.path))
    for (const p of ['src/auth/session.ts', 'src/api/routes.ts', 'src/api/client.ts', 'src/ui/App.tsx', 'tests/auth/refresh.test.ts']) {
      expect(paths.has(p), p).toBe(true)
    }
    const snapshot = demoSnapshot('after').files.map((f) => f.path)
    for (const source of Object.values(DEMO_SOURCES)) expect(snapshot, source.path).toContain(source.path)
    const config = buildOverlay(after, [], [{ path: 'config/session.json', status: 'modified', additions: 1, deletions: 0 }])
    expect(config.unmappedChanges.map((c) => c.path)).toEqual(['config/session.json'])
  })

  it('lines the session overlay up with parts of the map', () => {
    const overlay = buildOverlay(
      after,
      [
        { path: '/work/acme-portal/src/auth/session.ts', reads: 1, edits: 2, failures: 0 },
        { path: '/work/acme-portal/src/ui/App.tsx', reads: 3, edits: 0, failures: 0 },
        { path: '/work/elsewhere/notes.txt', reads: 1, edits: 0, failures: 0 }
      ],
      [{ path: 'src/auth/session.ts', status: 'modified', additions: 4, deletions: 1 }]
    )
    expect(overlay.nodes[index(after, 'auth')]).toMatchObject({ edits: 2, changedFiles: 1, added: 4, removed: 1 })
    expect(overlay.nodes[index(after, 'ui')]).toMatchObject({ reads: 3, edits: 0 })
    expect(overlay.unmatchedTouches).toBe(1)
  })

  it('does not credit this repository with a same-named file the session touched in another folder', () => {
    const overlay = buildOverlay(
      after,
      [
        { path: '/work/acme-portal/src/auth/session.ts', reads: 0, edits: 1, failures: 0 },
        { path: '/work/acme-portal/src/api/routes.ts', reads: 0, edits: 1, failures: 0 },
        { path: '/work/other-project/src/api/routes.ts', reads: 4, edits: 0, failures: 0 },
        { path: '/elsewhere/package.json', reads: 2, edits: 0, failures: 0 }
      ],
      []
    )
    expect(overlay.nodes[index(after, 'api')]).toMatchObject({ edits: 1, reads: 0 })
    expect(overlay.unmatchedTouches).toBe(2)
  })

  it('matches a lone touch by the end of its path', () => {
    const overlay = buildOverlay(after, [{ path: '/anywhere/src/server.ts', reads: 1, edits: 0, failures: 0 }], [])
    expect(overlay.unmatchedTouches).toBe(0)
  })
})

describe('the analyzer over this repository’s own demo files', () => {
  it('does not read code inside quoted fixture text as real code', () => {
    const text = readFileSync(new URL('../src/demo/demoCodebase.ts', import.meta.url), 'utf8')
    const map = analyzeCodebase({ repoName: 'self', ref: 'WORKTREE', files: [{ path: 'src/demo/demoCodebase.ts', size: text.length, text }] })
    expect(map.nodes.some((n) => n.kind === 'external')).toBe(false)
    expect(map.interfaces).toHaveLength(0)
  })
})
