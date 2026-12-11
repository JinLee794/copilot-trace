// Read-only GitHub access for pull-request review. Main process only.
//
// Safety model: GitHub is reached only through the GitHub CLI (`gh api`), which keeps its own sign-in; TRACE never
// reads, stores or logs a token. `gh` never runs through a shell, every argument is built here from validated values,
// and the transport offers four operations only (list a pull request's files, find a merge base, read a file at a
// commit, run one of the fixed GraphQL queries below). REST calls are always GET. GraphQL goes over POST by design,
// so its safety is the query text: only the constants in QUERIES can be sent, and none of them mutates anything.
import { execFile } from 'node:child_process'
import { access, constants as fsConstants } from 'node:fs/promises'
import { delimiter, isAbsolute, join } from 'node:path'
import { redactHome } from '../core/paths'
import { PrError, PR_LIMITS } from '../core/pr'

// --- Hosts -----------------------------------------------------------------------------------------------------

const HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/

/** `github.com`, any `*.ghe.com` tenant, and the hosts a user lists in TRACE_GITHUB_HOSTS (GitHub Enterprise Server). */
export function isAllowedHost(host: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const name = host.toLowerCase()
  if (!HOST.test(name)) return false
  if (name === 'github.com' || /^[a-z0-9-]+\.ghe\.com$/.test(name)) return true
  return (env.TRACE_GITHUB_HOSTS ?? '')
    .split(/[\s,]+/)
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean)
    .includes(name)
}

/**
 * A link the desktop app may hand to the person's own browser: https, a GitHub host TRACE reads, no credentials and
 * no non-default port. Anything else is refused, so a page cannot use the window-open hook to launch other schemes.
 */
export function externalLink(url: unknown, env: NodeJS.ProcessEnv = process.env): string | null {
  if (typeof url !== 'string' || url.length === 0 || url.length > 2048) return null
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '' || parsed.port !== '') return null
  return isAllowedHost(parsed.hostname, env) ? parsed.href : null
}

// --- Queries ---------------------------------------------------------------------------------------------------

const ACTOR = '__typename login url'
const AUTHOR = `author { ${ACTOR} }`
const COMMENT_FIELDS = `id url body createdAt updatedAt lastEditedAt isMinimized minimizedReason authorAssociation path line originalLine commit { oid } originalCommit { oid } replyTo { id } pullRequestReview { state } ${AUTHOR}`
const THREAD_FIELDS = `id isResolved isOutdated isCollapsed path line originalLine startLine originalStartLine diffSide startDiffSide subjectType resolvedBy { ${ACTOR} }`
const PAGE = 'totalCount pageInfo { hasNextPage endCursor }'
const REPO_PR = (inner: string): string => `repository(owner: $owner, name: $name) { pullRequest(number: $number) { id ${inner} } }`
const PAGE_VARS = '$owner: String!, $name: String!, $number: Int!, $first: Int!, $after: String'

