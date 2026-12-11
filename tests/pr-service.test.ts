// PrService against an in-memory GitHub (tests/prFixtures.ts). All data is synthetic.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { devNull, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FileDiff } from '../src/core/gitTypes'
import { PR_LIMITS, PrError } from '../src/core/pr'
import type { PrNoteDetail, PrThreadDetail, PrThreadsPage } from '../src/core/pr'
import { GitError, GitService } from '../src/main/git'
import { PrService } from '../src/main/pr'
import {
  ALICE,
  BASE,
  BOB,
  FakeGitHub,
  HEAD,
  MERGE_BASE,
  NEXT_BASE,
  NEXT_HEAD,
  OLD_COMMIT,
  OTHER_BOT,
  REVIEWER_BOT,
  file,
  manyThreads,
  newWorld,
  put,
  type World
} from './prFixtures'

const REF = 'https://github.com/acme-synthetic/widgets/pull/7'

function setup(world = newWorld()): { gh: FakeGitHub; service: PrService; git: GitService } {
  const gh = new FakeGitHub(world)
  const git = new GitService()
  return { gh, git, service: new PrService({ transport: gh, git, env: {}, now: () => new Date('2026-02-03T04:05:06.000Z') }) }
}

const linesOf = (diff: FileDiff, type: 'add' | 'del' | 'context'): string[] => diff.hunks.flatMap((hunk) => hunk.lines).filter((line) => line.type === type).map((line) => line.text)
const onlyType = (diff: FileDiff, type: 'add' | 'del'): boolean => diff.hunks.length > 0 && diff.hunks.every((hunk) => hunk.lines.every((line) => line.type === 'context' || line.type === type))

const code = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise
  } catch (error) {
    if (error instanceof PrError || error instanceof GitError) return error.code
    throw error
  }
  return 'resolved'
}

describe('open: one pinned revision', () => {
  it('pins the head, base and merge base and builds a change set from GitHub’s file list', async () => {
    const { service } = setup()
    const opened = await service.open(REF)
    const { snapshot, repo, changes } = opened

    expect(snapshot).toMatchObject({
      ref: { host: 'github.com', owner: 'acme-synthetic', repo: 'widgets', number: 7 },
      key: 'github.com/acme-synthetic/widgets#7',
      url: REF,
      title: 'Synthetic: add the widget loader',
      state: 'open',
      baseRef: 'main',
      headRef: 'feature/widget-loader',
      headSha: HEAD,
      baseSha: BASE,
      mergeBaseSha: MERGE_BASE,
      pinnedAt: '2026-02-03T04:05:06.000Z',
      counts: { files: 3, additions: 52, deletions: 12 },
      listed: { files: 3, truncated: false },
      feedback: { threads: 0, discussion: 0, reviews: 0 }
    })
    expect(snapshot.id).toMatch(/^prs-/)
    expect(snapshot.author).toMatchObject({ login: 'syn-alice', kind: 'human' })
    expect(repo).toMatchObject({ name: 'acme-synthetic/widgets', headRef: 'PR #7', headSha: HEAD, defaultBase: null, dirty: false })
    expect(repo.token).toMatch(/^prr-/)
    expect(changes).toMatchObject({ base: BASE, head: HEAD, baseSha: BASE, mergeBaseSha: MERGE_BASE, headSha: HEAD, truncated: false, totals: { files: 3, additions: 52, deletions: 12 } })
    expect(changes.compareId).toMatch(/^prc-/)
    expect(changes.files.map((f) => [f.path, f.status])).toEqual([
      ['docs/old.md', 'D'],
      ['src/loader.ts', 'M'],
      ['src/widget.ts', 'A']
    ])
  })

  it('reads the pull request, its files and the merge base once, and loads no review feedback or file content', async () => {
    const { gh, service } = setup()
    await service.open(REF)
    expect(gh.count('graphql', 'meta')).toBe(1)
    expect(gh.count('graphql', 'head')).toBe(1)
    expect(gh.count('pullFiles')).toBe(1)
    expect(gh.count('fileAt')).toBe(0)
    for (const stream of ['threads', 'discussion', 'reviews', 'thread', 'note']) expect(gh.count('graphql', stream)).toBe(0)
  })

  it('maps renames and carries the previous path', async () => {
    const world = newWorld({ files: [file('src/b.ts', 'renamed', 0, 0, 'src/a.ts'), file('bin/x.dat', 'copied'), file('weird', 'something-new')] })
    const { service } = setup(world)
    const { changes } = await service.open(REF)
    expect(changes.files).toEqual([
      { path: 'bin/x.dat', status: 'C', additions: 1, deletions: 0, binary: false },
      { path: 'src/b.ts', oldPath: 'src/a.ts', status: 'R', additions: 0, deletions: 0, binary: false },
      { path: 'weird', status: 'U', additions: 1, deletions: 0, binary: false }
    ])
  })

  it('lists a file GitHub sent with no patch and no counts as having no line counts, and keeps the counts it did report', async () => {
    const world = newWorld({
      files: [
        file('src/kept.ts', 'modified', 4, 2),
        file('src/past-the-limit.ts', 'added', 0, 0, null, false),
        file('assets/logo.png', 'added', 0, 0, null, false),
        file('src/same.ts', 'renamed', 0, 0, 'src/was.ts', true)
      ]
    })
    const { service } = setup(world)
    const { changes } = await service.open(REF)
    const byPath = new Map(changes.files.map((f) => [f.path, f]))
    expect(byPath.get('src/kept.ts')).toMatchObject({ additions: 4, deletions: 2 })
    expect(byPath.get('src/past-the-limit.ts')).toMatchObject({ status: 'A', additions: null, deletions: null })
    expect(byPath.get('assets/logo.png')).toMatchObject({ additions: null, deletions: null })
    expect(byPath.get('src/same.ts')).toMatchObject({ status: 'R', additions: 0, deletions: 0 })
    expect(changes.totals).toEqual({ files: 4, additions: 4, deletions: 2 })
  })

  it('rejects bad references, hosts it does not read, and pull requests it cannot find', async () => {
    const { service } = setup()
    expect(await code(service.open('not a reference'))).toBe('bad-reference')
    expect(await code(service.open('https://example.com/acme-synthetic/widgets/pull/7'))).toBe('host-not-allowed')
    expect(await code(service.open('acme-synthetic/widgets#8'))).toBe('not-found')
    expect(await code(service.open('acme-synthetic/other#7'))).toBe('not-found')
    expect(await code(service.open(undefined as unknown as string))).toBe('bad-reference')
  })

  it('accepts a GitHub Enterprise Server host only when it is listed', async () => {
    const world = newWorld({ host: 'git.corp.example' })
    const gh = new FakeGitHub(world)
    const ref = 'https://git.corp.example/acme-synthetic/widgets/pull/7'
    const closed = new PrService({ transport: gh, git: new GitService(), env: {} })
    expect(await code(closed.open(ref))).toBe('host-not-allowed')
    const listed = new PrService({ transport: gh, git: new GitService(), env: { TRACE_GITHUB_HOSTS: 'git.corp.example' } })
    expect((await listed.open(ref)).snapshot.ref.host).toBe('git.corp.example')
  })

  it('reports merged and closed pull requests', async () => {
    const merged = setup(newWorld({ state: 'MERGED' }))
    expect((await merged.service.open(REF)).snapshot.state).toBe('merged')
    const closed = setup(newWorld({ state: 'CLOSED' }))
    expect((await closed.service.open(REF)).snapshot.state).toBe('closed')
  })
})

