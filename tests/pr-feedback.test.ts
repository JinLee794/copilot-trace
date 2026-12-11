// How GitHub's review records become what TRACE shows: references, authors, anchors, pins, filters and pages.
// All data is SYNTHETIC (see tests/prFixtures.ts): invented logins, ids, commits, paths and comments.
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { FileDiff } from '../src/core/gitTypes'
import { parsePrReference, prKey, prWebUrl, shortSha, type PrThread } from '../src/core/pr'
import {
  DEFAULT_PR_FILTERS,
  buildPathIndex,
  classifyActor,
  cleanText,
  countThreads,
  diffRowOf,
  isEmptyReviewWrapper,
  lineMarksFor,
  mentionsByPath,
  noteMatches,
  normalizeComment,
  normalizeNote,
  parseNotesPage,
  parseThreadsPage,
  pinsByPath,
  safeUrl,
  sumPins,
  threadMatches,
  threadTarget
} from '../src/core/prFeedback'
import { buildMentionContext } from '../src/core/prMentions'
import { ALICE, BOB, FakeGitHub, HEAD, OLD_COMMIT, OTHER_BOT, REVIEWER_BOT, manyThreads, newWorld, type SynThread } from './prFixtures'

const VARS = { owner: 'acme-synthetic', name: 'widgets', number: 7 }
const CTX = { headSha: HEAD, repoUrl: 'https://github.com/acme-synthetic/widgets' }
const FETCHED = '2026-02-01T00:00:00.000Z'

const synthetic = (id: string, over: Partial<SynThread> = {}): SynThread => ({
  id: `PRRT_${id}`,
  path: 'src/loader.ts',
  line: 12,
  originalLine: 12,
  comments: [{ id: `PRRC_${id}`, body: `Synthetic comment ${id}`, author: ALICE }],
  ...over
})

/** Runs synthetic threads through the same raw shape GitHub's query returns, then through the parser. */
async function parsed(threads: SynThread[]): Promise<PrThread[]> {
  const gh = new FakeGitHub(newWorld({ threads }))
  const data = await gh.graphql('github.com', 'threads', { ...VARS, first: 100 })
  return parseThreadsPage(data, CTX, FETCHED).items
}

describe('parsePrReference', () => {
  const ref = { host: 'github.com', owner: 'acme-synthetic', repo: 'widgets', number: 7 }

  it('accepts the forms people paste', () => {
    for (const text of [
      'https://github.com/acme-synthetic/widgets/pull/7',
      'https://github.com/acme-synthetic/widgets/pull/7/files?diff=split#diff-abc',
      'github.com/acme-synthetic/widgets/pull/7',
      'acme-synthetic/widgets/pull/7',
      'acme-synthetic/widgets#7',
      '  https://github.com/acme-synthetic/widgets/pull/7/  '
    ]) {
      expect(parsePrReference(text), text).toEqual(ref)
    }
  })

  it('takes the host from the reference, or from the default host', () => {
    expect(parsePrReference('https://ghe.example.com/acme-synthetic/widgets/pull/7')).toEqual({ ...ref, host: 'ghe.example.com' })
    expect(parsePrReference('acme-synthetic/widgets#7', 'ghe.example.com')).toEqual({ ...ref, host: 'ghe.example.com' })
    expect(parsePrReference('HTTPS://GitHub.com/acme-synthetic/widgets/pull/7')).toEqual(ref)
  })

  it('rejects everything else', () => {
    for (const text of [
      '',
      '   ',
      'http://github.com/acme-synthetic/widgets/pull/7',
      'ssh://github.com/acme-synthetic/widgets/pull/7',
      'https://user:secret@github.com/acme-synthetic/widgets/pull/7',
      'https://github.com/acme-synthetic/widgets/issues/7',
      'https://github.com/acme-synthetic/widgets/pull/seven',
      'https://github.com/acme-synthetic/widgets/pull/0',
      'acme-synthetic/widgets#0',
      'acme-synthetic/widgets#99999999999',
      'acme-synthetic/widgets#2147483648',
      'acme-synthetic/../pull/7',
      'acme-synthetic/widgets/pull/7 extra words',
      `https://github.com/acme-synthetic/widgets/pull/7?${'x'.repeat(600)}`,
      'widgets#7',
      'javascript:alert(1)'
    ]) {
      expect(parsePrReference(text), text).toBeNull()
    }
  })

  it('builds a stable key, a web link and a short revision label', () => {
    expect(prKey(ref)).toBe('github.com/acme-synthetic/widgets#7')
    expect(prWebUrl(ref)).toBe('https://github.com/acme-synthetic/widgets/pull/7')
    expect(shortSha(HEAD)).toBe('a1a1a1a')
    expect(shortSha(null)).toBe('–')
  })
})