/** Every request TRACE sends to GraphQL. Constant text: variables are the only thing that changes. */
export const QUERIES = {
  meta: `query PrMeta($owner: String!, $name: String!, $number: Int!) { ${REPO_PR(
    `number url title state isDraft merged baseRefName headRefName baseRefOid headRefOid headRepository { nameWithOwner } ${AUTHOR} createdAt updatedAt changedFiles additions deletions body reviewThreads { totalCount } comments { totalCount } reviews { totalCount }`
  )} }`,
  head: `query PrHead($owner: String!, $name: String!, $number: Int!) { ${REPO_PR('state headRefOid baseRefOid updatedAt')} }`,
  threads: `query PrThreads(${PAGE_VARS}) { ${REPO_PR(
    `reviewThreads(first: $first, after: $after) { ${PAGE} nodes { ${THREAD_FIELDS} head: comments(first: 1) { totalCount nodes { ${COMMENT_FIELDS} } } tail: comments(last: 1) { nodes { id createdAt ${AUTHOR} } } } }`
  )} }`,
  discussion: `query PrDiscussion(${PAGE_VARS}) { ${REPO_PR(
    `comments(first: $first, after: $after) { ${PAGE} nodes { id url body createdAt updatedAt lastEditedAt isMinimized authorAssociation ${AUTHOR} } }`
  )} }`,
  reviews: `query PrReviews(${PAGE_VARS}) { ${REPO_PR(
    `reviews(first: $first, after: $after) { ${PAGE} nodes { id url state submittedAt createdAt updatedAt lastEditedAt body authorAssociation commit { oid } ${AUTHOR} } }`
  )} }`,
  thread: `query PrThread($id: ID!, $first: Int!) { node(id: $id) { __typename ... on PullRequestReviewThread { ${THREAD_FIELDS} pullRequest { id } comments(first: $first) { totalCount nodes { ${COMMENT_FIELDS} } } } } }`,
  note: `query PrNote($id: ID!) { node(id: $id) { __typename ... on IssueComment { id url body createdAt updatedAt lastEditedAt isMinimized authorAssociation ${AUTHOR} pullRequest { id } } ... on PullRequestReview { id url state submittedAt createdAt updatedAt lastEditedAt body authorAssociation commit { oid } ${AUTHOR} pullRequest { id } } } }`
} as const

export type QueryName = keyof typeof QUERIES

for (const [name, text] of Object.entries(QUERIES)) {
  if (/\b(?:mutation|subscription)\b/i.test(text)) throw new Error(`GraphQL query ${name} must be read-only`)
}

export type GraphqlVariables = Readonly<Record<string, string | number | null | undefined>>

// --- Transport -------------------------------------------------------------------------------------------------

/** One entry of a pull request's file list, as GitHub reports it. */
export interface GhFileEntry {
  path: string
  /** GitHub's word: added, removed, modified, renamed, copied, changed, unchanged. */
  status: string
  additions: number
  deletions: number
  /**
   * GitHub sent a patch for the file. Without one (a binary or empty file, or a diff past GitHub's size limits) the counts
   * are zero whatever changed, so they say nothing.
   */
  patched: boolean
  previousPath: string | null
}

export interface GhFileList {
  entries: GhFileEntry[]
  /** More entries were reported than TRACE reads. */
  capped: boolean
}

export type GhFileAt =
  | { kind: 'missing' }
  /** A folder, a submodule or a symbolic link: nothing to compare as text. */
  | { kind: 'other'; type: string }
  | { kind: 'file'; bytes: Buffer; size: number }
  /** A file above the read limit. Its size is known; its text is not read. */
  | { kind: 'large'; size: number }

export interface GitHubTransport {
  graphql(host: string, query: QueryName, variables: GraphqlVariables, signal?: AbortSignal): Promise<unknown>
  /** The pull request's changed files, in GitHub's order, at most PR_LIMITS.maxFiles. */
  pullFiles(host: string, owner: string, repo: string, number: number, signal?: AbortSignal): Promise<GhFileList>
  /** The commit two commits diverged from, or null when GitHub cannot say. */
  mergeBase(host: string, owner: string, repo: string, base: string, head: string, signal?: AbortSignal): Promise<string | null>
  /** One file as it was at a commit. */
  fileAt(host: string, owner: string, repo: string, path: string, sha: string, signal?: AbortSignal): Promise<GhFileAt>
}

const SEGMENT = /^[A-Za-z0-9._-]{1,100}$/
const OWNER_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/
const SHA = /^[0-9a-f]{40,64}$/
const VARIABLE_NAME = /^[a-z][A-Za-z0-9]{0,30}$/
const MAX_PATH = 4096

function assertRepo(host: string, owner: string, repo: string): void {
  if (!HOST.test(host) || !OWNER_SEGMENT.test(owner) || !SEGMENT.test(repo) || repo === '.' || repo === '..') {
    throw new PrError('bad-reference', 'That is not a valid repository.')
  }
}

function isSafePath(path: string): boolean {
  if (path === '' || path.length > MAX_PATH || path.includes('\0') || path.startsWith('/')) return false
  return !path.split('/').some((segment) => segment === '' || segment === '..')
}

