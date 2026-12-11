// The read-only GitHub transport. `gh` is replaced by tests/fixtures/fake-gh.mjs, which records the arguments it receives and
// prints what each test asks for, so nothing here reaches GitHub or an account. All data is SYNTHETIC.
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PR_LIMITS, type PrErrorCode } from '../src/core/pr'
import { GhCliTransport, QUERIES, externalLink, findGh, ghEnvironment, isAbortError, isAllowedHost, mapGhFailure, type GhCliOptions, type GitHubTransport, type QueryName } from '../src/main/github'

const STUB = fileURLToPath(new URL('./fixtures/fake-gh.mjs', import.meta.url))
const HOST = 'github.com'
const OWNER = 'acme-synthetic'
const REPO = 'widgets'
const SHA_A = 'a1'.repeat(20)
const SHA_B = 'b2'.repeat(20)

interface LoggedCall {
  event: 'start' | 'end'
  pid: number
  at: number
  args?: string[]
  env?: Record<string, string | null>
}

let dir = ''
let counter = 0
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'trace-github-test-'))
})
afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

/** A transport that runs the stand-in, with a log of every process it started. */
function fake(scenario: Record<string, unknown>, options: GhCliOptions = {}) {
  const log = join(dir, `calls-${++counter}.jsonl`)
  const { env, ...rest } = options
  const transport = new GhCliTransport({
    bin: process.execPath,
    binArgs: [STUB],
    timeoutMs: 15_000,
    ...rest,
    env: { ...process.env, ...env, FAKE_GH_SCENARIO: JSON.stringify(scenario), FAKE_GH_LOG: log }
  })
  const calls = async (): Promise<LoggedCall[]> => {
    try {
      return (await readFile(log, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line) as LoggedCall)
    } catch {
      return []
    }
  }
  const started = async (): Promise<string[][]> => (await calls()).filter((c) => c.event === 'start').map((c) => c.args ?? [])
  return { transport, calls, started }
}

const failsWith = (promise: Promise<unknown>, code: PrErrorCode) => expect(promise).rejects.toMatchObject({ code })
const answer = (data: unknown): Record<string, unknown> => ({ stdout: JSON.stringify({ data }) })