describe('text and links', () => {
  it('removes control characters and bidirectional overrides but keeps line breaks and tabs', () => {
    expect(cleanText('a\u202Eb\u0000c\r\nd\te\u2066f', 100)).toEqual({ text: 'abc\nd\tef', truncated: false })
  })

  it('cuts at the limit without splitting a surrogate pair', () => {
    expect(cleanText('😀😀😀', 3)).toEqual({ text: '😀', truncated: true })
    expect(cleanText('abcdef', 3)).toEqual({ text: 'abc', truncated: true })
    expect(cleanText(undefined, 3)).toEqual({ text: '', truncated: false })
  })

  it('keeps https links whole or drops them', () => {
    expect(safeUrl('https://github.com/acme-synthetic/widgets/pull/7#discussion_r1')).toBe('https://github.com/acme-synthetic/widgets/pull/7#discussion_r1')
    for (const bad of ['http://github.com/x', 'javascript:alert(1)', 'https://user:pw@github.com/x', 'file:///etc/passwd', '/relative', '', 42, null, `https://github.com/${'a'.repeat(900)}`]) {
      expect(safeUrl(bad), String(bad)).toBeNull()
    }
  })
})

describe('authors come from GitHub’s record, never from prose', () => {
  const record = (login: string, type?: string) => ({ __typename: type, login, url: `https://github.com/${login}` })

  it('marks Copilot only for a Bot account with one of GitHub’s Copilot logins', () => {
    for (const login of ['copilot-pull-request-reviewer', 'copilot-pull-request-reviewer[bot]', 'copilot-swe-agent', 'Copilot']) {
      expect(classifyActor(record(login, 'Bot'))?.kind, login).toBe('copilot')
    }
  })

  it('does not call a person Copilot because of the name, nor a bot Copilot because of a similar name', () => {
    expect(classifyActor(record('copilot', 'User'))?.kind).toBe('human')
    expect(classifyActor(record('copilot-reviewer-clone', 'Bot'))?.kind).toBe('bot')
    expect(classifyActor(record('dependabot[bot]', 'Bot'))?.kind).toBe('bot')
  })

  it('classifies other account types and records it cannot use', () => {
    expect(classifyActor(record('syn-alice', 'User'))?.kind).toBe('human')
    expect(classifyActor(record('syn-org', 'Organization'))?.kind).toBe('human')
    expect(classifyActor(record('syn-ghost', 'Mannequin'))?.kind).toBe('human')
    expect(classifyActor(record('syn-who'))?.kind).toBe('unknown')
    expect(classifyActor(null)).toBeNull()
    expect(classifyActor({ __typename: 'User' })).toBeNull()
    expect(classifyActor({ __typename: 'User', login: 'syn-alice', url: 'javascript:alert(1)' })?.url).toBeNull()
  })

  it('keeps the exact login, including a bot suffix', () => {
    expect(classifyActor(record('copilot-pull-request-reviewer[bot]', 'Bot'))).toMatchObject({ login: 'copilot-pull-request-reviewer[bot]', type: 'Bot' })
  })
})