const encodePath = (path: string): string => path.split('/').map(encodeURIComponent).join('/')

// The `gh` executable. A desktop app started from the Dock or Finder has a minimal PATH, so the usual install
// locations are searched as well.

const GH_FALLBACK_DIRS = process.platform === 'win32' ? [] : ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']

async function isExecutable(file: string): Promise<boolean> {
  try {
    await access(file, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

export async function findGh(env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const name = process.platform === 'win32' ? 'gh.exe' : 'gh'
  const override = env.TRACE_GH_BIN?.trim()
  if (override && isAbsolute(override) && (await isExecutable(override))) return override
  const dirs = [...(env.PATH ?? env.Path ?? '').split(delimiter), ...GH_FALLBACK_DIRS]
  if (process.platform === 'win32') {
    for (const base of [env.ProgramFiles, env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs')]) {
      if (base) dirs.push(join(base, 'GitHub CLI'))
    }
  }
  const seen = new Set<string>()
  for (const dir of dirs) {
    if (!dir || !isAbsolute(dir) || seen.has(dir)) continue
    seen.add(dir)
    const candidate = join(dir, name)
    if (await isExecutable(candidate)) return candidate
  }
  return null
}

/** The environment `gh` runs in: credentials and configuration pass through, anything that changes its behaviour is set or removed. */
export function ghEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && !/^(?:GH_DEBUG|DEBUG|GH_FORCE_TTY|GH_PAGER|PAGER|GH_BROWSER|BROWSER|GH_EDITOR|EDITOR|VISUAL|GH_PATH|GH_REPO)$/i.test(key)) env[key] = value
  }
  env.GH_PROMPT_DISABLED = '1'
  env.GH_NO_UPDATE_NOTIFIER = '1'
  env.GH_SPINNER_DISABLED = '1'
  env.NO_COLOR = '1'
  env.CLICOLOR = '0'
  return env
}

interface ExecResult {
  code: number
  stdout: Buffer
  stderr: string
}

interface ExecFailure extends Error {
  code?: number | string | null
  killed?: boolean
}

const toBuffer = (value: Buffer | string | undefined): Buffer => (Buffer.isBuffer(value) ? value : Buffer.from(value ?? '', 'utf8'))

/** Turns what `gh` printed on failure into a failure the person can act on. */
export function mapGhFailure(stderr: string, host: string): PrError {
  const text = redactHome(stderr.replace(/\s+/g, ' ').trim())
  if (/gh auth login|authentication required|bad credentials|http 401|not logged in|no oauth token/i.test(text)) {
    return new PrError('unauthenticated', `The GitHub CLI is not signed in to ${host}. Run "gh auth login --hostname ${host}" in a terminal, then try again.`)
  }
  if (/saml/i.test(text)) {
    return new PrError('forbidden', 'That organization requires SAML single sign-on. Authorize the GitHub CLI for it on GitHub, then try again.')
  }
  if (/rate limit|http 429|abuse detection/i.test(text)) {
    return new PrError('rate-limited', 'GitHub is rate limiting this account. Wait a few minutes, then try again.')
  }
  if (/http 404|not found|could not resolve to a/i.test(text)) {
    return new PrError('not-found', 'GitHub could not find that pull request, or this account cannot see it.')
  }
  if (/http 403|forbidden|resource not accessible|insufficient/i.test(text)) {
    return new PrError('forbidden', 'This GitHub account is not allowed to read that pull request.')
  }
  if (/http 5\d\d/i.test(text)) return new PrError('network', 'GitHub returned a server error. Try again in a moment.')
  if (/connect|dial tcp|no such host|timeout|timed out|network|econn|enotfound|eai_again|tls|certificate/i.test(text)) {
    return new PrError('network', 'Could not reach GitHub. Check the network connection and try again.')
  }
  return new PrError('bad-response', `The GitHub CLI failed${text ? `: ${text.slice(0, 160)}` : '.'}`)
}

/** GraphQL answers can carry `errors` next to (or instead of) data; any error means the answer is not usable. */
function graphqlError(errors: unknown[], host: string): PrError {
  const first = errors[0] as { type?: unknown; message?: unknown } | undefined
  const type = typeof first?.type === 'string' ? first.type : ''
  const message = typeof first?.message === 'string' ? first.message : ''
  if (type === 'NOT_FOUND') return new PrError('not-found', 'GitHub could not find that pull request, or this account cannot see it.')
  if (type === 'RATE_LIMITED') return new PrError('rate-limited', 'GitHub is rate limiting this account. Wait a few minutes, then try again.')
  if (/saml/i.test(message)) return mapGhFailure(message, host)
  if (type === 'FORBIDDEN' || type === 'INSUFFICIENT_SCOPES') return new PrError('forbidden', 'This GitHub account is not allowed to read that pull request.')
  if (type === 'SERVICE_UNAVAILABLE' || type === 'timeout') return new PrError('network', 'GitHub could not answer in time. Try again in a moment.')
  return new PrError('bad-response', `GitHub reported an error${message ? `: ${redactHome(message).slice(0, 160)}` : '.'}`)
}

export interface GhCliOptions {
  /** Executable to run. Defaults to the `gh` found by `findGh`. */
  bin?: string
  /** Arguments placed before gh's own (used to run a stand-in script). */
  binArgs?: readonly string[]
  env?: NodeJS.ProcessEnv
  /** Time limit for one call. Default 30 s. */
  timeoutMs?: number
  /** Most `gh` processes running at once. Default 4. */
  maxConcurrent?: number
}

const DEFAULT_TIMEOUT_MS = 30_000
const LIST_TIMEOUT_MS = 120_000
const GRAPHQL_BYTES = 8 * 1024 * 1024
const LIST_BYTES = 16 * 1024 * 1024
const FILE_JSON_BYTES = 2 * 1024 * 1024
/** Entries are `tojson` lines, so a path with a line break stays one record. */
const FILES_JQ = '.[] | {filename, status, additions, deletions, previous_filename, patched: (.patch != null)} | tojson'
const FILE_JQ = 'if type == "array" then {type: "dir"} else {type, size, encoding, content} end | tojson'

class Gate {
  private active = 0
  private readonly waiting: (() => void)[] = []
  constructor(private readonly limit: number) {}

  async run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.active >= this.limit) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = (): void => {
          const at = this.waiting.indexOf(go)
          if (at >= 0) this.waiting.splice(at, 1)
          reject(abortError())
        }
        const go = (): void => {
          signal?.removeEventListener('abort', onAbort)
          resolve()
        }
        if (signal?.aborted) return reject(abortError())
        signal?.addEventListener('abort', onAbort, { once: true })
        this.waiting.push(go)
      })
    }
    this.active++
    try {
      return await task()
    } finally {
      this.active--
      this.waiting.shift()?.()
    }
  }
}

