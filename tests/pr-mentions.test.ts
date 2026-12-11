// Links in pull-request-level comments that name a changed file. Every repository, commit id, path and comment below is
// SYNTHETIC: it has the shape of the links GitHub and scanner bots write (a markdown link inside a table row whose
// anchor is the SHA-256 of the file path) but is not text from any real pull request.
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { PR_LIMITS } from '../src/core/pr'
import { buildMentionContext, extractMentions, type MentionContext } from '../src/core/prMentions'

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

const BASE_REPO = 'https://github.com/acme-synthetic/widgets'
const FORK_REPO = 'https://github.com/syn-fork/widgets'
const OLD = 'd4'.repeat(20)
const NEWER = '9e'.repeat(20)
const SHA256_COMMIT = '7a'.repeat(32)

const FILES = [
  { path: 'src/loader.ts' },
  { path: 'src/widget.ts' },
  { path: 'src/renamed.ts', oldPath: 'src/before.ts' },
  { path: 'docs/read me.md' },
  { path: 'src/(group)/page.tsx' },
  { path: 'tests/helpers.test.ts' }
]

const context = (files: readonly { path: string; oldPath?: string }[] = FILES, repos: string[] = ['acme-synthetic/widgets']): MentionContext =>
  buildMentionContext({ host: 'github.com', repos, prNumber: 7, files, sha256 })

const blob = (path: string, fragment = '', sha = OLD, repo = BASE_REPO): string => `${repo}/blob/${sha}/${path}${fragment}`
const diff = (path: string, anchor = '', sha = OLD, repo = BASE_REPO): string => `${repo}/commit/${sha}#diff-${sha256(path)}${anchor}`

const found = (text: string, ctx = context()) => extractMentions(text, ctx)