describe('comments and notes', () => {
  const raw = {
    id: 'PRRC_syn1',
    url: 'https://github.com/acme-synthetic/widgets/pull/7#discussion_r1',
    body: 'Synthetic body',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-02T00:00:00Z',
    lastEditedAt: '2026-01-02T00:00:00Z',
    isMinimized: true,
    minimizedReason: 'OUTDATED',
    authorAssociation: 'MEMBER',
    replyTo: { id: 'PRRC_syn0' },
    pullRequestReview: { state: 'COMMENTED' },
    commit: { oid: HEAD.toUpperCase() },
    originalCommit: { oid: OLD_COMMIT },
    author: { __typename: 'User', login: 'syn-alice', url: 'https://github.com/syn-alice' }
  }

  it('keeps what GitHub recorded about one reply', () => {
    expect(normalizeComment(raw)).toEqual({
      id: 'PRRC_syn1',
      url: 'https://github.com/acme-synthetic/widgets/pull/7#discussion_r1',
      author: { login: 'syn-alice', type: 'User', kind: 'human', url: 'https://github.com/syn-alice' },
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-02T00:00:00Z',
      edited: true,
      association: 'MEMBER',
      minimized: true,
      minimizedReason: 'OUTDATED',
      replyToId: 'PRRC_syn0',
      reviewState: 'COMMENTED',
      text: 'Synthetic body',
      truncated: false,
      commitSha: HEAD,
      originalCommitSha: OLD_COMMIT
    })
  })

  it('drops what it cannot trust and says when text was cut', () => {
    expect(normalizeComment({ ...raw, id: 'no id!' })).toBeNull()
    expect(normalizeComment({ ...raw, id: undefined })).toBeNull()
    expect(normalizeComment({ ...raw, commit: { oid: 'abc' }, createdAt: 'yesterday', authorAssociation: 'member', url: 'http://x' })).toMatchObject({
      commitSha: null,
      createdAt: null,
      association: null,
      url: null
    })
    expect(normalizeComment({ ...raw, body: 'x'.repeat(50) }, 10)).toMatchObject({ text: 'x'.repeat(10), truncated: true })
  })

  it('reads a review’s time from when it was submitted and a discussion comment’s from when it was created', () => {
    const review = normalizeNote('review', { id: 'PRR_syn1', state: 'APPROVED', submittedAt: '2026-01-03T00:00:00Z', createdAt: '2026-01-02T00:00:00Z', commit: { oid: HEAD }, body: 'Looks fine', author: raw.author })
    expect(review).toMatchObject({ kind: 'review', state: 'APPROVED', createdAt: '2026-01-03T00:00:00Z', commitSha: HEAD, excerpt: 'Looks fine' })
    const note = normalizeNote('discussion', { id: 'IC_syn1', createdAt: '2026-01-02T00:00:00Z', submittedAt: '2026-01-09T00:00:00Z', body: 'x'.repeat(700), author: raw.author })
    expect(note).toMatchObject({ kind: 'discussion', state: null, createdAt: '2026-01-02T00:00:00Z', commitSha: null, excerptTruncated: true })
    expect(note?.excerpt).toHaveLength(600)
  })

  it('treats a COMMENTED review with no text as a wrapper around inline comments, and nothing else', () => {
    expect(isEmptyReviewWrapper({ state: 'COMMENTED', body: '' })).toBe(true)
    expect(isEmptyReviewWrapper({ state: 'COMMENTED', body: ' \n ' })).toBe(true)
    expect(isEmptyReviewWrapper({ state: 'COMMENTED', body: 'Please look at this.' })).toBe(false)
    expect(isEmptyReviewWrapper({ state: 'APPROVED', body: '' })).toBe(false)
    expect(isEmptyReviewWrapper({ state: 'CHANGES_REQUESTED', body: '' })).toBe(false)
  })
})

