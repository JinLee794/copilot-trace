import { describe, expect, it } from 'vitest'
import { choicesFrom, classifyTool, isHousekeepingTool, parsePatch } from '@core/classify'
import { diffLines, diffStats, makeFileDiff, splitLines, toHunks } from '@core/diff'
import { GapTracker, looksLikeCorrection, looksLikeValidation, MIN_QUIET_MS } from '@core/heuristics'
import { displayPath, extLabel, extname, pathsMatchBySuffix, redactHome } from '@core/paths'
import { clip, hasReasoningFields, looksBinary, plainTitle, redactText, sanitizeRecord, WITHHELD } from '@core/sanitize'
import { formatBytes, formatDuration, formatOffset } from '@core/format'
import { fake } from './helpers'

describe('classifyTool', () => {
  const run = (name: string, args: unknown, extra: object = {}) => classifyTool({ name, args, ...extra })

  it('names reads by file and range, and tolerates alternate argument names', () => {
    expect(run('view', { path: '/w/src/a.ts', view_range: [10, 20] })).toMatchObject({ kind: 'read', title: 'Read a.ts · lines 10–20', paths: ['/w/src/a.ts'] })
    expect(run('view', { path: '/w/a.ts', view_range: [5, -1] }).title).toBe('Read a.ts · lines 5–end')
    expect(run('read_file', { filePath: '/w/b.ts' }).paths).toEqual(['/w/b.ts'])
    expect(run('view', {})).toMatchObject({ kind: 'read', title: 'Read (view)', paths: [] })
  })

  it('distinguishes create from edit and counts changed lines', () => {
    expect(run('create', { path: '/w/n.md', file_text: 'a\nb\nc\n' })).toMatchObject({ kind: 'edit', op: 'create', title: 'Create n.md', lines: { add: 3, del: 0 } })
    expect(run('edit', { path: '/w/a.ts', old_str: 'one\ntwo', new_str: 'one\n2\nthree' })).toMatchObject({ op: 'edit', title: 'Edit a.ts', lines: { add: 2, del: 1 } })
  })

  it('reads the str_replace_editor sub-command', () => {
    expect(run('str_replace_editor', { command: 'view', path: '/w/a.ts' }).kind).toBe('read')
    expect(run('str_replace_editor', { command: 'str_replace', path: '/w/a.ts', old_str: 'a', new_str: 'b' }).kind).toBe('edit')
  })

  it('counts a multi-file patch per file', () => {
    const input = ['*** Begin Patch', '*** Update File: a.ts', '-x', '+y', '*** Delete File: b.ts', '-gone', '*** End Patch'].join('\n')
    const c = run('apply_patch', { input })
    expect(c).toMatchObject({ kind: 'edit', op: 'patch', title: 'Patch 2 files', lines: { add: 1, del: 2 } })
    expect(c.perFile).toEqual([
      { path: 'a.ts', add: 1, del: 1 },
      { path: 'b.ts', add: 0, del: 1 }
    ])
  })

  it('uses the description, else the first command line, for shell steps and keeps the command for display', () => {
    expect(run('bash', { command: 'npm test -- --run', description: 'Run unit tests' })).toMatchObject({ kind: 'command', op: 'bash', title: 'Run unit tests', command: 'npm test -- --run' })
    expect(run('powershell', { command: 'Get-ChildItem\nSelect-Object -First 1' }).title).toBe('Get-ChildItem')
    expect(run('bash', {}).title).toBe('Shell command')
  })

  it('treats shell session plumbing as housekeeping', () => {
    for (const n of ['read_bash', 'stop_bash', 'report_intent', 'store_memory']) expect(isHousekeepingTool(n)).toBe(true)
    expect(isHousekeepingTool('bash')).toBe(false)
    expect(run('read_bash', { shellId: '1' })).toMatchObject({ kind: 'command', housekeeping: true, title: 'Read shell output' })
  })

  it('shortens search and fetch titles', () => {
    expect(run('grep', { pattern: 'TODO|FIXME', glob: '*.ts' })).toMatchObject({ kind: 'search', title: 'Search “TODO|FIXME”', detail: 'glob *.ts' })
    expect(run('web_fetch', { url: `https://${fake('fake', ':', 'pw')}@example.test/docs/page?x=1#h` }).title).toBe('Fetch example.test/docs/page')
    expect(run('glob', { pattern: '**/*.tsx' }).title).toBe('Find files **/*.tsx')
  })

  it('classifies agent and skill tools', () => {
    expect(run('task', { description: 'Explore the repo', agent_type: 'explore', prompt: 'look' })).toMatchObject({ kind: 'agent', op: 'task', title: 'Agent: Explore the repo', agentType: 'explore' })
    expect(run('Skill', { skill: 'impeccable' })).toMatchObject({ kind: 'skill', title: 'Skill: impeccable', skillName: 'impeccable' })
  })

  it('classifies ask_user with the offered choices and plain-text title', () => {
    const c = run('ask_user', { message: '**Keep** the timeout?', requestedSchema: { properties: { x: { type: 'string', oneOf: [{ const: 'a', title: 'Yes' }, { const: 'b', title: 'No' }] } } } })
    expect(c).toMatchObject({ kind: 'input', op: 'question', title: 'Keep the timeout?', choices: ['Yes', 'No'] })
  })

  it('falls back to a generic step for unknown tools and never throws on strange arguments', () => {
    expect(run('Acme_Lookup', { query: 'invoice 42' })).toMatchObject({ kind: 'search', title: 'Acme_Lookup: invoice 42' })
    expect(run('mystery', { a: 1 })).toMatchObject({ kind: 'other', title: 'mystery' })
    for (const args of [null, undefined, 'text', 7, [], [1, 2], { path: 3 }, { path: ['x'] }]) expect(() => run('edit', args)).not.toThrow()
    expect(run('', undefined).title).toBeTruthy()
  })

  it('masks secrets that appear in titles and details', () => {
    const c = run('bash', { command: `curl -H "Authorization: Bearer ${'k'.repeat(30)}" https://x.test` })
    expect(c.command).not.toContain('k'.repeat(30))
    expect(c.title).not.toContain('k'.repeat(30))
  })
})