describe('open: consistency of the pinned revision', () => {
  it('reads again when the head moves while the file list is read, and never binds data from two revisions', async () => {
    const { gh, service } = setup()
    gh.afterFiles = (world, count) => {
      if (count > 1) return
      world.headSha = NEXT_HEAD
      world.files = [file('src/only-in-new-head.ts', 'added')]
    }
    const { snapshot, changes } = await service.open(REF)
    expect(snapshot.headSha).toBe(NEXT_HEAD)
    expect(changes.headSha).toBe(NEXT_HEAD)
    expect(changes.files.map((f) => f.path)).toEqual(['src/only-in-new-head.ts'])
    expect(gh.count('pullFiles')).toBe(2)
  })

  it('refuses a pull request that keeps changing', async () => {
    const { gh, service } = setup()
    let n = 0
    gh.afterFiles = (world) => {
      n += 1
      world.headSha = n % 2 === 0 ? HEAD : NEXT_HEAD
    }
    expect(await code(service.open(REF))).toBe('changed-while-reading')
    expect(gh.count('pullFiles')).toBe(2)
  })

  it('accepts a base branch that moved when the merge base did not change', async () => {
    const { gh, service } = setup()
    gh.afterFiles = (world, count) => {
      if (count === 1) world.baseSha = NEXT_BASE
    }
    const { snapshot } = await service.open(REF)
    expect(snapshot.baseSha).toBe(BASE)
    expect(snapshot.mergeBaseSha).toBe(MERGE_BASE)
    expect(gh.count('pullFiles')).toBe(1)
  })

  it('reads again when the merge base moved with the base branch', async () => {
    const world = newWorld()
    world.mergeBases.set(`${NEXT_BASE}\0${HEAD}`, 'ab'.repeat(20))
    const { gh, service } = setup(world)
    gh.afterFiles = (w, count) => {
      if (count === 1) w.baseSha = NEXT_BASE
    }
    const { snapshot } = await service.open(REF)
    expect(snapshot.baseSha).toBe(NEXT_BASE)
    expect(snapshot.mergeBaseSha).toBe('ab'.repeat(20))
    expect(gh.count('pullFiles')).toBe(2)
  })

  it('reads again when the merge base cannot be compared after the base moved', async () => {
    const world = newWorld({ mergeBase: null })
    const { gh, service } = setup(world)
    gh.afterFiles = (w, count) => {
      if (count === 1) w.baseSha = NEXT_BASE
    }
    const { snapshot, changes } = await service.open(REF)
    expect(snapshot.baseSha).toBe(NEXT_BASE)
    expect(snapshot.mergeBaseSha).toBeNull()
    expect(changes.mergeBaseSha).toBe(NEXT_BASE)
    expect(snapshot.content.note).toMatch(/did not report a merge base/)
  })
})

describe('open: partial inventories are disclosed', () => {
  it('marks a list capped at GitHub’s limit as partial', async () => {
    const files = Array.from({ length: PR_LIMITS.maxFiles + 25 }, (_, i) => file(`src/f${String(i).padStart(5, '0')}.ts`))
    const { service } = setup(newWorld({ files }))
    const { snapshot, changes } = await service.open(REF)
    expect(snapshot.counts.files).toBe(PR_LIMITS.maxFiles + 25)
    expect(snapshot.listed).toEqual({ files: PR_LIMITS.maxFiles, truncated: true })
    expect(changes.truncated).toBe(true)
    expect(changes.files).toHaveLength(PR_LIMITS.maxFiles)
  })

  it('marks a list shorter than the pull request’s own file count as partial', async () => {
    const { service } = setup(newWorld({ changedFiles: 9 }))
    const { snapshot, changes } = await service.open(REF)
    expect(snapshot.listed).toEqual({ files: 3, truncated: true })
    expect(changes.truncated).toBe(true)
  })

  it('does not call a complete list partial', async () => {
    const { service } = setup()
    expect((await service.open(REF)).changes.truncated).toBe(false)
  })

  it('opens a 3,000-file pull request with 2,500 threads without loading any review feedback', async () => {
    const files = Array.from({ length: PR_LIMITS.maxFiles }, (_, i) => file(`pkg${i % 50}/src/f${i}.ts`))
    const world = newWorld({ files, threads: manyThreads(2500) })
    const { gh, service } = setup(world)
    const { snapshot, changes } = await service.open(REF)
    expect(changes.files).toHaveLength(PR_LIMITS.maxFiles)
    expect(snapshot.feedback.threads).toBe(2500)
    expect(gh.count('graphql', 'threads')).toBe(0)
    expect(gh.count('graphql')).toBe(2)
  })
})