describe('anchors', () => {
  it('gives a line on the pinned head only to a thread GitHub anchors there', async () => {
    const [t] = await parsed([synthetic('cur', { startLine: 10, line: 14, originalStartLine: 10, originalLine: 14 })])
    expect(t.anchor).toMatchObject({
      state: 'current',
      path: 'src/loader.ts',
      side: 'RIGHT',
      line: 14,
      startLine: 10,
      commitSha: HEAD,
      originalCommitSha: OLD_COMMIT,
      originalUrl: `https://github.com/acme-synthetic/widgets/blob/${OLD_COMMIT}/src/loader.ts#L10-L14`
    })
  })

  it('gives an outdated thread no line on the pinned head, only where it was, with a link to that revision', async () => {
    // GitHub normally sends no line for an outdated thread; TRACE must not show one even if a record carries it.
    const [t] = await parsed([synthetic('old', { isOutdated: true, line: 14, startLine: 13, originalLine: 20 })])
    expect(t.outdated).toBe(true)
    expect(t.anchor).toMatchObject({ state: 'outdated', line: null, startLine: null, originalLine: 20, originalUrl: `https://github.com/acme-synthetic/widgets/blob/${OLD_COMMIT}/src/loader.ts#L20` })
  })

  it('does not trust the line of a thread attached to another revision, even when GitHub does not call it outdated', async () => {
    const [t] = await parsed([synthetic('other', { comments: [{ id: 'PRRC_other', body: 'Synthetic', author: ALICE, commit: OLD_COMMIT }] })])
    expect(t.outdated).toBe(false)
    expect(t.anchor).toMatchObject({ state: 'other-revision', line: null, commitSha: OLD_COMMIT })
  })

  it('keeps a comment on the whole file at the file', async () => {
    const [t] = await parsed([synthetic('file', { subjectType: 'FILE', line: null, originalLine: null })])
    expect(t.anchor).toMatchObject({ state: 'file', line: null, path: 'src/loader.ts' })
  })

  it('keeps the side, and links no original revision for a comment on the base side', async () => {
    const [t] = await parsed([synthetic('left', { diffSide: 'LEFT', line: 9, originalLine: 9 })])
    expect(t.anchor).toMatchObject({ state: 'current', side: 'LEFT', line: 9, originalUrl: null })
  })

  it('encodes the path in the original-revision link', async () => {
    const [t] = await parsed([synthetic('odd', { isOutdated: true, line: null, path: 'src/a b/c#d.ts' })])
    expect(t.anchor.originalUrl).toBe(`https://github.com/acme-synthetic/widgets/blob/${OLD_COMMIT}/src/a%20b/c%23d.ts#L12`)
  })

  it('records who opened and who answered last, with the reply count', async () => {
    const [t] = await parsed([
      synthetic('chain', {
        isResolved: true,
        resolvedBy: BOB,
        comments: [
          { id: 'PRRC_c1', body: 'Synthetic question', author: REVIEWER_BOT },
          { id: 'PRRC_c2', body: 'Synthetic answer', author: ALICE, replyTo: 'PRRC_c1' }
        ]
      })
    ])
    expect(t).toMatchObject({
      resolved: true,
      commentCount: 2,
      opener: { login: 'copilot-pull-request-reviewer', kind: 'copilot' },
      latestAuthor: { login: 'syn-alice', kind: 'human' },
      resolvedBy: { login: 'syn-bob' }
    })
  })
})