export function abortError(): Error {
  const error = new Error('Cancelled.')
  error.name = 'AbortError'
  return error
}

export const isAbortError = (error: unknown): boolean => error instanceof Error && error.name === 'AbortError'

export class GhCliTransport implements GitHubTransport {
  private readonly gate: Gate
  private readonly timeoutMs: number
  private located: Promise<string | null> | null = null

  constructor(private readonly options: GhCliOptions = {}) {
    this.gate = new Gate(Math.max(1, options.maxConcurrent ?? 4))
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  }

  private async binary(): Promise<string> {
    if (this.options.bin) return this.options.bin
    this.located ??= findGh(this.options.env ?? process.env)
    const found = await this.located
    if (found === null) {
      this.located = null
      throw new PrError('gh-missing', 'The GitHub CLI (gh) was not found. Install it from https://cli.github.com and run "gh auth login", then try again.')
    }
    return found
  }

  private async exec(args: readonly string[], limits: { maxBuffer: number; timeoutMs?: number }, signal?: AbortSignal): Promise<ExecResult> {
    const bin = await this.binary()
    return this.gate.run(
      () =>
        new Promise<ExecResult>((resolve, reject) => {
          execFile(
            bin,
            [...(this.options.binArgs ?? []), ...args],
            { env: ghEnvironment(this.options.env), timeout: limits.timeoutMs ?? this.timeoutMs, maxBuffer: limits.maxBuffer, windowsHide: true, encoding: 'buffer', signal },
            (error, stdout, stderr) => {
              const out = toBuffer(stdout)
              const err = toBuffer(stderr).toString('utf8')
              if (!error) return resolve({ code: 0, stdout: out, stderr: err })
              const failure = error as ExecFailure
              if (failure.name === 'AbortError' || failure.code === 'ABORT_ERR') return reject(abortError())
              if (failure.code === 'ENOENT') return reject(new PrError('gh-missing', 'The GitHub CLI (gh) could not be started. Install it from https://cli.github.com and run "gh auth login".'))
              if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return reject(new PrError('too-large', 'GitHub sent more data than TRACE reads at once.'))
              if (failure.killed) return reject(new PrError('network', 'GitHub did not answer in time. Try again in a moment.'))
              if (typeof failure.code === 'number') return resolve({ code: failure.code, stdout: out, stderr: err })
              reject(new PrError('bad-response', `The GitHub CLI could not run: ${redactHome(String(failure.message)).slice(0, 160)}`))
            }
          )
        }),
      signal
    )
  }