describe('registry', () => {
  it('keeps the most recently used snapshots and refuses an evicted or closed one', async () => {
    const { service } = setup()
    const opened = []
    for (let i = 0; i < PR_LIMITS.maxSnapshots + 1; i++) opened.push(await service.open(REF))
    const [first, second] = opened
    expect(service.ownsCompare(first.changes.compareId)).toBe(false)
    expect(service.ownsRepo(first.repo.token)).toBe(false)
    expect(await code(service.check(first.snapshot.id))).toBe('unknown-snapshot')
    expect(await code(service.diff(first.changes.compareId, 'src/loader.ts'))).toBe('unknown-snapshot')
    expect(service.ownsCompare(second.changes.compareId)).toBe(true)

    service.close(second.snapshot.id)
    service.close(second.snapshot.id)
    expect(service.ownsCompare(second.changes.compareId)).toBe(false)
    expect(await code(service.feedback(second.snapshot.id, 'threads', null))).toBe('unknown-snapshot')
    service.close('not-a-snapshot')
    service.close(42)
  })

  it('treats a snapshot used recently as recent', async () => {
    const { service } = setup()
    const first = await service.open(REF)
    const others = []
    for (let i = 0; i < PR_LIMITS.maxSnapshots - 1; i++) others.push(await service.open(REF))
    await service.check(first.snapshot.id)
    await service.open(REF)
    expect(service.ownsCompare(first.changes.compareId)).toBe(true)
    expect(service.ownsCompare(others[0].changes.compareId)).toBe(false)
  })

  it('closes every snapshot', async () => {
    const { service } = setup()
    const a = await service.open(REF)
    const b = await service.open(REF)
    service.closeAll()
    expect(service.ownsCompare(a.changes.compareId) || service.ownsCompare(b.changes.compareId)).toBe(false)
  })
})

describe('check and re-pin', () => {
  it('reports whether the head or base moved since the snapshot, without changing it', async () => {
    const { gh, service } = setup()
    const { snapshot } = await service.open(REF)
    const same = await service.check(snapshot.id)
    expect(same).toMatchObject({ snapshotId: snapshot.id, pinnedHeadSha: HEAD, liveHeadSha: HEAD, headMoved: false, baseMoved: false, state: 'open', checkedAt: '2026-02-03T04:05:06.000Z' })

    gh.world.headSha = NEXT_HEAD
    gh.world.state = 'MERGED'
    const moved = await service.check(snapshot.id)
    expect(moved).toMatchObject({ pinnedHeadSha: HEAD, liveHeadSha: NEXT_HEAD, headMoved: true, baseMoved: false, state: 'merged' })
    gh.world.baseSha = NEXT_BASE
    expect((await service.check(snapshot.id)).baseMoved).toBe(true)
  })

  it('re-pins to the current revision and releases the old snapshot', async () => {
    const { gh, service } = setup()
    const first = await service.open(REF)
    gh.world.headSha = NEXT_HEAD
    gh.world.files = [file('src/next.ts', 'added')]
    const second = await service.repin(first.snapshot.id)
    expect(second.snapshot.headSha).toBe(NEXT_HEAD)
    expect(second.snapshot.id).not.toBe(first.snapshot.id)
    expect(second.changes.files.map((f) => f.path)).toEqual(['src/next.ts'])
    expect(await code(service.check(first.snapshot.id))).toBe('unknown-snapshot')
    expect(service.ownsCompare(first.changes.compareId)).toBe(false)
  })

  it('keeps the old snapshot when a re-pin fails', async () => {
    const { gh, service } = setup()
    const first = await service.open(REF)
    gh.world.number = 99
    expect(await code(service.repin(first.snapshot.id))).toBe('not-found')
    expect(service.ownsCompare(first.changes.compareId)).toBe(true)
  })
})

describe('review feedback', () => {
  it('pages threads 30 at a time and lists what it sent', async () => {
    const { gh, service } = setup(newWorld({ threads: manyThreads(70) }))
    const { snapshot } = await service.open(REF)
    const pages: PrThreadsPage[] = []
    let cursor: string | null = null
    do {
      const page = (await service.feedback(snapshot.id, 'threads', cursor)) as PrThreadsPage
      pages.push(page)
      cursor = page.nextCursor
    } while (cursor !== null)
    expect(pages.map((p) => p.items.length)).toEqual([30, 30, 10])
    expect(pages.every((p) => p.totalCount === 70 && p.stream === 'threads')).toBe(true)
    expect(new Set(pages.flatMap((p) => p.items.map((t) => t.id))).size).toBe(70)
    expect(Math.max(...gh.calls.filter((c) => c.name === 'threads').map((c) => c.first ?? 0))).toBe(PR_LIMITS.threadsPage)
  })

  it('rejects an unknown stream, a malformed cursor and a snapshot that is gone', async () => {
    const { service } = setup()
    const { snapshot } = await service.open(REF)
    expect(await code(service.feedback(snapshot.id, 'bodies', null))).toBe('bad-response')
    expect(await code(service.feedback(snapshot.id, 'threads', 'a b; drop'))).toBe('bad-response')
    expect(await code(service.feedback(snapshot.id, 'threads', 'x'.repeat(301)))).toBe('bad-response')
    expect(await code(service.feedback(snapshot.id, 'threads', 12))).toBe('bad-response')
    expect(await code(service.feedback('prs-nope', 'threads', null))).toBe('unknown-snapshot')
  })

  it('refuses an answer for a different pull request', async () => {
    const { gh, service } = setup(newWorld({ threads: manyThreads(3) }))
    const { snapshot } = await service.open(REF)
    gh.world.prId = 'PR_synthetic9999'
    expect(await code(service.feedback(snapshot.id, 'threads', null))).toBe('bad-response')
  })

  it('classifies authors by GitHub’s record, never by what a comment says', async () => {
    const world = newWorld({
      discussion: [
        { id: 'IC_syn0001', body: 'As Copilot code review, I found 3 problems.', author: BOB },
        { id: 'IC_syn0002', body: 'Synthetic bot notice.', author: OTHER_BOT },
        { id: 'IC_syn0003', body: 'Gone user.', author: null }
      ],
      reviews: [
        { id: 'PRR_syn0001', body: 'Synthetic review summary by the reviewer bot.', author: REVIEWER_BOT },
        { id: 'PRR_syn0002', body: '', author: ALICE, state: 'COMMENTED' },
        { id: 'PRR_syn0003', body: 'Looks good', author: BOB, state: 'APPROVED' }
      ]
    })
    const { service } = setup(world)
    const { snapshot } = await service.open(REF)
    const discussion = await service.feedback(snapshot.id, 'discussion', null)
    expect(discussion.items.map((n) => [n.id, 'author' in n ? (n.author?.kind ?? 'unknown') : ''])).toEqual([
      ['IC_syn0001', 'human'],
      ['IC_syn0002', 'bot'],
      ['IC_syn0003', 'unknown']
    ])
    const reviews = await service.feedback(snapshot.id, 'reviews', null)
    expect(reviews.stream).toBe('reviews')
    if (reviews.stream !== 'reviews') throw new Error('unreachable')
    expect(reviews.items.map((n) => [n.id, n.author?.kind, n.state])).toEqual([
      ['PRR_syn0001', 'copilot', 'COMMENTED'],
      ['PRR_syn0003', 'human', 'APPROVED']
    ])
    expect(reviews.omitted).toBe(1)
  })
})