describe('pages', () => {
  it('pages 30 threads at a time and ends with no cursor', async () => {
    const gh = new FakeGitHub(newWorld({ threads: manyThreads(75) }))
    const page = async (after?: string) => parseThreadsPage(await gh.graphql('github.com', 'threads', { ...VARS, first: 30, after }), CTX, FETCHED)
    const first = await page()
    const second = await page(first.nextCursor ?? undefined)
    const third = await page(second.nextCursor ?? undefined)
    expect([first.items.length, second.items.length, third.items.length]).toEqual([30, 30, 15])
    expect([first.totalCount, second.totalCount, third.totalCount]).toEqual([75, 75, 75])
    expect([first.nextCursor, second.nextCursor, third.nextCursor]).toEqual(['c-30', 'c-60', null])
    expect(new Set([...first.items, ...second.items, ...third.items].map((t) => t.id)).size).toBe(75)
  })

  it('skips records without a usable id, drops repeats and survives an empty or malformed answer', () => {
    const node = (id: unknown) => ({ id, isResolved: false, path: 'src/loader.ts', head: { totalCount: 1, nodes: [{ id: `PRRC_${String(id)}`, body: 'Synthetic' }] } })
    const data = { repository: { pullRequest: { reviewThreads: { totalCount: 5, pageInfo: { hasNextPage: true, endCursor: 'cursor-1' }, nodes: [null, 'text', node(undefined), node('bad id!'), node('PRRT_ok1'), node('PRRT_ok1')] } } } }
    const page = parseThreadsPage(data, CTX, FETCHED)
    expect(page.items.map((t) => t.id)).toEqual(['PRRT_ok1'])
    expect(page).toMatchObject({ stream: 'threads', totalCount: 5, nextCursor: 'cursor-1', fetchedAt: FETCHED })
    expect(parseThreadsPage(undefined, CTX, FETCHED)).toMatchObject({ items: [], totalCount: 0, nextCursor: null })
    expect(parseNotesPage('discussion', { repository: null }, FETCHED)).toMatchObject({ items: [], totalCount: 0, nextCursor: null })
  })

  it('leaves out reviews that only wrap inline comments, and says how many', () => {
    const review = (id: string, state: string, body: string) => ({ id, state, body, url: 'https://github.com/acme-synthetic/widgets/pull/7#pullrequestreview-1', submittedAt: '2026-01-03T00:00:00Z', author: { __typename: 'User', login: 'syn-alice' } })
    const data = {
      repository: {
        pullRequest: {
          reviews: {
            totalCount: 4,
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [review('PRR_a', 'COMMENTED', ''), review('PRR_b', 'COMMENTED', '  \n'), review('PRR_c', 'APPROVED', ''), review('PRR_d', 'CHANGES_REQUESTED', 'Synthetic: please look at the loader.')]
          }
        }
      }
    }
    const page = parseNotesPage('reviews', data, FETCHED)
    expect(page.items.map((n) => [n.id, n.state])).toEqual([
      ['PRR_c', 'APPROVED'],
      ['PRR_d', 'CHANGES_REQUESTED']
    ])
    expect(page).toMatchObject({ omitted: 2, totalCount: 4, nextCursor: null })
  })

  it('never ties a discussion comment to a file, however many files its prose names', async () => {
    const world = newWorld({
      discussion: [
        { id: 'IC_guard', body: `Synthetic scanner report: tests/core-helpers.test.ts at ${OLD_COMMIT} line 157 and src/loader.ts line 12.`, author: OTHER_BOT },
        { id: 'IC_alice', body: 'Synthetic: I drafted this reply with Copilot.', author: ALICE }
      ]
    })
    const data = await new FakeGitHub(world).graphql('github.com', 'discussion', { ...VARS, first: 30 })
    const page = parseNotesPage('discussion', data, FETCHED)
    expect(page.items.map((n) => [n.id, n.author?.kind])).toEqual([
      ['IC_guard', 'bot'],
      ['IC_alice', 'human']
    ])
    for (const note of page.items) {
      expect(note).not.toHaveProperty('path')
      expect(note).not.toHaveProperty('line')
      expect(note.kind).toBe('discussion')
    }
    expect(page.items[0].excerpt).toContain('tests/core-helpers.test.ts')
  })
})