  /** `gh api` for a REST read: always GET, parameters go in the query string as plain strings. */
  private rest(host: string, endpoint: string, params: Record<string, string>, extra: readonly string[]): string[] {
    const args = ['api', '--hostname', host, '--method', 'GET']
    for (const [key, value] of Object.entries(params)) args.push('-f', `${key}=${value}`)
    args.push(...extra, endpoint)
    return args
  }

  async graphql(host: string, query: QueryName, variables: GraphqlVariables, signal?: AbortSignal): Promise<unknown> {
    if (!HOST.test(host)) throw new PrError('bad-reference', 'That is not a valid GitHub host.')
    const text = QUERIES[query]
    if (typeof text !== 'string') throw new PrError('bad-response', 'Unknown query.')
    const args = ['api', 'graphql', '--hostname', host, '-f', `query=${text}`]
    for (const [key, value] of Object.entries(variables)) {
      if (value === undefined || value === null) continue
      if (!VARIABLE_NAME.test(key)) throw new PrError('bad-response', 'Invalid query variable.')
      if (typeof value === 'number') {
        if (!Number.isSafeInteger(value) || value < 0) throw new PrError('bad-response', 'Invalid query variable.')
        args.push('-F', `${key}=${value}`)
      } else {
        if (value.length > 400 || value.includes('\0')) throw new PrError('bad-response', 'Invalid query variable.')
        args.push('-f', `${key}=${value}`)
      }
    }
    const result = await this.exec(args, { maxBuffer: GRAPHQL_BYTES }, signal)
    let body: { data?: unknown; errors?: unknown } | null = null
    try {
      const parsed: unknown = JSON.parse(result.stdout.toString('utf8'))
      if (typeof parsed === 'object' && parsed !== null) body = parsed as { data?: unknown; errors?: unknown }
    } catch {
      body = null
    }
    if (body && Array.isArray(body.errors) && body.errors.length > 0) throw graphqlError(body.errors, host)
    if (result.code !== 0) throw mapGhFailure(result.stderr, host)
    if (!body || body.data === undefined || body.data === null) throw new PrError('bad-response', 'GitHub sent an answer TRACE could not read.')
    return body.data
  }

