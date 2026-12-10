// In-memory stand-in for the read-only Git service, so the "Final changes" view works in the fictional demo without a
// repository. The change set is computed from the same before/after texts the demo log edits.
import type { ApiResult, TraceApi } from '../core/api'
import { diffStats, makeFileDiff } from '../core/diff'
import { WORKTREE_HEAD, type ChangedFile, type ChangeSet, type FileContent, type FileDiff, type RepoInfo } from '../core/gitTypes'
import { DEMO_SOURCES, DEMO_UNRECORDED } from './buildDemo'
import { demoSnapshot } from './demoCodebase'

export type GitApi = Pick<TraceApi, 'repoForSession' | 'pickRepo' | 'compare' | 'fileDiff' | 'fileContent' | 'analyzeCodebase'>

const BASE = 'main'
const HEAD = 'session-refresh'
const COMPARE_ID = 'demo-compare'

export const DEMO_REPO: RepoInfo = {
  token: 'demo-repo',
  name: 'acme-portal',
  headRef: HEAD,
  headSha: 'demo-head',
  defaultBase: BASE,
  refs: [
    { name: BASE, kind: 'branch', sha: 'demo-base' },
    { name: HEAD, kind: 'branch', sha: 'demo-head' }
  ],
  dirty: false,
  sessionPrefix: null
}

const sources = [...Object.values(DEMO_SOURCES), ...DEMO_UNRECORDED]

function changedFiles(): ChangedFile[] {
  return sources
    .map((file): ChangedFile => {
      const stats = diffStats(file.before, file.after)
      return { path: file.path, status: file.before === '' ? 'A' : file.after === '' ? 'D' : 'M', additions: stats.add, deletions: stats.del, binary: false }
    })
    .sort((a, b) => a.path.localeCompare(b.path))
}

export function demoChangeSet(): ChangeSet {
  const files = changedFiles()
  return {
    compareId: COMPARE_ID,
    repoName: DEMO_REPO.name,
    base: BASE,
    head: HEAD,
    baseSha: 'demo-base',
    mergeBaseSha: 'demo-base',
    headSha: 'demo-head',
    files,
    truncated: false,
    totals: {
      files: files.length,
      additions: files.reduce((sum, f) => sum + (f.additions ?? 0), 0),
      deletions: files.reduce((sum, f) => sum + (f.deletions ?? 0), 0)
    },
    generatedAt: '2026-01-14T14:30:00.000Z'
  }
}

const fail = (code: string, message: string): ApiResult<never> => ({ ok: false, error: { code, message } })
const find = (path: string) => sources.find((s) => s.path === path)

export const demoGit: GitApi = {
  async repoForSession() {
    return { ok: true, value: DEMO_REPO }
  },
  async pickRepo() {
    return fail('demo', 'The fictional demo has no repository to pick. Open a real session to compare a repository.')
  },
  async compare(_token, base, head) {
    if (base !== BASE || head !== HEAD) return fail('bad-ref', `The demo only knows ${BASE} and ${HEAD}.`)
    return { ok: true, value: demoChangeSet() }
  },
  async fileDiff(compareId, path): Promise<ApiResult<FileDiff>> {
    const file = compareId === COMPARE_ID ? find(path) : undefined
    if (!file) return fail('unknown-file', 'That file is not part of the demo change set.')
    return { ok: true, value: makeFileDiff(file.path, file.before, file.after) }
  },
  async fileContent(compareId, path, side): Promise<ApiResult<FileContent>> {
    const file = compareId === COMPARE_ID ? find(path) : undefined
    if (!file) return fail('unknown-file', 'That file is not part of the demo change set.')
    const text = side === 'base' ? file.before : file.after
    return { ok: true, value: { path, side, exists: side === 'head' ? file.after !== '' : file.before !== '', binary: false, truncated: false, text } }
  },
  async analyzeCodebase(token, source) {
    if (token !== DEMO_REPO.token) return fail('unknown-repo', 'That repository is not part of the demo.')
    const state = source === BASE ? 'before' : source === HEAD || source === WORKTREE_HEAD ? 'after' : null
    if (!state) return fail('bad-ref', `The demo only knows ${BASE}, ${HEAD} and its working tree.`)
    // Loaded on demand: the analyzer is only needed once someone opens the Architecture tab.
    const { analyzeCodebase } = await import('../core/arch/analyze')
    return { ok: true, value: analyzeCodebase(demoSnapshot(state)) }
  }
}