describe('pins, marks and targets', () => {
  const index = buildPathIndex([{ path: 'src/loader.ts' }, { path: 'src/widget.ts', oldPath: 'src/old-widget.ts' }, { path: 'docs/guide.md' }])

  async function board(): Promise<PrThread[]> {
    return parsed([
      synthetic('t1', { comments: [{ id: 'PRRC_t1', body: 'Synthetic', author: REVIEWER_BOT }] }),
      synthetic('t2', { isResolved: true, isOutdated: true, line: null, originalLine: 30 }),
      synthetic('t3', { path: 'src/old-widget.ts', comments: [{ id: 'PRRC_t3', body: 'Synthetic', author: OTHER_BOT, commit: OLD_COMMIT }] }),
      synthetic('t4', { path: 'not/in/the/pull-request.ts' }),
      synthetic('t5', { subjectType: 'FILE', line: null, originalLine: null }),
      synthetic('t6', { isResolved: true, comments: [{ id: 'PRRC_t6', body: 'Synthetic', author: OTHER_BOT }] }),
      synthetic('t7', { diffSide: 'LEFT', line: 12, originalLine: 12 })
    ])
  }

  it('lets the current path win over a previous path of another file', () => {
    const reused = buildPathIndex([{ path: 'a.ts', oldPath: 'b.ts' }, { path: 'b.ts' }])
    expect(reused.get('b.ts')).toBe('b.ts')
    expect(index.get('src/old-widget.ts')).toBe('src/widget.ts')
  })

  it('counts loaded threads per file and reports the ones no changed file owns', async () => {
    const { byPath, unplaced } = pinsByPath(await board(), index)
    expect(unplaced).toBe(1)
    expect(byPath.get('src/loader.ts')).toEqual({ total: 5, open: 3, resolved: 2, stale: 1, onLines: 3, copilot: 1, bot: 1, human: 3, unknown: 0 })
    expect(byPath.get('src/widget.ts')).toEqual({ total: 1, open: 1, resolved: 0, stale: 1, onLines: 0, copilot: 0, bot: 1, human: 0, unknown: 0 })
    expect(byPath.has('docs/guide.md')).toBe(false)
    expect(sumPins(byPath.values())).toMatchObject({ total: 6, stale: 2, onLines: 3 })
  })

  it('marks lines only for threads with a current line, by side, and groups threads on one line', async () => {
    const marks = lineMarksFor('src/loader.ts', await board(), index)
    expect([...marks.keys()].sort()).toEqual(['LEFT:12', 'RIGHT:12'])
    const right = marks.get('RIGHT:12')
    expect(right).toMatchObject({ side: 'RIGHT', line: 12, open: 1, resolved: 1, copilot: 1, bot: 1, human: 0 })
    expect(right?.threads).toHaveLength(2)
    expect(marks.get('LEFT:12')).toMatchObject({ open: 1, human: 1 })
    expect(lineMarksFor('src/widget.ts', await board(), index).size).toBe(0)
  })

  it('sends a thread to its file, and to its line only when it has a current one', async () => {
    const threads = await board()
    const byId = (id: string) => threads.find((t) => t.id === `PRRT_${id}`) as PrThread
    expect(threadTarget(byId('t1'), index)).toEqual({ path: 'src/loader.ts', side: 'RIGHT', line: 12 })
    expect(threadTarget(byId('t2'), index)).toEqual({ path: 'src/loader.ts', side: null, line: null })
    expect(threadTarget(byId('t3'), index)).toEqual({ path: 'src/widget.ts', side: null, line: null })
    expect(threadTarget(byId('t5'), index)).toEqual({ path: 'src/loader.ts', side: null, line: null })
    expect(threadTarget(byId('t4'), index)).toBeNull()
  })

  it('finds the row of a line in a flattened diff, counting hunk headers, and none for a line it does not show', () => {
    const hunk = (header: string, lines: FileDiff['hunks'][number]['lines']) => ({ header, oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines })
    const diff: FileDiff = {
      path: 'src/loader.ts',
      binary: false,
      truncated: false,
      byteLength: 100,
      hunks: [
        hunk('@@ -10,3 +10,3 @@', [
          { type: 'context', text: 'a', oldNo: 10, newNo: 10 },
          { type: 'del', text: 'b', oldNo: 11 },
          { type: 'add', text: 'B', newNo: 11 },
          { type: 'context', text: 'c', oldNo: 12, newNo: 12 }
        ]),
        hunk('@@ -40,1 +40,1 @@', [{ type: 'context', text: 'z', oldNo: 40, newNo: 40 }])
      ]
    }
    expect(diffRowOf(diff, 'RIGHT', 10)).toBe(1)
    expect(diffRowOf(diff, 'LEFT', 11)).toBe(2)
    expect(diffRowOf(diff, 'RIGHT', 11)).toBe(3)
    expect(diffRowOf(diff, 'LEFT', 12)).toBe(4)
    expect(diffRowOf(diff, 'RIGHT', 40)).toBe(6)
    expect(diffRowOf(diff, 'RIGHT', 25)).toBeUndefined()
    expect(diffRowOf({ ...diff, hunks: [hunk('', [{ type: 'add', text: 'x', newNo: 1 }])] }, 'RIGHT', 1)).toBe(0)
  })
})

