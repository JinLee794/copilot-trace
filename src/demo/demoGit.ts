// In-memory stand-in for the read-only Git service, so the "Final changes" view works in the fictional demo without a
// repository. The change set is computed from the same before/after texts the demo log edits.
import type { ApiResult, TraceApi } from '../core/api'
import { diffStats, makeFileDiff } from '../core/diff'
import type { ChangedFile, ChangeSet, FileContent, FileDiff, RepoInfo } from '../core/gitTypes'
import { DEMO_SOURCES } from './buildDemo'

export type GitApi = Pick<TraceApi, 'repoForSession' | 'pickRepo' | 'compare' | 'fileDiff' | 'fileContent'>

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

// Two fictional changes the demo log never names, so the review shows changes it cannot associate with the session
// (and a deletion). In a real repository these could come from other commits on the branch or from edits made outside it.
const UNRECORDED = [
  {
    path: 'docs/auth.md',
    before: '# Authentication\n\nSessions last 30 minutes.\n',
    after: '# Authentication\n\nSessions last 30 minutes and refresh while the app is in use.\n'
  },
  {
    path: 'src/auth/legacyTimeout.ts',
    before: '// Old idle timer, replaced by session refresh.\nexport const IDLE_LIMIT_MS = 30 * 60 * 1000\n',
    after: ''
  }
]

const sources = [...Object.values(DEMO_SOURCES), ...UNRECORDED]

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
  }
}