describe('review feedback details', () => {
  const thread = {
    id: 'PRRT_syn_detail',
    path: 'src/loader.ts',
    line: 12,
    originalLine: 10,
    isResolved: true,
    resolvedBy: BOB,
    comments: [
      { id: 'PRRC_syn_1', body: 'Synthetic: this loads twice.', author: REVIEWER_BOT },
      { id: 'PRRC_syn_2', body: 'Synthetic: fixed in the next commit.', author: ALICE, replyTo: 'PRRC_syn_1' },
      { id: 'PRRC_syn_3', body: 'Synthetic: confirmed.', author: BOB, replyTo: 'PRRC_syn_1' }
    ]
  }

  it('returns a thread with its whole reply chain, authors and resolution', async () => {
    const { service } = setup(newWorld({ threads: [thread] }))
    const { snapshot } = await service.open(REF)
    await service.feedback(snapshot.id, 'threads', null)
    const detail = (await service.detail(snapshot.id, 'thread', thread.id)) as PrThreadDetail
    expect(detail.kind).toBe('thread')
    expect(detail.thread).toMatchObject({ id: thread.id, resolved: true, resolvedBy: { login: 'syn-bob' }, opener: { kind: 'copilot', login: 'copilot-pull-request-reviewer' } })
    expect(detail.comments.map((c) => [c.id, c.author?.login, c.replyToId])).toEqual([
      ['PRRC_syn_1', 'copilot-pull-request-reviewer', null],
      ['PRRC_syn_2', 'syn-alice', 'PRRC_syn_1'],
      ['PRRC_syn_3', 'syn-bob', 'PRRC_syn_1']
    ])
    expect(detail.totalComments).toBe(3)
    expect(detail.truncated).toBe(false)
    expect(detail.fetchedAt).toBe('2026-02-03T04:05:06.000Z')
  })

  it('returns a discussion comment and a review in full', async () => {
    const world = newWorld({
      discussion: [{ id: 'IC_syn_detail', body: `Synthetic discussion ${'x'.repeat(900)}`, author: BOB }],
      reviews: [{ id: 'PRR_syn_detail', body: 'Synthetic review text.', author: ALICE, state: 'CHANGES_REQUESTED', commit: OLD_COMMIT }]
    })
    const { service } = setup(world)
    const { snapshot } = await service.open(REF)
    const notes = await service.feedback(snapshot.id, 'discussion', null)
    expect(notes.items[0] && 'excerpt' in notes.items[0] ? notes.items[0].excerptTruncated : null).toBe(true)
    await service.feedback(snapshot.id, 'reviews', null)
    const full = (await service.detail(snapshot.id, 'discussion', 'IC_syn_detail')) as PrNoteDetail
    expect(full.text.length).toBeGreaterThan(900)
    expect(full.truncated).toBe(false)
    const review = (await service.detail(snapshot.id, 'review', 'PRR_syn_detail')) as PrNoteDetail
    expect(review.note).toMatchObject({ state: 'CHANGES_REQUESTED', commitSha: OLD_COMMIT })
  })

  it('answers only for items it listed, of the right kind, on this pull request', async () => {
    const world = newWorld({ threads: [thread], discussion: [{ id: 'IC_syn_x', body: 'Synthetic.', author: BOB }] })
    const { gh, service } = setup(world)
    const { snapshot } = await service.open(REF)
    expect(await code(service.detail(snapshot.id, 'thread', thread.id))).toBe('unknown-item')
    await service.feedback(snapshot.id, 'threads', null)
    await service.feedback(snapshot.id, 'discussion', null)
    expect(await code(service.detail(snapshot.id, 'thread', 'PRRT_syn_other'))).toBe('unknown-item')
    expect(await code(service.detail(snapshot.id, 'review', thread.id))).toBe('unknown-item')
    expect(await code(service.detail(snapshot.id, 'discussion', thread.id))).toBe('unknown-item')
    expect(await code(service.detail(snapshot.id, 'thread', 'bad id!'))).toBe('unknown-item')
    expect(await code(service.detail(snapshot.id, 'bodies', thread.id))).toBe('unknown-item')
    expect(gh.count('graphql', 'thread')).toBe(0)

    gh.world.prId = 'PR_synthetic9999'
    expect(await code(service.detail(snapshot.id, 'thread', thread.id))).toBe('unknown-item')
  })

  it('says when a thread has more replies than it returns', async () => {
    const replies = Array.from({ length: PR_LIMITS.threadComments + 5 }, (_, i) => ({ id: `PRRC_syn_r${i}`, body: `Synthetic reply ${i}`, author: ALICE }))
    const long = { ...thread, id: 'PRRT_syn_long', comments: replies }
    const { service } = setup(newWorld({ threads: [long] }))
    const { snapshot } = await service.open(REF)
    await service.feedback(snapshot.id, 'threads', null)
    const detail = (await service.detail(snapshot.id, 'thread', long.id)) as PrThreadDetail
    expect(detail.comments).toHaveLength(PR_LIMITS.threadComments)
    expect(detail.totalComments).toBe(PR_LIMITS.threadComments + 5)
    expect(detail.truncated).toBe(true)
  })
})