describe('filters and counts', () => {
  async function board(): Promise<PrThread[]> {
    return parsed([
      synthetic('f1', { comments: [{ id: 'PRRC_f1', body: 'Synthetic', author: REVIEWER_BOT }] }),
      synthetic('f2', { isResolved: true, isOutdated: true, line: null }),
      synthetic('f3', { comments: [{ id: 'PRRC_f3', body: 'Synthetic', author: OTHER_BOT, commit: OLD_COMMIT }] }),
      synthetic('f4', { subjectType: 'FILE', line: null }),
      synthetic('f5', { isResolved: true, comments: [{ id: 'PRRC_f5', body: 'Synthetic', author: OTHER_BOT }] })
    ])
  }
  const ids = (threads: PrThread[]): string[] => threads.map((t) => t.id.replace('PRRT_', ''))

  it('counts threads by author kind and state, with stale ones counted as outdated', async () => {
    expect(countThreads(await board())).toEqual({ all: 5, copilot: 1, bot: 2, human: 2, open: 3, resolved: 2, outdated: 2 })
    expect(countThreads([])).toEqual({ all: 0, copilot: 0, bot: 0, human: 0, open: 0, resolved: 0, outdated: 0 })
  })

  it('filters threads by author and status together', async () => {
    const threads = await board()
    const pick = (author: 'all' | 'copilot' | 'bot' | 'human', status: 'all' | 'open' | 'resolved' | 'outdated') => ids(threads.filter((t) => threadMatches(t, { author, status })))
    expect(pick('all', 'all')).toEqual(['f1', 'f2', 'f3', 'f4', 'f5'])
    expect(pick('copilot', 'all')).toEqual(['f1'])
    expect(pick('bot', 'all')).toEqual(['f3', 'f5'])
    expect(pick('human', 'open')).toEqual(['f4'])
    expect(pick('all', 'resolved')).toEqual(['f2', 'f5'])
    expect(pick('all', 'outdated')).toEqual(['f2', 'f3'])
    expect(pick('copilot', 'resolved')).toEqual([])
  })

  it('filters notes by author only: a note has no open or resolved state', () => {
    const note = normalizeNote('discussion', { id: 'IC_syn1', body: 'Synthetic', author: { __typename: 'Bot', login: 'syn-guard[bot]' } })
    expect(note).not.toBeNull()
    if (!note) return
    expect(noteMatches(note, DEFAULT_PR_FILTERS)).toBe(true)
    expect(noteMatches(note, { author: 'bot', status: 'resolved' })).toBe(true)
    expect(noteMatches(note, { author: 'human', status: 'all' })).toBe(false)
  })
})