describe('choicesFrom', () => {
  it('reads oneOf titles, enums, booleans and plain lists, de-duplicated and capped', () => {
    expect(choicesFrom({ properties: { a: { enum: ['x', 'y'], enumNames: ['Ex', 'Why'] } } })).toEqual(['Ex', 'Why'])
    expect(choicesFrom({ properties: { ok: { type: 'boolean' } } })).toEqual(['Yes', 'No'])
    expect(choicesFrom(['a', 'a', 'b'])).toEqual(['a', 'b'])
    expect(choicesFrom({ properties: { l: { type: 'array', items: { enum: [1, 2] } } } })).toEqual(['1', '2'])
    expect(choicesFrom({ properties: { n: { enum: Array.from({ length: 20 }, (_, i) => `v${i}`) } } })).toHaveLength(8)
    expect(choicesFrom(undefined)).toEqual([])
    expect(choicesFrom('nope')).toEqual([])
  })
})

describe('parsePatch', () => {
  it('reads unified diffs without counting file headers', () => {
    const diff = ['diff --git a/x.ts b/x.ts', 'index 1..2 100644', '--- a/x.ts', '+++ b/x.ts', '@@ -1 +1,2 @@', '-a', '+b', '+c'].join('\n')
    expect(parsePatch(diff)).toEqual([{ path: 'x.ts', add: 2, del: 1 }])
  })

  it('skips deleted-file targets and handles empty input', () => {
    expect(parsePatch('--- a/x\n+++ /dev/null\n-gone')).toEqual([])
    expect(parsePatch('')).toEqual([])
  })
})