describe('file mentions: links that name a changed file', () => {
  it('matches a permalink to a changed file at a commit, with its line range', () => {
    expect(found(`See ${blob('src/loader.ts', '#L12-L18')} for the old code.`).mentions).toEqual([
      { url: blob('src/loader.ts', '#L12-L18'), kind: 'blob', commitSha: OLD, path: 'src/loader.ts', previousPath: null, side: null, line: 12, endLine: 18 }
    ])
    expect(found(blob('src/widget.ts', '#L7')).mentions[0]).toMatchObject({ path: 'src/widget.ts', line: 7, endLine: null, side: null })
    expect(found(blob('src/widget.ts', '#L7C3-L9C10')).mentions[0]).toMatchObject({ line: 7, endLine: 9 })
    expect(found(blob('src/widget.ts')).mentions[0]).toMatchObject({ line: null, endLine: null })
    expect(found(blob('src/widget.ts', '#L7', SHA256_COMMIT)).mentions[0]).toMatchObject({ commitSha: SHA256_COMMIT })
  })

  it('matches a commit diff link by the SHA-256 of the path, keeping the commit, the side and the line', () => {
    expect(found(diff('src/loader.ts', 'R157')).mentions).toEqual([
      { url: diff('src/loader.ts', 'R157'), kind: 'commit-diff', commitSha: OLD, path: 'src/loader.ts', previousPath: null, side: 'RIGHT', line: 157, endLine: null }
    ])
    expect(found(diff('src/loader.ts', 'L12-L20')).mentions[0]).toMatchObject({ side: 'LEFT', line: 12, endLine: 20 })
    expect(found(diff('src/loader.ts', 'R4-R4')).mentions[0]).toMatchObject({ side: 'RIGHT', line: 4, endLine: null })
    expect(found(diff('src/loader.ts')).mentions[0]).toMatchObject({ side: null, line: null })
    const inPull = `${BASE_REPO}/pull/7/commits/${NEWER}#diff-${sha256('src/widget.ts')}R9`
    expect(found(inPull).mentions[0]).toMatchObject({ kind: 'commit-diff', commitSha: NEWER, path: 'src/widget.ts', side: 'RIGHT', line: 9 })
    expect(found(`${BASE_REPO}/commit/${OLD}/#diff-${sha256('src/widget.ts')}`).mentions).toHaveLength(1)
  })

  it('reads a scanner-style table: only the explicit links count, never a path written in a cell or a dashboard link', () => {
    const body = [
      '| Status | Secret | Commit | Filename | |',
      '|---|---|---|---|---|',
      `| Triggered | Synthetic Token | ${OLD.slice(0, 7)} | [View secret](${diff('tests/helpers.test.ts', 'R157')}) | [Review secret](https://dashboard.example.invalid/incidents/1) |`,
      `| Triggered | Synthetic Key | ${NEWER.slice(0, 7)} | src/widget.ts | [View secret](${diff('src/widget.ts', 'R12', NEWER)}) |`,
      '',
      'Prose may name src/loader.ts and tests/helpers.test.ts, but a name is not a link.'
    ].join('\n')
    const { mentions, omitted } = found(body)
    expect(omitted).toBe(0)
    expect(mentions.map((m) => [m.path, m.commitSha, m.side, m.line])).toEqual([
      ['tests/helpers.test.ts', OLD, 'RIGHT', 157],
      ['src/widget.ts', NEWER, 'RIGHT', 12]
    ])
  })

  it('leaves everything it cannot verify unplaced', () => {
    const wrongHash = `${BASE_REPO}/commit/${OLD}#diff-${'0'.repeat(64)}R1`
    const unplaced: Record<string, string> = {
      'a branch link': `${BASE_REPO}/blob/main/src/loader.ts#L3`,
      'a short commit id': `${BASE_REPO}/blob/${OLD.slice(0, 7)}/src/loader.ts#L3`,
      'a tree link': `${BASE_REPO}/tree/${OLD}/src`,
      'a path that is not a changed file': blob('src/untouched.ts', '#L3'),
      'a path that only looks like a changed file': blob('src/loader.ts.bak', '#L3'),
      'a different case of a changed path': blob('SRC/Loader.ts', '#L3'),
      'a hash that matches no changed file': wrongHash,
      'a legacy MD5 diff anchor': `${BASE_REPO}/commit/${OLD}#diff-${'ab'.repeat(16)}R1`,
      'a diff link with no anchor': `${BASE_REPO}/commit/${OLD}`,
      'the Files changed tab': `${BASE_REPO}/pull/7/files#diff-${sha256('src/loader.ts')}R1`,
      "another pull request's commit": `${BASE_REPO}/pull/8/commits/${OLD}#diff-${sha256('src/loader.ts')}R1`,
      'a compare link': `${BASE_REPO}/compare/${OLD}...${NEWER}#diff-${sha256('src/loader.ts')}R1`,
      'a link to the pull request': `${BASE_REPO}/pull/7`,
      'a dashboard link': 'https://dashboard.example.invalid/workspace/1/incidents/42',
      'another repository': blob('src/loader.ts', '#L3', OLD, 'https://github.com/other-org/widgets'),
      'a lookalike repository name': blob('src/loader.ts', '#L3', OLD, 'https://github.com/acme-synthetic/widgets-fork'),
      'another host': blob('src/loader.ts', '#L3', OLD, 'https://example.com/acme-synthetic/widgets'),
      'a lookalike host': blob('src/loader.ts', '#L3', OLD, 'https://github.com.example.invalid/acme-synthetic/widgets'),
      'a link with credentials': blob('src/loader.ts', '#L3', OLD, 'https://user:secret@github.com/acme-synthetic/widgets'),
      'a link with a port': blob('src/loader.ts', '#L3', OLD, 'https://github.com:8443/acme-synthetic/widgets'),
      'a plain http link': blob('src/loader.ts', '#L3').replace('https:', 'http:'),
      'an encoded slash': blob('src%2Floader.ts', '#L3'),
      'an empty path segment': blob('src//loader.ts', '#L3'),
      'a broken percent escape': blob('src/%E0%A4%A', '#L3'),
      'a path that names only a folder': blob('src', '#L3'),
      'a blob link with no path': `${BASE_REPO}/blob/${OLD}`,
      'a path written as prose': 'The finding is in src/loader.ts at line 12, tests/helpers.test.ts line 157.'
    }
    for (const [name, text] of Object.entries(unplaced)) expect({ name, mentions: found(text).mentions }, name).toEqual({ name, mentions: [] })
  })

  it('keeps the file but drops a line it cannot name', () => {
    expect(found(blob('src/loader.ts', '#L0')).mentions[0]).toMatchObject({ path: 'src/loader.ts', line: null, endLine: null })
    expect(found(blob('src/loader.ts', '#L18-L12')).mentions[0]).toMatchObject({ line: null, endLine: null })
    expect(found(blob('src/loader.ts', '#L99999999')).mentions[0]).toMatchObject({ line: null })
    expect(found(blob('src/loader.ts', '#section')).mentions[0]).toMatchObject({ line: null })
    // A range that starts on the old side and ends on the new one has no single line and no single side.
    expect(found(diff('src/loader.ts', 'L12-R20')).mentions[0]).toMatchObject({ path: 'src/loader.ts', side: null, line: null, endLine: null })
    expect(found(diff('src/loader.ts', 'R20-R12')).mentions[0]).toMatchObject({ side: null, line: null })
  })

  it('carries a renamed file’s previous path when the link uses it', () => {
    expect(found(blob('src/before.ts', '#L3')).mentions[0]).toMatchObject({ path: 'src/renamed.ts', previousPath: 'src/before.ts', line: 3 })
    expect(found(diff('src/before.ts', 'L5')).mentions[0]).toMatchObject({ path: 'src/renamed.ts', previousPath: 'src/before.ts', side: 'LEFT', line: 5 })
    expect(found(blob('src/renamed.ts', '#L3')).mentions[0]).toMatchObject({ path: 'src/renamed.ts', previousPath: null })
  })

  it('drops a name that two changed files could both mean', () => {
    const ctx = context([{ path: 'a.ts', oldPath: 'b.ts' }, { path: 'b.ts' }, { path: 'c.ts' }])
    expect(found(blob('b.ts', '#L1'), ctx).mentions).toEqual([])
    expect(found(diff('b.ts', 'R1'), ctx).mentions).toEqual([])
    expect(found(blob('a.ts', '#L1'), ctx).mentions[0]).toMatchObject({ path: 'a.ts' })
    expect(found(blob('c.ts', '#L1'), ctx).mentions[0]).toMatchObject({ path: 'c.ts' })
  })

  it('accepts the fork’s head repository as well as the base repository, and nothing else', () => {
    const ctx = context(FILES, ['acme-synthetic/widgets', 'syn-fork/widgets'])
    expect(found(blob('src/loader.ts', '#L3', OLD, FORK_REPO), ctx).mentions[0]).toMatchObject({ path: 'src/loader.ts', url: blob('src/loader.ts', '#L3', OLD, FORK_REPO) })
    expect(found(diff('src/loader.ts', 'R3', OLD, FORK_REPO), ctx).mentions).toHaveLength(1)
    expect(found(blob('src/loader.ts', '#L3', OLD, BASE_REPO), ctx).mentions).toHaveLength(1)
    expect(found(blob('src/loader.ts', '#L3', OLD, FORK_REPO)).mentions).toEqual([])
    expect(found(blob('src/loader.ts', '#L3', OLD, 'https://github.com/someone-else/widgets'), ctx).mentions).toEqual([])
  })

  it('is case-insensitive where GitHub is and exact where it is not', () => {
    const mixed = found(blob('src/loader.ts', '#L3', OLD.toUpperCase(), 'HTTPS://GitHub.com/Acme-Synthetic/Widgets')).mentions[0]
    expect(mixed).toMatchObject({ commitSha: OLD, path: 'src/loader.ts', line: 3 })
    expect(mixed.url.startsWith('https://github.com/Acme-Synthetic/Widgets/blob/')).toBe(true)
    expect(found(`${BASE_REPO}/commit/${OLD}#diff-${sha256('src/loader.ts').toUpperCase()}R1`).mentions[0]).toMatchObject({ path: 'src/loader.ts', side: 'RIGHT' })
    expect(found(`${BASE_REPO}/commit/${OLD}#diff-${sha256('src/loader.ts')}r1`).mentions).toEqual([])
  })

  it('decodes percent-encoded paths and keeps parentheses that belong to the path', () => {
    expect(found(blob('docs/read%20me.md', '#L2')).mentions[0]).toMatchObject({ path: 'docs/read me.md', line: 2 })
    expect(found(blob('src/(group)/page.tsx', '#L2')).mentions[0]).toMatchObject({ path: 'src/(group)/page.tsx', line: 2 })
    expect(found(`[page](${blob('src/(group)/page.tsx', '#L2')})`).mentions).toHaveLength(1)
    expect(found(`(${blob('src/(group)/page.tsx', '#L2')})`).mentions[0]).toMatchObject({ path: 'src/(group)/page.tsx' })
  })

  it('finds links in markdown, angle brackets, HTML, parentheses and sentences', () => {
    const link = blob('src/loader.ts', '#L3')
    for (const text of [`[the old code](${link})`, `<${link}>`, `<a href="${link}">old</a>`, `(${link})`, `${link}.`, `${link},`, `see ${link}; then`, `\`${link}\``, `- ${link}\n- other`]) {
      expect(found(text).mentions.map((m) => m.path), text).toEqual(['src/loader.ts'])
    }
    expect(found(`${blob('src/loader.ts')}?plain=1&amp;x=1#L3`).mentions[0]).toMatchObject({ path: 'src/loader.ts', line: 3, url: `${BASE_REPO}/blob/${OLD}/src/loader.ts?plain=1&x=1#L3` })
  })

  it('reads both the text and the target of a markdown link and reports what the target is', () => {
    const shown = blob('src/loader.ts', '#L3')
    const target = blob('src/widget.ts', '#L9')
    expect(found(`[${shown}](${target})`).mentions.map((m) => m.path)).toEqual(['src/loader.ts', 'src/widget.ts'])
  })

  it('lists each link once, in the order the text has them, and counts what it leaves out', () => {
    const links = Array.from({ length: PR_LIMITS.maxMentions + 5 }, (_, i) => blob('src/loader.ts', `#L${i + 1}`))
    const { mentions, omitted } = found([links[0], ...links, links[1]].join('\n'))
    expect(mentions).toHaveLength(PR_LIMITS.maxMentions)
    expect(mentions.map((m) => m.line)).toEqual(Array.from({ length: PR_LIMITS.maxMentions }, (_, i) => i + 1))
    expect(omitted).toBe(5)
  })

  it('reads only the start of a very long comment, in bounded time', () => {
    const late = `${'x'.repeat(PR_LIMITS.bodyChars)} ${blob('src/loader.ts', '#L3')}`
    expect(found(late)).toEqual({ mentions: [], omitted: 0 })
    const started = performance.now()
    const hostile = `https://github.com/acme-synthetic/widgets/blob/${OLD}/${'('.repeat(PR_LIMITS.bodyChars)}`
    expect(found(hostile.slice(0, PR_LIMITS.bodyChars)).mentions).toEqual([])
    expect(found('https://'.repeat(PR_LIMITS.bodyChars / 8)).mentions).toEqual([])
    expect(found(`${'https://github.com/'.repeat(800)}${'a'.repeat(900)}`).mentions).toEqual([])
    expect(performance.now() - started).toBeLessThan(1500)
  })

  it('ignores an overlong link instead of cutting it into a different path', () => {
    expect(found(blob(`src/${'a'.repeat(900)}/loader.ts`)).mentions).toEqual([])
  })
})