describe('read-only by construction', () => {
  const FILE_JSON = JSON.stringify({ type: 'file', size: 5, encoding: 'base64', content: 'aGVsbG8=' })
  const reads: [string, Record<string, unknown>, (t: GitHubTransport) => Promise<unknown>][] = [
    ['pullFiles', { stdout: '' }, (t) => t.pullFiles(HOST, OWNER, REPO, 7)],
    ['mergeBase', { stdout: `${SHA_A}\n` }, (t) => t.mergeBase(HOST, OWNER, REPO, SHA_B, SHA_A)],
    ['fileAt', { stdout: FILE_JSON }, (t) => t.fileAt(HOST, OWNER, REPO, 'src/loader.ts', SHA_A)]
  ]

  it.each(reads)('%s sends one GET with its parameters in the query string and no request body', async (_name, scenario, run) => {
    const { transport, started } = fake(scenario)
    await run(transport)
    const [args] = await started()
    expect(args.slice(0, 5)).toEqual(['api', '--hostname', HOST, '--method', 'GET'])
    expect(args.filter((a) => a === '--method')).toHaveLength(1)
    for (const flag of ['--input', '-X', '--raw-field', '-F', '--field', 'POST', 'PUT', 'PATCH', 'DELETE']) expect(args).not.toContain(flag)
    expect(args.at(-1)).toMatch(/^repos\/acme-synthetic\/widgets\//)
  })

  it('names every query it can send, and none of them changes anything', () => {
    expect(Object.keys(QUERIES).sort()).toEqual(['discussion', 'head', 'meta', 'note', 'reviews', 'thread', 'threads'])
    for (const [name, text] of Object.entries(QUERIES)) {
      expect(text, name).toMatch(/^query Pr\w+\(/)
      expect(text, name).not.toMatch(/\b(?:mutation|subscription)\b/i)
    }
  })

  it.each(Object.keys(QUERIES) as QueryName[])('sends the %s query as fixed text, with the variables as flags only', async (name) => {
    const { transport, started } = fake(answer({}))
    await transport.graphql(HOST, name, { owner: OWNER, id: 'PRRT_syn1', first: 5 })
    const [args] = await started()
    expect(args.slice(0, 5)).toEqual(['api', 'graphql', '--hostname', HOST, '-f'])
    expect(args[5]).toBe(`query=${QUERIES[name]}`)
    expect(args.slice(6)).toEqual(['-f', `owner=${OWNER}`, '-f', 'id=PRRT_syn1', '-F', 'first=5'])
    for (const flag of ['--method', '--input', '-X']) expect(args).not.toContain(flag)
  })

  it('refuses a query it does not know, and starts nothing', async () => {
    const { transport, started } = fake(answer({}))
    await failsWith(transport.graphql(HOST, 'dropEverything' as QueryName, {}), 'bad-response')
    expect(await started()).toEqual([])
  })
})

describe('arguments are checked before gh is started', () => {
  it('skips empty variables and refuses malformed ones', async () => {
    const { transport, started } = fake(answer({ ok: true }))
    await transport.graphql(HOST, 'threads', { owner: OWNER, name: REPO, number: 7, first: 30, after: null, unused: undefined })
    expect((await started())[0].slice(6)).toEqual(['-f', `owner=${OWNER}`, '-f', `name=${REPO}`, '-F', 'number=7', '-F', 'first=30'])

    const refused = fake(answer({}))
    for (const variables of [{ Bad: 'x' }, { 'a b': 'x' }, { number: -1 }, { number: 1.5 }, { number: Number.MAX_SAFE_INTEGER + 1 }, { name: 'x'.repeat(401) }, { name: 'a\0b' }, { ['x'.repeat(40)]: 'v' }]) {
      await failsWith(refused.transport.graphql(HOST, 'head', variables), 'bad-response')
    }
    await failsWith(refused.transport.graphql('not a host', 'head', {}), 'bad-reference')
    expect(await refused.started()).toEqual([])
  })

  it('refuses a repository, pull request, commit or path that could be mistaken for something else', async () => {
    const { transport, started } = fake({ stdout: '' })
    await failsWith(transport.pullFiles(HOST, 'acme/../x', REPO, 7), 'bad-reference')
    await failsWith(transport.pullFiles(HOST, OWNER, '..', 7), 'bad-reference')
    await failsWith(transport.pullFiles(HOST, OWNER, 'wid gets', 7), 'bad-reference')
    await failsWith(transport.pullFiles('evil host', OWNER, REPO, 7), 'bad-reference')
    await failsWith(transport.pullFiles(HOST, OWNER, REPO, 0), 'bad-reference')
    await failsWith(transport.pullFiles(HOST, OWNER, REPO, 1.5), 'bad-reference')
    await failsWith(transport.mergeBase(HOST, OWNER, REPO, 'main', SHA_A), 'bad-response')
    await failsWith(transport.mergeBase(HOST, OWNER, REPO, SHA_A, `${SHA_B};rm`), 'bad-response')
    await failsWith(transport.fileAt(HOST, OWNER, REPO, 'src/a.ts', 'HEAD'), 'bad-response')
    for (const path of ['', '/etc/passwd', '../secret', 'a/../b', 'a//b', 'a\0b', 'x'.repeat(5000)]) {
      await failsWith(transport.fileAt(HOST, OWNER, REPO, path, SHA_A), 'bad-response')
    }
    expect(await started()).toEqual([])
  })
})

describe('GraphQL answers', () => {
  const errors: [string, unknown, PrErrorCode][] = [
    ['not found', { errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a PullRequest with the number of 7.' }] }, 'not-found'],
    ['rate limited', { errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }] }, 'rate-limited'],
    ['forbidden', { errors: [{ type: 'FORBIDDEN', message: 'not allowed' }] }, 'forbidden'],
    ['missing scope', { errors: [{ type: 'INSUFFICIENT_SCOPES', message: 'not allowed' }] }, 'forbidden'],
    ['SAML', { errors: [{ message: 'Resource protected by organization SAML enforcement.' }] }, 'forbidden'],
    ['unavailable', { errors: [{ type: 'SERVICE_UNAVAILABLE', message: 'try later' }] }, 'network'],
    ['anything else', { errors: [{ type: 'WEIRD', message: 'something odd' }] }, 'bad-response'],
    ['errors next to data', { data: { repository: {} }, errors: [{ type: 'NOT_FOUND', message: 'x' }] }, 'not-found'],
    ['no data', {}, 'bad-response'],
    ['null data', { data: null }, 'bad-response']
  ]

  it.each(errors)('reports %s', async (_name, body, code) => {
    const { transport } = fake({ stdout: JSON.stringify(body) })
    await failsWith(transport.graphql(HOST, 'head', { owner: OWNER }), code)
  })

  it('returns the data when there is no error', async () => {
    const { transport } = fake(answer({ repository: { pullRequest: { state: 'OPEN' } } }))
    await expect(transport.graphql(HOST, 'head', { owner: OWNER })).resolves.toEqual({ repository: { pullRequest: { state: 'OPEN' } } })
  })

  it('does not accept output that is not JSON, and explains a failed run from what gh printed', async () => {
    await failsWith(fake({ stdout: '<html>proxy login</html>' }).transport.graphql(HOST, 'head', {}), 'bad-response')
    await failsWith(fake({ stdout: '', stderr: 'To get started with GitHub CLI, please run:  gh auth login', code: 4 }).transport.graphql(HOST, 'head', {}), 'unauthenticated')
    await failsWith(fake({ stdout: '', stderr: 'gh: Not Found (HTTP 404)', code: 1 }).transport.graphql(HOST, 'head', {}), 'not-found')
  })
})

describe('mapGhFailure', () => {
  const stderr: [string, PrErrorCode][] = [
    ['To get started with GitHub CLI, please run:  gh auth login', 'unauthenticated'],
    ['gh: Bad credentials (HTTP 401)', 'unauthenticated'],
    ['gh: Resource protected by organization SAML enforcement. You must grant your OAuth token access (HTTP 403)', 'forbidden'],
    ['gh: API rate limit exceeded for user ID 1. (HTTP 403)', 'rate-limited'],
    ['gh: You have exceeded a secondary rate limit (HTTP 429)', 'rate-limited'],
    ['gh: Not Found (HTTP 404)', 'not-found'],
    ['gh: Could not resolve to a Repository with the name acme-synthetic/widgets', 'not-found'],
    ['gh: Resource not accessible by personal access token (HTTP 403)', 'forbidden'],
    ['gh: Forbidden (HTTP 403)', 'forbidden'],
    ['gh: Server Error (HTTP 502)', 'network'],
    ['error connecting to api.github.com', 'network'],
    ['dial tcp: lookup api.github.com: no such host', 'network'],
    ['x509: certificate signed by unknown authority', 'network'],
    ['something unexpected', 'bad-response'],
    ['', 'bad-response']
  ]

  it.each(stderr)('reads “%s” as %s', (text, code) => {
    expect(mapGhFailure(text, HOST).code).toBe(code)
  })

  it('names the host to sign in to, and keeps home folders out of what it shows', () => {
    expect(mapGhFailure('gh auth login', 'ghe.example.com').message).toContain('gh auth login --hostname ghe.example.com')
    const odd = mapGhFailure('failed to read /Users/syn-user/.config/gh/hosts.yml: odd', HOST)
    expect(odd.message).toContain('~/.config/gh/hosts.yml')
    expect(odd.message).not.toContain('syn-user')
    expect(mapGhFailure('x'.repeat(1000), HOST).message.length).toBeLessThan(220)
  })
})

describe('the changed-file list', () => {
  const lines = (entries: unknown[]): string => `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`

  it('keeps each file’s status, counts, previous path and whether GitHub sent a patch for it', async () => {
    const { transport } = fake({
      stdout: lines([
        { filename: 'src/a.ts', status: 'modified', additions: 3, deletions: 1, previous_filename: null, patched: true },
        { filename: 'src/b.ts', status: 'renamed', additions: 0, deletions: 0, previous_filename: 'src/old-b.ts', patched: false },
        { filename: 'assets/logo.png', status: 'added', additions: 0, deletions: 0, patched: false },
        { filename: 'src/odd\nname.ts', status: 'added', additions: 2, deletions: 0, patched: true },
        { filename: 'src/c.ts', status: 'removed', additions: -4, deletions: 2.5, previous_filename: '../escape', patched: true }
      ])
    })
    await expect(transport.pullFiles(HOST, OWNER, REPO, 7)).resolves.toEqual({
      capped: false,
      entries: [
        { path: 'src/a.ts', status: 'modified', additions: 3, deletions: 1, patched: true, previousPath: null },
        { path: 'src/b.ts', status: 'renamed', additions: 0, deletions: 0, patched: false, previousPath: 'src/old-b.ts' },
        { path: 'assets/logo.png', status: 'added', additions: 0, deletions: 0, patched: false, previousPath: null },
        { path: 'src/odd\nname.ts', status: 'added', additions: 2, deletions: 0, patched: true, previousPath: null },
        { path: 'src/c.ts', status: 'removed', additions: 0, deletions: 0, patched: true, previousPath: null }
      ]
    })
  })

  it('asks GitHub for whole pages of the file list and follows its pagination', async () => {
    const { transport, started } = fake({ stdout: '' })
    await transport.pullFiles(HOST, OWNER, REPO, 7)
    const [args] = await started()
    expect(args).toContain('--paginate')
    expect(args).toContain(`per_page=${PR_LIMITS.filesPerPage}`)
    expect(args.at(-1)).toBe('repos/acme-synthetic/widgets/pulls/7/files')
    expect(args[args.indexOf('--jq') + 1]).toContain('.patch != null')
  })

  it('stops at the most files TRACE reads and says the list is capped', async () => {
    const over = await fake({ files: PR_LIMITS.maxFiles + 100 }).transport.pullFiles(HOST, OWNER, REPO, 7)
    expect(over.entries).toHaveLength(PR_LIMITS.maxFiles)
    expect(over.capped).toBe(true)
    const exact = await fake({ files: PR_LIMITS.maxFiles }).transport.pullFiles(HOST, OWNER, REPO, 7)
    expect(exact.entries).toHaveLength(PR_LIMITS.maxFiles)
    expect(exact.capped).toBe(false)
  })

  it('does not present a list it could not read as a shorter one', async () => {
    await failsWith(fake({ stdout: 'not json\n' }).transport.pullFiles(HOST, OWNER, REPO, 7), 'bad-response')
    await failsWith(fake({ stdout: lines([{ filename: '../x', status: 'added' }]) }).transport.pullFiles(HOST, OWNER, REPO, 7), 'bad-response')
    await failsWith(fake({ stdout: lines([{ filename: 'a.ts' }]) }).transport.pullFiles(HOST, OWNER, REPO, 7), 'bad-response')
    await failsWith(fake({ stdout: '', stderr: 'gh: Not Found (HTTP 404)', code: 1 }).transport.pullFiles(HOST, OWNER, REPO, 7), 'not-found')
  })
})

describe('the merge base', () => {
  it('returns the commit GitHub names, in lower case', async () => {
    const { transport, started } = fake({ stdout: `  ${SHA_A.toUpperCase()}\n` })
    await expect(transport.mergeBase(HOST, OWNER, REPO, SHA_B, SHA_A)).resolves.toBe(SHA_A)
    const [args] = await started()
    expect(args.at(-1)).toBe(`repos/${OWNER}/${REPO}/compare/${SHA_B}...${SHA_A}`)
  })

  it('returns nothing, not a guess, when GitHub cannot say', async () => {
    await expect(fake({ stdout: 'null\n' }).transport.mergeBase(HOST, OWNER, REPO, SHA_B, SHA_A)).resolves.toBeNull()
    await expect(fake({ stdout: '', stderr: 'gh: Not Found (HTTP 404)', code: 1 }).transport.mergeBase(HOST, OWNER, REPO, SHA_B, SHA_A)).resolves.toBeNull()
    await expect(fake({ stdout: '', stderr: 'gh: Unprocessable Entity (HTTP 422)', code: 1 }).transport.mergeBase(HOST, OWNER, REPO, SHA_B, SHA_A)).resolves.toBeNull()
  })

  it('still reports a real failure', async () => {
    await failsWith(fake({ stderr: 'gh: Server Error (HTTP 500)', code: 1 }).transport.mergeBase(HOST, OWNER, REPO, SHA_B, SHA_A), 'network')
    await failsWith(fake({ stderr: 'gh: Bad credentials (HTTP 401)', code: 1 }).transport.mergeBase(HOST, OWNER, REPO, SHA_B, SHA_A), 'unauthenticated')
  })
})

describe('a file at a commit', () => {
  const content = (over: Record<string, unknown>): Record<string, unknown> => ({ stdout: JSON.stringify({ type: 'file', size: 11, encoding: 'base64', content: 'aGVsbG8gd29ybGQ=\n', ...over }) })

  it('returns its bytes, asking for the exact commit and encoding the path', async () => {
    const { transport, started } = fake(content({}))
    const result = await transport.fileAt(HOST, OWNER, REPO, 'src/a b/c#d.ts', SHA_A)
    expect(result).toMatchObject({ kind: 'file', size: 11 })
    expect(result.kind === 'file' && result.bytes.toString('utf8')).toBe('hello world')
    const [args] = await started()
    expect(args).toContain(`ref=${SHA_A}`)
    expect(args.at(-1)).toBe('repos/acme-synthetic/widgets/contents/src/a%20b/c%23d.ts')
  })

  it('tells a missing file from a folder, a link and a file too large to read', async () => {
    await expect(fake({ stderr: 'gh: Not Found (HTTP 404)', code: 1 }).transport.fileAt(HOST, OWNER, REPO, 'src/a.ts', SHA_A)).resolves.toEqual({ kind: 'missing' })
    await expect(fake({ stdout: JSON.stringify({ type: 'dir' }) }).transport.fileAt(HOST, OWNER, REPO, 'src', SHA_A)).resolves.toEqual({ kind: 'other', type: 'dir' })
    await expect(fake(content({ type: 'symlink', size: 4 })).transport.fileAt(HOST, OWNER, REPO, 'src/link', SHA_A)).resolves.toEqual({ kind: 'other', type: 'symlink' })
    await expect(fake(content({ size: PR_LIMITS.contentBytes + 1 })).transport.fileAt(HOST, OWNER, REPO, 'src/big.ts', SHA_A)).resolves.toEqual({ kind: 'large', size: PR_LIMITS.contentBytes + 1 })
    await expect(fake(content({ size: 500, encoding: 'none', content: '' })).transport.fileAt(HOST, OWNER, REPO, 'src/huge.ts', SHA_A)).resolves.toEqual({ kind: 'large', size: 500 })
  })

  it('reads an empty file as empty, and refuses an answer it cannot read', async () => {
    const empty = await fake(content({ size: 0, content: '' })).transport.fileAt(HOST, OWNER, REPO, 'src/empty.ts', SHA_A)
    expect(empty).toMatchObject({ kind: 'file', size: 0 })
    expect(empty.kind === 'file' && empty.bytes.length).toBe(0)
    await failsWith(fake({ stdout: 'oops' }).transport.fileAt(HOST, OWNER, REPO, 'src/a.ts', SHA_A), 'bad-response')
    await failsWith(fake({ stderr: 'gh: Forbidden (HTTP 403)', code: 1 }).transport.fileAt(HOST, OWNER, REPO, 'src/a.ts', SHA_A), 'forbidden')
  })
})

describe('running gh', () => {
  it('reports a missing executable', async () => {
    const transport = new GhCliTransport({ bin: join(dir, 'no-such-gh') })
    await failsWith(transport.graphql(HOST, 'head', {}), 'gh-missing')
  })

  it('gives up on a call that takes too long', async () => {
    const { transport } = fake({ sleepMs: 5000 }, { timeoutMs: 400 })
    await failsWith(transport.graphql(HOST, 'head', {}), 'network')
  })

  it('refuses more output than it reads', async () => {
    const { transport } = fake({ megabytes: 9 })
    await failsWith(transport.graphql(HOST, 'head', {}), 'too-large')
  })

  it('runs gh without the settings that change how it behaves, and keeps its sign-in settings', async () => {
    const { transport, calls } = fake(answer({}), { env: { ...process.env, GH_REPO: 'other/repo', GH_PAGER: 'less', DEBUG: 'api', GH_HOST: 'ghe.example.com' } })
    await transport.graphql(HOST, 'head', {})
    const [call] = await calls()
    expect(call.env).toEqual({ GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1', GH_PAGER: null, GH_REPO: null, DEBUG: null, GH_HOST: 'ghe.example.com' })
    const env = ghEnvironment({ GH_PAGER: 'less', PAGER: 'less', EDITOR: 'vim', BROWSER: 'open', GH_FORCE_TTY: '1', PATH: '/bin', GH_HOST: 'ghe.example.com' })
    expect(env).toMatchObject({ PATH: '/bin', GH_HOST: 'ghe.example.com', GH_PROMPT_DISABLED: '1', GH_SPINNER_DISABLED: '1', CLICOLOR: '0' })
    for (const key of ['GH_PAGER', 'PAGER', 'EDITOR', 'BROWSER', 'GH_FORCE_TTY']) expect(env).not.toHaveProperty(key)
  })

  it('never runs more gh processes at once than it is allowed', async () => {
    const { transport, calls } = fake({ ...answer({}), sleepMs: 300 }, { maxConcurrent: 2 })
    await Promise.all(Array.from({ length: 6 }, () => transport.graphql(HOST, 'head', {})))
    const events = (await calls()).sort((a, b) => a.at - b.at || (a.event === 'end' ? -1 : 1))
    let running = 0
    let most = 0
    for (const event of events) {
      running += event.event === 'start' ? 1 : -1
      most = Math.max(most, running)
    }
    expect(events.filter((e) => e.event === 'start')).toHaveLength(6)
    expect(most).toBeLessThanOrEqual(2)
  })

  it('stops waiting for a turn when the caller cancels, and starts nothing for it', async () => {
    const { transport, started } = fake({ ...answer({}), sleepMs: 600 }, { maxConcurrent: 1 })
    const first = transport.graphql(HOST, 'head', {})
    for (let i = 0; i < 100 && (await started()).length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 50))
    const controller = new AbortController()
    const queued = transport.graphql(HOST, 'head', {}, controller.signal)
    controller.abort()
    const error = await queued.then(
      () => null,
      (e: unknown) => e
    )
    expect(isAbortError(error)).toBe(true)
    await expect(first).resolves.toEqual({})
    expect(await started()).toHaveLength(1)
  })

  it('stops a call that is running when the caller cancels', async () => {
    const { transport, started } = fake({ sleepMs: 5000 })
    const controller = new AbortController()
    const running = transport.graphql(HOST, 'head', {}, controller.signal)
    for (let i = 0; i < 100 && (await started()).length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 50))
    controller.abort()
    const error = await running.then(
      () => null,
      (e: unknown) => e
    )
    expect(isAbortError(error)).toBe(true)
  })
})

describe('finding gh', () => {
  const name = process.platform === 'win32' ? 'gh.exe' : 'gh'

  it('uses TRACE_GH_BIN when it is an absolute path to something runnable, and otherwise searches PATH', async () => {
    const bin = join(dir, 'path-bin')
    await mkdir(bin, { recursive: true })
    await writeFile(join(bin, name), '#!/bin/sh\nexit 0\n')
    await chmod(join(bin, name), 0o755)
    expect(await findGh({ TRACE_GH_BIN: process.execPath, PATH: '' })).toBe(process.execPath)
    expect(await findGh({ PATH: bin })).toBe(join(bin, name))
    expect(await findGh({ TRACE_GH_BIN: 'gh', PATH: bin })).toBe(join(bin, name))
    expect(await findGh({ TRACE_GH_BIN: join(dir, 'missing'), PATH: bin })).toBe(join(bin, name))
  })
})

describe('hosts and links', () => {
  it('reads github.com, GitHub Enterprise Cloud tenants and listed hosts, and nothing else', () => {
    for (const host of ['github.com', 'GitHub.com', 'octo.ghe.com']) expect(isAllowedHost(host, {}), host).toBe(true)
    for (const host of ['ghe.com', 'evil.com', 'github.com.evil.com', 'notgithub.com', 'a.b.ghe.com', 'localhost', '', 'git hub.com', 'ghe.example.com']) expect(isAllowedHost(host, {}), host).toBe(false)
    const env = { TRACE_GITHUB_HOSTS: 'ghe.example.com, other.example.org' }
    expect(isAllowedHost('ghe.example.com', env)).toBe(true)
    expect(isAllowedHost('OTHER.example.org', env)).toBe(true)
    expect(isAllowedHost('third.example.net', env)).toBe(false)
  })

  it('hands the browser only https links to a host it reads', () => {
    const ok = 'https://github.com/acme-synthetic/widgets/pull/7#discussion_r1'
    expect(externalLink(ok, {})).toBe(ok)
    expect(externalLink('https://ghe.example.com/a/b/pull/1', { TRACE_GITHUB_HOSTS: 'ghe.example.com' })).toBe('https://ghe.example.com/a/b/pull/1')
    for (const bad of ['http://github.com/a', 'javascript:alert(1)', 'file:///etc/passwd', 'https://user:pw@github.com/a', 'https://github.com:8443/a', 'https://evil.com/a', 'https://github.com.evil.com/a', '/relative', '', 'not a url', 42, null, undefined, `https://github.com/${'a'.repeat(2100)}`]) {
      expect(externalLink(bad, {}), String(bad)).toBeNull()
    }
    expect(externalLink('https://ghe.example.com/a', {})).toBeNull()
  })
})