describe('mentions grouped by changed file', () => {
  const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')
  const ctx = buildMentionContext({
    host: 'github.com',
    repos: ['acme-synthetic/widgets'],
    prNumber: 7,
    files: [{ path: 'src/loader.ts' }, { path: 'src/widget.ts' }, { path: 'src/renamed.ts', oldPath: 'src/before.ts' }],
    sha256
  })
  const repo = 'https://github.com/acme-synthetic/widgets'
  const diff = (path: string, anchor: string): string => `${repo}/commit/${OLD_COMMIT}#diff-${sha256(path)}${anchor}`
  const note = (id: string, kind: 'discussion' | 'review', login: string, type: string, body: string, createdAt: string) => {
    const made = normalizeNote(kind, { id, body, createdAt, submittedAt: createdAt, author: { __typename: type, login } }, ctx)
    if (!made) throw new Error(`synthetic note ${id} did not parse`)
    return made
  }
  const notes = [
    note('IC_late', 'discussion', 'syn-person', 'User', `Synthetic: see ${diff('src/widget.ts', 'R9')}.`, '2026-01-03T00:00:00Z'),
    note('IC_early', 'discussion', 'syn-guard[bot]', 'Bot', `Synthetic: ${diff('src/loader.ts', 'R157')} and ${diff('src/widget.ts', 'L4')}`, '2026-01-01T00:00:00Z'),
    note('PRR_none', 'review', 'syn-person', 'User', 'Synthetic: no links in this one.', '2026-01-02T00:00:00Z'),
    note('PRR_old', 'review', 'syn-person', 'User', `Synthetic: ${repo}/blob/${OLD_COMMIT}/src/before.ts#L3`, '2026-01-04T00:00:00Z')
  ]
  const where = (map: ReturnType<typeof mentionsByPath>, path: string) => (map.get(path) ?? []).map((r) => [r.note.id, r.mention.side, r.mention.line])

  it('lists each changed file’s mentions oldest comment first, in the order a comment gives its links', () => {
    const map = mentionsByPath(notes, DEFAULT_PR_FILTERS)
    expect([...map.keys()].sort()).toEqual(['src/loader.ts', 'src/renamed.ts', 'src/widget.ts'])
    expect(where(map, 'src/widget.ts')).toEqual([
      ['IC_early', 'LEFT', 4],
      ['IC_late', 'RIGHT', 9]
    ])
    expect(where(map, 'src/loader.ts')).toEqual([['IC_early', 'RIGHT', 157]])
    expect(map.get('src/renamed.ts')?.[0].mention).toMatchObject({ path: 'src/renamed.ts', previousPath: 'src/before.ts' })
  })

  it('applies the author filter but not the status filter, and skips comments with no links', () => {
    expect([...mentionsByPath(notes, { author: 'bot', status: 'all' }).keys()].sort()).toEqual(['src/loader.ts', 'src/widget.ts'])
    expect(where(mentionsByPath(notes, { author: 'human', status: 'all' }), 'src/widget.ts')).toEqual([['IC_late', 'RIGHT', 9]])
    expect(mentionsByPath(notes, { author: 'copilot', status: 'all' }).size).toBe(0)
    expect(mentionsByPath(notes, { author: 'all', status: 'resolved' }).size).toBe(3)
    expect(mentionsByPath([], DEFAULT_PR_FILTERS).size).toBe(0)
  })
})

describe('large inventories', () => {
  it('pins 2,500 threads over 400 files without losing any', async () => {
    const threads = manyThreads(2500)
    const files = Array.from({ length: 400 }, (_, i) => ({ path: `src/mod${i}/file${i}.ts` }))
    const gh = new FakeGitHub(newWorld({ threads }))
    const items: PrThread[] = []
    let cursor: string | undefined
    let pages = 0
    do {
      const page = parseThreadsPage(await gh.graphql('github.com', 'threads', { ...VARS, first: 30, after: cursor }), CTX, FETCHED)
      items.push(...page.items)
      cursor = page.nextCursor ?? undefined
      pages += 1
    } while (cursor)
    expect(pages).toBe(84)
    expect(items).toHaveLength(2500)
    const { byPath, unplaced } = pinsByPath(items, buildPathIndex(files))
    expect(sumPins(byPath.values()).total + unplaced).toBe(2500)
    expect(unplaced).toBeGreaterThan(0)
  })
})