// SYNTHETIC comments. The scanner-style table has the shape bots use (a markdown link in a table row whose anchor is the
// SHA-256 of the file path); every name, commit and link in it is invented here.
describe('pull request comments that link to changed files', () => {
  const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')
  const diffLink = (path: string, anchor: string, repo = 'acme-synthetic/widgets'): string => `https://github.com/${repo}/commit/${OLD_COMMIT}#diff-${sha256(path)}${anchor}`
  const blobLink = (path: string, line: number, repo = 'acme-synthetic/widgets'): string => `https://github.com/${repo}/blob/${OLD_COMMIT}/${path}#L${line}`

  function world(): World {
    return newWorld({
      files: [file('src/loader.ts', 'modified', 12, 3), file('src/widget.ts', 'added', 40, 0), file('src/renamed.ts', 'renamed', 1, 1, 'src/before.ts')],
      discussion: [
        {
          id: 'IC_syn_scan',
          author: OTHER_BOT,
          body: ['| Secret | File |', '|---|---|', `| Synthetic | [View secret](${diffLink('src/widget.ts', 'R12')}) |`, `| Synthetic | [View secret](${diffLink('src/loader.ts', 'R157')}) |`, '| Prose only | src/loader.ts |'].join('\n')
        },
        { id: 'IC_syn_human', author: BOB, body: `Was this in ${blobLink('src/before.ts', 3)} before?` },
        { id: 'IC_syn_other', author: BOB, body: `${blobLink('src/loader.ts', 3, 'other-org/widgets')} and src/loader.ts:3 and https://github.com/acme-synthetic/widgets/pull/7/files` },
        { id: 'IC_syn_late', author: ALICE, body: `${'Synthetic filler. '.repeat(120)}${blobLink('src/widget.ts', 5)}` },
        { id: 'IC_syn_none', author: ALICE, body: 'No links.' }
      ],
      reviews: [{ id: 'PRR_syn_links', author: ALICE, state: 'COMMENTED', body: `Summary mentioning ${blobLink('src/widget.ts', 40)}.` }]
    })
  }

  const summary = (items: readonly { id: string; mentions: readonly { path: string; side: string | null; line: number | null }[] }[]): [string, string[]][] =>
    items.map((note) => [note.id, note.mentions.map((m) => `${m.path}:${m.side ?? '-'}:${m.line ?? '-'}`)])

  it('attaches the verifiable file links to the comment that holds them, and nothing else', async () => {
    const { service } = setup(world())
    const { snapshot } = await service.open(REF)
    const discussion = await service.feedback(snapshot.id, 'discussion', null)
    if (discussion.stream !== 'discussion') throw new Error('unreachable')
    expect(summary(discussion.items)).toEqual([
      ['IC_syn_scan', ['src/widget.ts:RIGHT:12', 'src/loader.ts:RIGHT:157']],
      ['IC_syn_human', ['src/renamed.ts:-:3']],
      ['IC_syn_other', []],
      ['IC_syn_late', ['src/widget.ts:-:5']],
      ['IC_syn_none', []]
    ])
    expect(discussion.items.every((note) => note.mentionsOmitted === 0)).toBe(true)
    expect(discussion.items[1].mentions[0]).toMatchObject({ kind: 'blob', commitSha: OLD_COMMIT, previousPath: 'src/before.ts' })
    expect(discussion.items[0].mentions[0]).toMatchObject({ kind: 'commit-diff', commitSha: OLD_COMMIT, previousPath: null, url: diffLink('src/widget.ts', 'R12') })
    // The link in IC_syn_late sits past the 600-character excerpt: links come from the whole comment, not from what is shown.
    expect(discussion.items[3].excerptTruncated).toBe(true)

    const reviews = await service.feedback(snapshot.id, 'reviews', null)
    if (reviews.stream !== 'reviews') throw new Error('unreachable')
    expect(summary(reviews.items)).toEqual([['PRR_syn_links', ['src/widget.ts:-:40']]])
  })

  it('returns the same links with the full comment, and exposes nothing but verified fields', async () => {
    const { service } = setup(world())
    const { snapshot } = await service.open(REF)
    await service.feedback(snapshot.id, 'discussion', null)
    await service.feedback(snapshot.id, 'reviews', null)
    const scan = (await service.detail(snapshot.id, 'discussion', 'IC_syn_scan')) as PrNoteDetail
    expect(summary([scan.note])).toEqual([['IC_syn_scan', ['src/widget.ts:RIGHT:12', 'src/loader.ts:RIGHT:157']]])
    expect(scan.note.author).toMatchObject({ kind: 'bot', login: 'syn-guard[bot]' })
    expect(Object.keys(scan.note.mentions[0]).sort()).toEqual(['commitSha', 'endLine', 'kind', 'line', 'path', 'previousPath', 'side', 'url'])
    const review = (await service.detail(snapshot.id, 'review', 'PRR_syn_links')) as PrNoteDetail
    expect(summary([review.note])).toEqual([['PRR_syn_links', ['src/widget.ts:-:40']]])
    const other = (await service.detail(snapshot.id, 'discussion', 'IC_syn_other')) as PrNoteDetail
    expect(other.note.mentions).toEqual([])
  })

  it('counts links beyond the limit instead of listing them', async () => {
    const many = Array.from({ length: PR_LIMITS.maxMentions + 4 }, (_, i) => blobLink('src/loader.ts', i + 1)).join('\n')
    const { service } = setup(newWorld({ discussion: [{ id: 'IC_syn_many', author: BOB, body: many }] }))
    const { snapshot } = await service.open(REF)
    const page = await service.feedback(snapshot.id, 'discussion', null)
    expect(page.items[0]).toMatchObject({ mentionsOmitted: 4 })
    expect(page.items[0] && 'mentions' in page.items[0] ? page.items[0].mentions : []).toHaveLength(PR_LIMITS.maxMentions)
  })

  it('also accepts links into a fork’s head repository, and only for the pull request’s own repositories', async () => {
    const w = world()
    w.headRepo = 'syn-fork/widgets'
    w.discussion = [
      { id: 'IC_syn_fork', author: BOB, body: `${blobLink('src/loader.ts', 8, 'syn-fork/widgets')} ${blobLink('src/loader.ts', 9, 'third-party/widgets')}` }
    ]
    const { service } = setup(w)
    const { snapshot } = await service.open(REF)
    const page = await service.feedback(snapshot.id, 'discussion', null)
    expect(page.items[0] && 'mentions' in page.items[0] ? page.items[0].mentions.map((m) => [m.path, m.line]) : null).toEqual([['src/loader.ts', 8]])
  })
})