  async pullFiles(host: string, owner: string, repo: string, number: number, signal?: AbortSignal): Promise<GhFileList> {
    assertRepo(host, owner, repo)
    if (!Number.isSafeInteger(number) || number < 1) throw new PrError('bad-reference', 'That is not a valid pull request number.')
    const args = this.rest(host, `repos/${owner}/${repo}/pulls/${number}/files`, { per_page: String(PR_LIMITS.filesPerPage) }, ['--paginate', '--jq', FILES_JQ])
    const result = await this.exec(args, { maxBuffer: LIST_BYTES, timeoutMs: LIST_TIMEOUT_MS }, signal)
    if (result.code !== 0) throw mapGhFailure(result.stderr, host)
    const entries: GhFileEntry[] = []
    let capped = false
    for (const line of result.stdout.toString('utf8').split('\n')) {
      if (line.trim() === '') continue
      if (entries.length >= PR_LIMITS.maxFiles) {
        capped = true
        break
      }
      const entry = parseFileEntry(line)
      if (!entry) throw new PrError('bad-response', 'GitHub listed a changed file TRACE could not read.')
      entries.push(entry)
    }
    return { entries, capped }
  }

  async mergeBase(host: string, owner: string, repo: string, base: string, head: string, signal?: AbortSignal): Promise<string | null> {
    assertRepo(host, owner, repo)
    if (!SHA.test(base) || !SHA.test(head)) throw new PrError('bad-response', 'Invalid commit.')
    const args = this.rest(host, `repos/${owner}/${repo}/compare/${base}...${head}`, { per_page: '1' }, ['--jq', '.merge_base_commit.sha'])
    const result = await this.exec(args, { maxBuffer: LIST_BYTES, timeoutMs: LIST_TIMEOUT_MS }, signal)
    if (result.code !== 0) {
      if (mapGhFailure(result.stderr, host).code === 'not-found' || /http 422/i.test(result.stderr)) return null
      throw mapGhFailure(result.stderr, host)
    }
    const sha = result.stdout.toString('utf8').trim().toLowerCase()
    return SHA.test(sha) ? sha : null
  }

  async fileAt(host: string, owner: string, repo: string, path: string, sha: string, signal?: AbortSignal): Promise<GhFileAt> {
    assertRepo(host, owner, repo)
    if (!SHA.test(sha) || !isSafePath(path)) throw new PrError('bad-response', 'Invalid file.')
    const args = this.rest(host, `repos/${owner}/${repo}/contents/${encodePath(path)}`, { ref: sha }, ['--jq', FILE_JQ])
    const result = await this.exec(args, { maxBuffer: FILE_JSON_BYTES }, signal)
    if (result.code !== 0) {
      if (mapGhFailure(result.stderr, host).code === 'not-found') return { kind: 'missing' }
      throw mapGhFailure(result.stderr, host)
    }
    return parseFileAt(result.stdout.toString('utf8'))
  }
}

function parseFileEntry(line: string): GhFileEntry | null {
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    return null
  }
  if (typeof value !== 'object' || value === null) return null
  const v = value as Record<string, unknown>
  const count = (n: unknown): number => (typeof n === 'number' && Number.isInteger(n) && n >= 0 ? n : 0)
  if (typeof v.filename !== 'string' || !isSafePath(v.filename) || typeof v.status !== 'string') return null
  const previous = typeof v.previous_filename === 'string' && isSafePath(v.previous_filename) ? v.previous_filename : null
  return { path: v.filename, status: v.status.slice(0, 20), additions: count(v.additions), deletions: count(v.deletions), patched: v.patched === true, previousPath: previous }
}

function parseFileAt(text: string): GhFileAt {
  let value: unknown
  try {
    value = JSON.parse(text.trim())
  } catch {
    throw new PrError('bad-response', 'GitHub sent a file TRACE could not read.')
  }
  const v = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>
  const type = typeof v.type === 'string' ? v.type : 'unknown'
  if (type !== 'file') return { kind: 'other', type }
  const size = typeof v.size === 'number' && Number.isInteger(v.size) && v.size >= 0 ? v.size : 0
  if (size > PR_LIMITS.contentBytes) return { kind: 'large', size }
  if (v.encoding !== 'base64' || typeof v.content !== 'string') return size === 0 ? { kind: 'file', bytes: Buffer.alloc(0), size } : { kind: 'large', size }
  return { kind: 'file', bytes: Buffer.from(v.content, 'base64'), size }
}