describe('heuristics', () => {
  it('recognises common validation commands by name and nothing else', () => {
    for (const c of ['npm test', 'pnpm run build', 'npx vitest run', 'pytest -q', 'go test ./...', 'cargo clippy', 'dotnet build', 'tsc --noEmit', 'make lint']) expect(looksLikeValidation(c), c).toBe(true)
    for (const c of ['ls -la', 'git status', 'cat package.json', 'echo contest', 'npm install', 'node build-docs-site.js']) expect(looksLikeValidation(c), c).toBe(false)
  })

  it('treats only an opening redirect word as a correction signal', () => {
    for (const t of ['No, use the other one', 'actually let’s stop', 'Wait — revert that', "don't touch the config"]) expect(looksLikeCorrection(t), t).toBe(true)
    for (const t of ['Now add tests', 'Please do not forget the docs', 'Nobody told me about this', 'Notice the failing build']) expect(looksLikeCorrection(t), t).toBe(false)
  })

  describe('GapTracker', () => {
    const feed = (gaps: number[], covered = false): GapTracker => {
      const g = new GapTracker()
      let t = 0
      gaps.forEach((gap, i) => {
        g.observe(t, t + gap, i + 1, covered, false)
        t += gap
      })
      return g
    }

    it('keeps the floor of 45 seconds on fast sessions', () => {
      const g = feed([...new Array<number>(20).fill(1000), 30_000, 50_000])
      expect(g.thresholdMs()).toBe(MIN_QUIET_MS)
      expect(g.resolve().gaps.map((x) => x.t1 - x.t0)).toEqual([50_000])
    })

    it('raises the threshold in sessions that are slow throughout', () => {
      const g = feed([...new Array<number>(30).fill(20_000), 100_000, 400_000])
      expect(g.thresholdMs()).toBeGreaterThan(100_000)
      expect(g.resolve().gaps.map((x) => x.t1 - x.t0)).toEqual([400_000])
    })

    it('never reports an interval a tool call covered', () => {
      expect(feed([200_000], true).resolve().gaps).toEqual([])
    })

    it('has a sane median for an empty tracker', () => {
      expect(new GapTracker().medianGapMs()).toBe(0)
    })
  })
})