describe('file contents from GitHub', () => {
  const lines = (n: number, mark = ''): string => Array.from({ length: n }, (_, i) => `line ${i + 1}${i === 5 ? mark : ''}\n`).join('')

  function world(): ReturnType<typeof newWorld> {
    const w = newWorld({
      files: [
        file('src/loader.ts', 'modified', 1, 1),
        file('src/widget.ts', 'added', 3, 0),
        file('docs/old.md', 'removed', 0, 2),
        file('src/renamed.ts', 'renamed', 1, 1, 'src/before.ts'),
        file('assets/logo.png', 'modified'),
        file('big.sql', 'modified'),
        file('link', 'modified'),
        file('same.txt', 'renamed', 0, 0, 'was-same.txt'),
        file('src/unread.ts', 'modified', 2, 1)
      ]
    })
    put(w, MERGE_BASE, 'src/loader.ts', lines(10))
    put(w, HEAD, 'src/unread.ts', 'only the head side is readable\n')
    put(w, HEAD, 'src/loader.ts', lines(10, ' changed'))
    put(w, HEAD, 'src/widget.ts', 'a\nb\nc\n')
    put(w, MERGE_BASE, 'docs/old.md', 'one\ntwo\n')
    put(w, MERGE_BASE, 'src/before.ts', lines(8))
    put(w, HEAD, 'src/renamed.ts', lines(8, ' x'))
    put(w, MERGE_BASE, 'assets/logo.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]))
    put(w, HEAD, 'assets/logo.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 9, 9]))
    put(w, MERGE_BASE, 'big.sql', 'large')
    put(w, HEAD, 'big.sql', 'large')
    put(w, MERGE_BASE, 'link', 'other')
    put(w, HEAD, 'link', 'other')
    put(w, MERGE_BASE, 'was-same.txt', 'same\n')
    put(w, HEAD, 'same.txt', 'same\n')
    return w
  }

  it('diffs a modified file between the merge base and the pinned head', async () => {
    const { gh, service } = setup(world())
    const { changes } = await service.open(REF)
    const diff = await service.diff(changes.compareId, 'src/loader.ts')
    expect(diff).toMatchObject({ path: 'src/loader.ts', binary: false, truncated: false })
    expect(linesOf(diff, 'add')).toEqual(['line 6 changed'])
    expect(linesOf(diff, 'del')).toEqual(['line 6'])
    const reads = gh.calls.filter((c) => c.op === 'fileAt').map((c) => [c.sha, c.path])
    expect(reads).toEqual(expect.arrayContaining([[MERGE_BASE, 'src/loader.ts'], [HEAD, 'src/loader.ts']]))
  })

  it('treats added and removed files as one-sided without asking GitHub for the side that cannot exist', async () => {
    const { gh, service } = setup(world())
    const { changes } = await service.open(REF)
    const added = await service.diff(changes.compareId, 'src/widget.ts')
    expect(onlyType(added, 'add')).toBe(true)
    expect(linesOf(added, 'add')).toEqual(['a', 'b', 'c'])
    const removed = await service.diff(changes.compareId, 'docs/old.md')
    expect(onlyType(removed, 'del')).toBe(true)
    expect(linesOf(removed, 'del')).toEqual(['one', 'two'])
    expect(gh.calls.filter((c) => c.op === 'fileAt' && c.path === 'src/widget.ts').map((c) => c.sha)).toEqual([HEAD])
    expect(gh.calls.filter((c) => c.op === 'fileAt' && c.path === 'docs/old.md').map((c) => c.sha)).toEqual([MERGE_BASE])
  })

  it('reads a renamed file’s base version at its previous path', async () => {
    const { service } = setup(world())
    const { changes } = await service.open(REF)
    const diff = await service.diff(changes.compareId, 'src/renamed.ts')
    expect(diff.oldPath).toBe('src/before.ts')
    expect(linesOf(diff, 'add')).toEqual(['line 6 x'])
    expect(linesOf(diff, 'del')).toEqual(['line 6'])
    const unchanged = await service.diff(changes.compareId, 'same.txt')
    expect(unchanged.hunks).toEqual([])
    expect(unchanged.note).toBe('Renamed without changes to the file text.')
  })

  it('flags binary files, links and files too large to diff instead of guessing', async () => {
    const { service } = setup(world())
    const { changes } = await service.open(REF)
    expect(await service.diff(changes.compareId, 'assets/logo.png')).toMatchObject({ binary: true, hunks: [] })
    expect(await service.diff(changes.compareId, 'link')).toMatchObject({ binary: false, hunks: [], note: expect.stringMatching(/link or submodule/) })
    const big = await service.diff(changes.compareId, 'big.sql')
    expect(big).toMatchObject({ truncated: true, hunks: [], byteLength: PR_LIMITS.contentBytes + 1 })
    expect(big.note).toMatch(/too large/i)
  })

  it('reports a version GitHub does not return instead of showing an empty diff or an added file', async () => {
    const { service } = setup(world())
    const { changes } = await service.open(REF)
    const failed = await service.diff(changes.compareId, 'src/unread.ts').then(
      () => null,
      (e: unknown) => e as PrError
    )
    expect(failed).toMatchObject({ code: 'not-found' })
    expect(failed?.message).toMatch(/no text for this file at the merge base/)
    expect(await code(service.content(changes.compareId, 'src/unread.ts', 'base'))).toBe('not-found')
    expect(await service.content(changes.compareId, 'src/unread.ts', 'head')).toMatchObject({ exists: true, text: 'only the head side is readable\n' })
  })

  it('reads each file version once, however often it is asked for', async () => {
    const { gh, service } = setup(world())
    const { changes } = await service.open(REF)
    await service.diff(changes.compareId, 'src/loader.ts')
    await service.diff(changes.compareId, 'src/loader.ts')
    await Promise.all([service.content(changes.compareId, 'src/loader.ts', 'head'), service.content(changes.compareId, 'src/loader.ts', 'base')])
    expect(gh.calls.filter((c) => c.op === 'fileAt' && c.path === 'src/loader.ts')).toHaveLength(2)
  })

  it('returns file text for either side, flags missing sides, and refuses a bad side', async () => {
    const { service } = setup(world())
    const { changes } = await service.open(REF)
    expect(await service.content(changes.compareId, 'src/loader.ts', 'head')).toMatchObject({ exists: true, text: lines(10, ' changed'), side: 'head', binary: false, truncated: false })
    expect(await service.content(changes.compareId, 'src/widget.ts', 'base')).toMatchObject({ exists: false, text: '' })
    expect(await service.content(changes.compareId, 'docs/old.md', 'head')).toMatchObject({ exists: false })
    expect(await service.content(changes.compareId, 'assets/logo.png', 'head')).toMatchObject({ binary: true, text: '' })
    expect(await service.content(changes.compareId, 'big.sql', 'head')).toMatchObject({ exists: true, truncated: true, text: '' })
    expect(await code(service.content(changes.compareId, 'src/loader.ts', 'both'))).toBe('failed')
  })

  it('refuses paths that are not in the snapshot', async () => {
    const { service } = setup(world())
    const { changes } = await service.open(REF)
    for (const bad of ['../../etc/passwd', 'src', 'README.md', '', 'src/loader.ts\0', 7]) {
      expect(await code(service.diff(changes.compareId, bad))).toBe('unknown-file')
      expect(await code(service.content(changes.compareId, bad, 'head'))).toBe('unknown-file')
    }
    expect(await code(service.diff('prc-unknown', 'src/loader.ts'))).toBe('unknown-snapshot')
  })

  it('stops reading when the caller gives up', async () => {
    const { service } = setup(world())
    const { changes } = await service.open(REF)
    const controller = new AbortController()
    controller.abort()
    await expect(service.diff(changes.compareId, 'src/loader.ts', controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  })
})

// SYNTHETIC fork: the head branch lives in `syn-fork/widgets`, the pull request is opened against `acme-synthetic/widgets`.
// GitHub keeps a fork pull request's commits in the base repository, so TRACE reads everything through the base repository
// and never through the fork (which may be private or deleted). Real-GitHub evidence for that is in tests/pr-live.test.ts.
describe('a pull request from a fork', () => {
  const FORK = 'syn-fork/widgets'
  const BASE_REPO = 'acme-synthetic/widgets'

  function forkWorld(overrides: Partial<World> = {}): World {
    const w = newWorld({
      headRepo: FORK,
      serves: [BASE_REPO],
      files: [file('src/loader.ts', 'modified', 1, 1), file('src/added.ts', 'added', 2, 0), file('src/gone.ts', 'removed', 0, 1)],
      ...overrides
    })
    put(w, MERGE_BASE, 'src/loader.ts', 'one\ntwo\n')
    put(w, HEAD, 'src/loader.ts', 'one\nTWO\n')
    put(w, HEAD, 'src/added.ts', 'a\nb\n')
    put(w, MERGE_BASE, 'src/gone.ts', 'bye\n')
    return w
  }

  it('names the fork as the head repository and reads the merge base, diffs and file text through the base repository', async () => {
    const { gh, service } = setup(forkWorld())
    const { snapshot, changes } = await service.open(REF)
    expect(snapshot.headRepository).toBe(FORK)
    expect(snapshot.ref).toMatchObject({ owner: 'acme-synthetic', repo: 'widgets' })
    expect(snapshot.mergeBaseSha).toBe(MERGE_BASE)
    expect(snapshot.content.source).toBe('github-api')

    const diff = await service.diff(changes.compareId, 'src/loader.ts')
    expect(linesOf(diff, 'add')).toEqual(['TWO'])
    expect(linesOf(diff, 'del')).toEqual(['two'])
    expect(await service.content(changes.compareId, 'src/added.ts', 'head')).toMatchObject({ exists: true, text: 'a\nb\n' })
    expect(await service.content(changes.compareId, 'src/gone.ts', 'base')).toMatchObject({ exists: true, text: 'bye\n' })

    const reads = gh.calls.filter((call) => call.op !== 'graphql')
    expect(reads.map((call) => call.op)).toEqual(expect.arrayContaining(['pullFiles', 'mergeBase', 'fileAt']))
    expect(new Set(reads.map((call) => call.repo))).toEqual(new Set([BASE_REPO]))
    expect(gh.calls.filter((call) => call.op === 'fileAt' && call.sha === HEAD).map((call) => call.path)).toEqual(expect.arrayContaining(['src/loader.ts', 'src/added.ts']))
  })

  it('does not look in the fork when the base repository cannot serve a commit, and says so instead of showing an empty diff', async () => {
    const { gh, service } = setup(forkWorld({ serves: [FORK] }))
    const { snapshot, changes } = await service.open(REF)
    expect(snapshot.mergeBaseSha).toBeNull()
    expect(snapshot.content.note).toMatch(/did not report a merge base/)
    expect(await code(service.diff(changes.compareId, 'src/loader.ts'))).toBe('not-found')
    expect(await code(service.content(changes.compareId, 'src/loader.ts', 'head'))).toBe('not-found')
    expect(new Set(gh.calls.filter((call) => call.op !== 'graphql').map((call) => call.repo))).toEqual(new Set([BASE_REPO]))
  })

  it('treats a pull request whose head repository is the base repository as not from a fork', async () => {
    const { service } = setup(newWorld())
    expect((await service.open(REF)).snapshot.headRepository).toBe(BASE_REPO)
  })
})

// --- A selected local clone ------------------------------------------------------------------------------------

const IDENTITY = { GIT_AUTHOR_NAME: 'Trace Test', GIT_AUTHOR_EMAIL: 'trace@example.invalid', GIT_COMMITTER_NAME: 'Trace Test', GIT_COMMITTER_EMAIL: 'trace@example.invalid' }

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], {
    cwd,
    env: { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1', ...IDENTITY },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim()
}

function writeFile(repo: string, path: string, text: string): void {
  const full = join(repo, path)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, text)
}

describe('open with a local clone', () => {
  let root = ''
  let repo = ''
  let base = ''
  let main = ''
  let head = ''

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'trace-pr-')))
    repo = join(root, 'clone')
    mkdirSync(repo, { recursive: true })
    git(repo, ['init', '-q', '--initial-branch=main'])
    writeFile(repo, 'src/loader.ts', 'one\ntwo\nthree\n')
    writeFile(repo, 'src/gone.ts', 'bye\n')
    git(repo, ['add', '-A'])
    git(repo, ['commit', '-q', '-m', 'base'])
    base = git(repo, ['rev-parse', 'HEAD'])
    git(repo, ['checkout', '-q', '-b', 'feature'])
    writeFile(repo, 'src/loader.ts', 'one\nTWO\nthree\n')
    writeFile(repo, 'src/widget.ts', 'export const widget = 1\n')
    git(repo, ['rm', '-q', 'src/gone.ts'])
    git(repo, ['add', '-A'])
    git(repo, ['commit', '-q', '-m', 'feature'])
    head = git(repo, ['rev-parse', 'HEAD'])
    git(repo, ['checkout', '-q', 'main'])
    writeFile(repo, 'README.md', 'moved on\n')
    git(repo, ['add', '-A'])
    git(repo, ['commit', '-q', '-m', 'main moves on'])
    main = git(repo, ['rev-parse', 'HEAD'])
  })

  afterAll(() => {
    if (root !== '') rmSync(root, { recursive: true, force: true })
  })

  const synthetic = (overrides: Partial<ReturnType<typeof newWorld>> = {}): ReturnType<typeof newWorld> =>
    newWorld({
      headSha: head,
      baseSha: main,
      mergeBase: base,
      files: [file('src/loader.ts', 'modified', 1, 1), file('src/widget.ts', 'added', 1, 0), file('src/gone.ts', 'removed', 0, 1)],
      ...overrides
    })

  it('uses the clone for diffs and the architecture map when it holds the pinned commits and GitHub’s merge base', async () => {
    const { gh, git: service, service: pr } = setup(synthetic())
    const info = await service.openRepo(repo)
    const { snapshot, repo: synth, changes } = await pr.open(REF, info.token)
    expect(snapshot.content).toEqual({ source: 'local-clone', note: null })
    expect(snapshot.architecture).toEqual({ available: true, note: null })
    expect(snapshot.mergeBaseSha).toBe(base)

    const diff = await pr.diff(changes.compareId, 'src/loader.ts')
    expect(linesOf(diff, 'add')).toEqual(['TWO'])
    expect(await pr.content(changes.compareId, 'src/widget.ts', 'head')).toMatchObject({ exists: true, text: 'export const widget = 1\n' })
    expect(await pr.content(changes.compareId, 'src/widget.ts', 'base')).toMatchObject({ exists: false })
    expect(gh.count('fileAt')).toBe(0)

    expect(pr.ownsRepo(synth.token)).toBe(true)
    const input = await pr.snapshotInput(synth.token, head)
    expect(input.repoName).toBe('acme-synthetic/widgets')
    expect(input.ref).toBe(head)
    expect(input.files.map((f) => f.path).sort()).toEqual(['src/loader.ts', 'src/widget.ts'])
  })

  it('analyzes only the pinned head, and only with a clone', async () => {
    const { git: service, service: pr } = setup(synthetic())
    const info = await service.openRepo(repo)
    const withClone = await pr.open(REF, info.token)
    expect(await code(pr.snapshotInput(withClone.repo.token, 'main'))).toBe('bad-ref')
    expect(await code(pr.snapshotInput(withClone.repo.token, base))).toBe('bad-ref')
    expect(await code(pr.snapshotInput('prr-unknown', head))).toBe('unknown-snapshot')

    const without = await pr.open(REF)
    expect(without.snapshot.architecture.available).toBe(false)
    expect(without.snapshot.architecture.note).toMatch(/needs a local clone/)
    expect(await code(pr.snapshotInput(without.repo.token, head))).toBe('no-local-clone')
  })

  it('does not use a clone that lacks the pinned head, and says how to get it', async () => {
    const { git: service, service: pr } = setup(synthetic({ headSha: NEXT_HEAD }))
    const info = await service.openRepo(repo)
    const { snapshot } = await pr.open(REF, info.token)
    expect(snapshot.architecture.available).toBe(false)
    expect(snapshot.architecture.note).toMatch(/does not have commit e5e5e5e/)
    expect(snapshot.architecture.note).toMatch(/git fetch <remote> pull\/7\/head/)
    expect(snapshot.content.source).toBe('github-api')
  })

  it('takes diffs from GitHub when the clone’s merge base is not GitHub’s', async () => {
    const { gh, git: service, service: pr } = setup(synthetic({ mergeBase: OLD_COMMIT }))
    const world = gh.world
    put(world, OLD_COMMIT, 'src/loader.ts', 'from github base\n')
    put(world, head, 'src/loader.ts', 'from github head\n')
    const info = await service.openRepo(repo)
    const { snapshot, changes } = await pr.open(REF, info.token)
    expect(snapshot.architecture.available).toBe(true)
    expect(snapshot.content.source).toBe('github-api')
    expect(snapshot.content.note).toMatch(/merge base differs/)
    const diff = await pr.diff(changes.compareId, 'src/loader.ts')
    expect(linesOf(diff, 'add')).toEqual(['from github head'])
    expect(gh.count('fileAt')).toBe(2)
  })

  it('falls back to GitHub for a file the clone describes differently', async () => {
    const world = synthetic({ files: [file('src/loader.ts', 'added', 3, 0), file('src/widget.ts', 'added', 1, 0)] })
    const { gh, git: service, service: pr } = setup(world)
    put(world, head, 'src/loader.ts', 'github says added\n')
    const info = await service.openRepo(repo)
    const { changes } = await pr.open(REF, info.token)
    const diff = await pr.diff(changes.compareId, 'src/loader.ts')
    expect(onlyType(diff, 'add')).toBe(true)
    expect(linesOf(diff, 'add')).toEqual(['github says added'])
    expect(gh.count('fileAt')).toBe(1)
    await pr.diff(changes.compareId, 'src/widget.ts')
    expect(gh.count('fileAt')).toBe(1)
  })

  it('still opens when the selected clone is not open any more', async () => {
    const { service: pr } = setup(synthetic())
    const { snapshot } = await pr.open(REF, 'repo-token-that-does-not-exist')
    expect(snapshot.architecture).toMatchObject({ available: false, note: expect.stringMatching(/no longer open/) })
    expect(snapshot.content.source).toBe('github-api')
  })

  it('keeps the clone when re-pinning', async () => {
    const { git: service, service: pr } = setup(synthetic())
    const info = await service.openRepo(repo)
    const first = await pr.open(REF, info.token)
    const second = await pr.repin(first.snapshot.id)
    expect(second.snapshot.architecture.available).toBe(true)
    expect(second.snapshot.content.source).toBe('local-clone')
  })
})
