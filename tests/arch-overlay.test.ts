import { describe, expect, it } from 'vitest'
import { activeNodes, buildOverlay } from '../src/core/arch/overlay'
import type { ArchFile, ArchNode, CodebaseMap } from '../src/core/arch/types'

const node = (name: string, over: Partial<ArchNode> = {}): ArchNode => ({
  id: `c:${name}`, kind: 'component', name, subtitle: '', tier: 'services', tierConfidence: 'high', tierWhy: [], dir: name, files: 1, loc: 10, langs: ['ts'],
  fileIds: [], packages: [], detail: [], entryIds: [], fanIn: 0, fanOut: 0, testFiles: null, ...over
})
const file = (path: string, nodeIndex: number): ArchFile => ({ path, lang: 'ts', role: 'source', loc: 10, bytes: 100, node: nodeIndex, imports: [], fanIn: 0, unresolved: 0 })

const map: CodebaseMap = {
  version: 1, repoName: 'r', ref: 'WORKTREE', generatedAt: '2025-01-01T00:00:00.000Z',
  stats: { listed: 0, analyzed: 0, loc: 0, langs: [], unread: 0, noImportAnalysis: 0, elapsedMs: 0 },
  notes: [],
  nodes: [node('auth'), node('api'), node('Dockerfile', { kind: 'infra', dir: 'Dockerfile', infraKind: 'dockerfile', tier: 'infra' })],
  edges: [],
  files: [file('src/auth/session.ts', 0), file('src/auth/token.ts', 0), file('src/api/client.ts', 1), file('index.ts', 1), file('src/index.ts', 0)],
  entries: [], interfaces: [], findings: [], tiers: []
}

describe('buildOverlay', () => {
  it('joins recorded paths to repository files by path suffix and adds them up per part', () => {
    const o = buildOverlay(
      map,
      [
        { path: '/work/acme/src/auth/session.ts', reads: 2, edits: 1, failures: 0 },
        { path: '/work/acme/src/auth/token.ts', reads: 1, edits: 0, failures: 1 },
        { path: '/work/acme/src/api/client.ts', reads: 1, edits: 0, failures: 0 }
      ],
      []
    )
    expect(o.nodes[0]).toMatchObject({ reads: 3, edits: 1, failures: 1, touchedFiles: 2 })
    expect(o.nodes[1]).toMatchObject({ reads: 1, edits: 0, touchedFiles: 1 })
    expect(o.nodes[2].touchedFiles).toBe(0)
    expect(o.touchedTotal).toBe(3)
    expect(o.unmatchedTouches).toBe(0)
    expect(o.files.get(0)).toMatchObject({ reads: 2, edits: 1 })
  })

  it('prefers the longest matching path and only matches on whole path segments', () => {
    const o = buildOverlay(map, [{ path: '/work/acme/src/index.ts', reads: 1, edits: 0, failures: 0 }, { path: '/work/acme/xindex.ts', reads: 1, edits: 0, failures: 0 }], [])
    expect(o.nodes[0].touchedFiles).toBe(1)
    expect(o.nodes[1].touchedFiles).toBe(0)
    expect(o.unmatchedTouches).toBe(1)
  })

  it('counts files outside the repository and ignores touches that did nothing', () => {
    const o = buildOverlay(
      map,
      [
        { path: '/home/me/.agents/skills/x/SKILL.md', reads: 1, edits: 0, failures: 0 },
        { path: '/work/acme/src/auth/session.ts', reads: 0, edits: 0, failures: 0 }
      ],
      []
    )
    expect(o.unmatchedTouches).toBe(1)
    expect(o.touchedTotal).toBe(1)
    expect(o.nodes[0].touchedFiles).toBe(0)
  })

  it('attributes changed files to their part, with line counts, and lists the ones that belong to no part', () => {
    const o = buildOverlay(
      map,
      [],
      [
        { path: 'src/auth/session.ts', status: 'M', additions: 12, deletions: 3 },
        { path: 'src/api/client.ts', status: 'M', additions: null, deletions: null },
        { path: 'config/session.json', status: 'M', additions: 1, deletions: 0 },
        { path: 'Dockerfile', status: 'M', additions: 2, deletions: 1 }
      ]
    )
    expect(o.nodes[0]).toMatchObject({ changedFiles: 1, added: 12, removed: 3 })
    expect(o.nodes[1]).toMatchObject({ changedFiles: 1, added: 0, removed: 0 })
    expect(o.nodes[2]).toMatchObject({ changedFiles: 1, added: 2, removed: 1 })
    expect(o.unmappedChanges.map((c) => c.path)).toEqual(['config/session.json'])
    expect(o.changedTotal).toBe(4)
    expect(o.files.get(0)?.change?.status).toBe('M')
  })

  it('lands a touch on the file that declares an infrastructure part', () => {
    const o = buildOverlay(map, [{ path: '/work/acme/Dockerfile', reads: 1, edits: 1, failures: 0 }], [])
    expect(o.nodes[2]).toMatchObject({ edits: 1, touchedFiles: 1 })
    expect(o.files.get(-3)).toBeDefined()
  })

  it('summarises which parts were edited, failed or changed', () => {
    const o = buildOverlay(
      map,
      [
        { path: '/w/src/auth/session.ts', reads: 1, edits: 1, failures: 0 },
        { path: '/w/src/api/client.ts', reads: 0, edits: 0, failures: 2 }
      ],
      [{ path: 'src/auth/token.ts', status: 'A', additions: 4, deletions: 0 }]
    )
    const a = activeNodes(o)
    expect([...a.edited]).toEqual([0])
    expect([...a.failed]).toEqual([1])
    expect([...a.changed]).toEqual([0])
    expect([...a.touched].sort()).toEqual([0, 1])
  })
})