describe('sanitising', () => {
  it('redacts home directories on every platform without needing the user name', () => {
    expect(redactHome('/Users/ada/dev/app and /home/bob/x and C:\\Users\\Cy\\proj and D:/Users/Di/p')).toBe('~/dev/app and ~/x and ~\\proj and ~/p')
    expect(redactText('see /Users/ada/notes.txt')).toBe('see ~/notes.txt')
  })

  it('masks common credential shapes and counts them', () => {
    const stats = { reasoning: 0, secrets: 0, truncated: 0, binary: 0 }
    const part = (o: object): string => Buffer.from(JSON.stringify(o)).toString('base64url')
    const jwt = [part({ alg: 'none', fake: true }), part({ sub: 'fake-user' }), 'fake-signature'].join('.')
    const keyId = fake('AKIA', 'FAKE', 'FAKE', 'FAKE', 'FAKE')
    const password = fake('pass', 'word=', 'fake-not-a-secret')
    const text = [`ghp_${'a'.repeat(36)}`, `github_pat_${'B'.repeat(40)}`, `sk-${'c'.repeat(32)}`, keyId, password, `Bearer ${'d'.repeat(24)}`, jwt].join(' ')
    expect(jwt.startsWith('eyJ')).toBe(true)
    const out = redactText(text, stats)
    expect(out.match(/\[secret/g)?.length).toBe(7)
    expect(out).not.toMatch(/ghp_|github_pat_|sk-c|AKIA|not-a-secret|dddd|eyJ|fake-signature/)
    expect(stats.secrets).toBe(7)
  })

  it('leaves ordinary text and short values alone', () => {
    const text = 'token: abc and password=short plus sk-short and ghp_tooShort'
    expect(redactText(text)).toBe(text)
  })

  it('masks a password carried in a URL and keeps the rest of the address', () => {
    expect(redactText(`postgres://${fake('fake-admin', ':', 'fake-pass-1')}@db.internal:5432/app`)).toBe('postgres://[secret]@db.internal:5432/app')
    expect(redactText(`see https://${fake('fake', ':', 'pass')}@api.example.com/x`)).toBe('see https://[secret]@api.example.com/x')
    const plain = 'visit https://example.com:8443/path and mailto:me@example.com or git@github.com:a/b.git'
    expect(redactText(plain)).toBe(plain)
  })

  it('withholds reasoning keys anywhere in a record and counts them', () => {
    const { value, stats } = sanitizeRecord({ type: 'assistant.message', data: { content: 'hi', reasoningText: 'secret thoughts', nested: { reasoningOpaque: 'blob', ok: 1 }, list: [{ thinking: 'x', encryptedContent: 'y' }] } })
    expect(JSON.stringify(value)).not.toMatch(/secret thoughts|blob/)
    expect(JSON.stringify(value)).toContain(WITHHELD)
    expect(stats.reasoning).toBe(4)
    expect((value as { data: { content: string } }).data.content).toBe('hi')
  })

  it('drops the whole payload of reasoning-typed records', () => {
    const { value, stats } = sanitizeRecord({ type: 'assistant.reasoning_delta', id: 'a', timestamp: 't', data: { deltaContent: 'private' } })
    expect(value).toEqual({ type: 'assistant.reasoning_delta', id: 'a', timestamp: 't', data: WITHHELD })
    expect(stats.reasoning).toBe(1)
  })

  it('detects reasoning fields without reading their values', () => {
    expect(hasReasoningFields({ reasoningText: 'x' })).toBe(true)
    expect(hasReasoningFields({ content: 'x' })).toBe(false)
    expect(hasReasoningFields(null)).toBe(false)
    expect(hasReasoningFields('reasoningText')).toBe(false)
  })

  it('bounds strings, arrays, key counts and depth, and omits binary-looking blobs', () => {
    const deep = { a: { b: { c: { d: 'deep' } } } }
    const { value, stats } = sanitizeRecord(
      { long: 'x'.repeat(50), list: [1, 2, 3, 4], many: { a: 1, b: 2, c: 3 }, deep, blob: 'QUJD'.repeat(400) },
      { maxString: 10, maxArray: 2, maxKeys: 2, maxDepth: 3 }
    ) as { value: Record<string, unknown>; stats: { truncated: number; binary: number } }
    expect(value.long).toBe('xxxxxxxxxx… [40 more chars]')
    expect(value.list).toEqual([1, 2, '… 2 more items'])
    expect(Object.keys(value)).toEqual(['long', 'list', '…'])
    expect(stats.truncated).toBeGreaterThanOrEqual(3)
    const full = sanitizeRecord({ blob: 'QUJD'.repeat(400), deep }, { maxDepth: 3 }) as { value: Record<string, unknown>; stats: { binary: number } }
    expect(full.value.blob).toMatch(/^\[binary-looking data omitted/)
    expect(JSON.stringify(full.value.deep)).toContain('[nested value omitted]')
    expect(full.stats.binary).toBe(1)
  })

  it('makes titles from prose', () => {
    expect(plainTitle('## **Fix** the [login page](https://x.test/y) `now`\nmore text')).toBe('Fix the login page now')
    expect(plainTitle('')).toBe('')
    expect(plainTitle('a'.repeat(300), 20)).toHaveLength(20)
    expect(clip('abc', 5)).toBe('abc')
    expect(clip('abcdef', 3)).toBe('abc… [3 more chars]')
  })

  it('does not mistake normal long text for binary', () => {
    expect(looksBinary('word '.repeat(300))).toBe(false)
    expect(looksBinary('a'.repeat(900))).toBe(true)
    expect(looksBinary('short')).toBe(false)
  })
})

describe('line diffs', () => {
  it('splits text without inventing a trailing line', () => {
    expect(splitLines('a\nb\n')).toEqual(['a', 'b'])
    expect(splitLines('a\r\nb')).toEqual(['a', 'b'])
    expect(splitLines('')).toEqual([])
  })

  it('finds a minimal diff with correct line numbers', () => {
    const d = diffLines('a\nb\nc\nd', 'a\nB\nc\nd\ne')
    expect(d).toMatchObject({ add: 2, del: 1, approximate: false })
    expect(d.ops.map((o) => `${o.t}:${o.text}`)).toEqual(['eq:a', 'del:b', 'add:B', 'eq:c', 'eq:d', 'add:e'])
    expect(d.ops.find((o) => o.t === 'add' && o.text === 'B')).toMatchObject({ oldNo: 3, newNo: 2 })
  })

  it('handles empty sides and identical text', () => {
    expect(diffStats('', 'x\ny')).toEqual({ add: 2, del: 0 })
    expect(diffStats('x\ny', '')).toEqual({ add: 0, del: 2 })
    expect(diffStats('same', 'same')).toEqual({ add: 0, del: 0 })
  })

  it('falls back to a full replacement when the edit distance is too large', () => {
    const a = Array.from({ length: 60 }, (_, i) => `a${i}`).join('\n')
    const b = Array.from({ length: 60 }, (_, i) => `b${i}`).join('\n')
    expect(diffLines(a, b, 10)).toMatchObject({ approximate: true, add: 60, del: 60 })
  })

  it('builds hunks with context and merges nearby changes', () => {
    const base = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`)
    const changed = [...base]
    changed[2] = 'CHANGED 3'
    changed[5] = 'CHANGED 6'
    changed[25] = 'CHANGED 26'
    const hunks = toHunks(diffLines(base.join('\n'), changed.join('\n')).ops)
    expect(hunks).toHaveLength(2)
    expect(hunks[0].header).toBe('@@ -1,9 +1,9 @@')
    expect(hunks[0].lines.filter((l) => l.type !== 'context')).toHaveLength(4)
    expect(hunks[1].lines.some((l) => l.type === 'add' && l.text === 'CHANGED 26')).toBe(true)
  })

  it('produces a file diff with totals', () => {
    const f = makeFileDiff('src/a.ts', 'one\ntwo', 'one\nthree')
    expect(f).toMatchObject({ path: 'src/a.ts' })
    expect(JSON.stringify(f)).toContain('three')
  })
})

describe('paths and formatting', () => {
  it('works out extensions and badge labels', () => {
    expect(extname('/a/b/File.TSX')).toBe('tsx')
    expect(extname('.gitignore')).toBe('')
    expect(extname('archive.tar.gz')).toBe('gz')
    expect(extname('weird.not an ext')).toBe('')
    expect(extLabel('Dockerfile')).toBe('docker')
    expect(extLabel('src/app.ts')).toBe('ts')
    expect(extLabel('LICENSE')).toBe('txt')
    expect(extLabel('mystery')).toBe('file')
  })

  it('shows paths relative to the working directory and hides home directories', () => {
    expect(displayPath('/w/app/src/a.ts', '/w/app')).toBe('src/a.ts')
    expect(displayPath('/w/app', '/w/app/')).toBe('.')
    expect(displayPath('/w/other/a.ts', '/w/app')).toBe('/w/other/a.ts')
    expect(displayPath('/w/appendix/a.ts', '/w/app')).toBe('/w/appendix/a.ts')
    expect(displayPath('C:\\Work\\App\\src\\a.ts', 'c:\\work\\app')).toBe('src/a.ts')
    expect(displayPath('/Users/ada/x/a.ts', '/w/app')).toBe('~/x/a.ts')
  })

  it('matches paths only on directory boundaries', () => {
    expect(pathsMatchBySuffix('src/a.ts', 'packages/web/src/a.ts')).toBe(true)
    expect(pathsMatchBySuffix('a.ts', 'src/data.ts')).toBe(false)
    expect(pathsMatchBySuffix('src\\a.ts', 'src/a.ts')).toBe(true)
    expect(pathsMatchBySuffix('', 'a.ts')).toBe(false)
  })

  it('formats durations, offsets and sizes', () => {
    expect([formatDuration(450), formatDuration(2500), formatDuration(42_000), formatDuration(125_000), formatDuration(3_720_000)]).toEqual(['450 ms', '2.5 s', '42 s', '2 min 5 s', '1 h 2 min'])
    expect(formatDuration(-1)).toBe('—')
    expect([formatOffset(0), formatOffset(65_000), formatOffset(3_725_000)]).toEqual(['00:00', '01:05', '1:02:05'])
    expect([formatBytes(900), formatBytes(2048), formatBytes(30 * 1024 * 1024)]).toEqual(['900 B', '2.0 KB', '30 MB'])
  })
})
