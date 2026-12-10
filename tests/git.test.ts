// Integration tests: every case runs the real `git` against throwaway repositories under os.tmpdir().
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { devNull, tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { WORKTREE_HEAD } from '../src/core/gitTypes'
import type { ChangedFile, ChangeSet, DiffLine, FileDiff, RepoInfo } from '../src/core/gitTypes'
import { GitError, GitService } from '../src/main/git'
import type { GitErrorCode } from '../src/main/git'

const SECRET = 'TOP-SECRET-DO-NOT-LEAK'

// Deliberately awkward user configuration: the service must not be thrown off by any of it.
const USER_GITCONFIG = [
  '[color]\n\tui = always',
  '[diff]\n\tnoprefix = true\n\tsuppressBlankEmpty = true\n\trenames = false\n\tcontext = 0',
  '[core]\n\tquotepath = true',
  '[status]\n\tshowUntrackedFiles = no',
  ''
].join('\n')

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Trace Test',
  GIT_AUTHOR_EMAIL: 'trace@example.invalid',
  GIT_COMMITTER_NAME: 'Trace Test',
  GIT_COMMITTER_EMAIL: 'trace@example.invalid'
}
const AMBIENT_GIT_VARS = /^GIT_(DIR|WORK_TREE|INDEX_FILE|CONFIG\w*|OPTIONAL_LOCKS|EXTERNAL_DIFF|PAGER|TRACE\w*|AUTHOR_\w+|COMMITTER_\w+)$/

const SAFE_PREFIX = [
  '--no-pager',
  '--no-optional-locks',
  '-c',
  'core.fsmonitor=false',
  '-c',
  `core.hooksPath=${devNull}`,
  '-c',
  'protocol.ext.allow=never',
  '-c',
  'diff.external=',
  '-c',
  'core.quotepath=false',
  '--literal-pathspecs'
]
const READ_ONLY_SUBCOMMANDS = new Set([
  'rev-parse',
  'symbolic-ref',
  'for-each-ref',
  'status',
  'merge-base',
  'diff',
  'show',
  'ls-files',
  'cat-file',
  'config'
])
const FILTER_SCAN_ARGS = ['config', '--null', '--get-regexp', '^filter\\..*\\.(clean|smudge|process|required)$']

/** The `-c` arguments that switch off the filter drivers with these names. */
const filterOverrides = (...names: string[]): string[] =>
  names.flatMap((name) => [
    '-c', `filter.${name}.clean=`,
    '-c', `filter.${name}.smudge=`,
    '-c', `filter.${name}.process=`,
    '-c', `filter.${name}.required=false`
  ])

const BAD_REFS = [
  '--upload-pack=evil',
  '-x',
  '--output=pwned.txt',
  'a b',
  'HEAD..main',
  'main..',
  '',
  'x'.repeat(201),
  "x'y",
  'a;b',
  '$(touch x)',
  'main\n',
  'HEAD@{1}',
  'nope',
  'refs/heads/nope',
  'main:README.md'
]

const BAD_PATHS = [
  '../../etc/passwd',
  '/etc/passwd',
  'C:\\Windows\\win.ini',
  'src/../README.md',
  'README.md',
  'staged.txt',
  '',
  'src/app.ts\0',
  '.',
  'src',
  'src/'
]

function gitEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (!AMBIENT_GIT_VARS.test(key)) env[key] = value
  }
  return { ...env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1', ...IDENTITY, ...extra }
}

function git(cwd: string, args: string[], extraEnv: Record<string, string> = {}): string {
  const defaults = ['-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', '-c', 'core.autocrlf=false']
  return execFileSync('git', [...defaults, ...args], {
    cwd,
    env: gitEnv(extraEnv),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  })
}

let tick = 0
/** Strictly increasing commit dates keep ref ordering deterministic. */
function stamp(): Record<string, string> {
  tick += 1
  const date = new Date(Date.UTC(2024, 0, 1, 0, tick)).toISOString()
  return { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }
}

function initRepo(dir: string, branch = 'main'): void {
  mkdirSync(dir, { recursive: true })
  git(dir, ['init', '-q', '--template=', `--initial-branch=${branch}`])
  mkdirSync(join(dir, '.git', 'info'), { recursive: true })
}

function write(repo: string, path: string, content: string | Buffer): void {
  const full = join(repo, path)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content)
}

/** Rewrites a file and dates it in the future, so git has to read its content to tell whether it changed. */
function rewrite(repo: string, path: string, content: string): void {
  write(repo, path, content)
  const later = new Date(Date.now() + 10_000)
  utimesSync(join(repo, path), later, later)
}

function commit(repo: string, message: string): string {
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', message], stamp())
  return git(repo, ['rev-parse', 'HEAD']).trim()
}

const numbered = (count: number, prefix = 'line '): string =>
  Array.from({ length: count }, (_, i) => `${prefix}${i + 1}\n`).join('')

const APP_BASE_LINES = Array.from({ length: 20 }, (_, i) => (i === 4 ? '' : `line ${i + 1}`))
const APP_FEATURE_LINES = [...APP_BASE_LINES]
APP_FEATURE_LINES.splice(18, 0, 'inserted after 18')
APP_FEATURE_LINES.splice(11, 1)
APP_FEATURE_LINES[2] = 'line 3 changed'
const toText = (lines: string[]): string => `${lines.join('\n')}\n`

const LOGO_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, 0, 255])

interface Fixture {
  repo: string
  outside: string
  baseSha: string
  mainTip: string
  featureTip: string
}

/** main: base commit, then moves on. feature: branched from base, then a working tree on top. */
function buildFixture(root: string): Fixture {
  const repo = join(root, 'trace-fixture')
  const outside = join(root, 'outside')
  write(outside, 'secret.txt', `${SECRET}\n`)
  initRepo(repo)
  write(repo, '.gitignore', '*.log\n')
  write(repo, 'README.md', '# Fixture\n')
  write(repo, 'x.txt', 'x\n')
  write(repo, '[x].txt', 'bracket\n')
  write(repo, 'docs/remove-me.md', '# Remove me\nsome text\n')
  write(repo, 'docs/guide.md', numbered(10, 'guide line '))
  write(repo, 'src/app.ts', toText(APP_BASE_LINES))
  write(repo, 'src/old-name.ts', numbered(12, 'old line '))
  write(repo, 'scripts/run.sh', '#!/bin/sh\necho run\n')
  const baseSha = commit(repo, 'base')
  git(repo, ['tag', 'v1'])

  git(repo, ['checkout', '-q', '-b', 'feature'])
  write(repo, 'src/app.ts', toText(APP_FEATURE_LINES))
  write(repo, 'src/new-file.ts', numbered(5, 'new '))
  rmSync(join(repo, 'docs/remove-me.md'))
  git(repo, ['mv', 'docs/guide.md', 'docs/handbook.md'])
  git(repo, ['mv', 'src/old-name.ts', 'src/renamed.ts'])
  write(repo, 'src/renamed.ts', numbered(12, 'old line ').replace('old line 6\n', 'old line 6 edited\n'))
  chmodSync(join(repo, 'scripts/run.sh'), 0o755)
  write(repo, 'assets/logo.bin', LOGO_BYTES)
  write(repo, 'with space/na\u00efve file.txt', 'hello\nworld\n')
  write(repo, 'x.txt', 'x changed\n')
  write(repo, '[x].txt', 'bracket changed\n')
  write(repo, 'big.txt', numbered(200, 'big line number '))
  write(repo, 'wide.txt', `${'\u00e9'.repeat(400)}\n`)
  const featureTip = commit(repo, 'feature work')
  git(repo, ['tag', '-a', 'v2', '-m', 'second'], stamp())

  git(repo, ['checkout', '-q', 'main'])
  write(repo, 'README.md', '# Fixture\nmain moved on\n')
  write(repo, 'main-only.txt', 'main only\n')
  const mainTip = commit(repo, 'main moves on')
  git(repo, ['checkout', '-q', 'feature'])
  git(repo, ['update-ref', 'refs/remotes/origin/main', mainTip])
  git(repo, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'])

  write(repo, 'src/new-file.ts', `${numbered(5, 'new ')}new 6\n`)
  write(repo, 'staged.txt', 'staged\n')
  git(repo, ['add', 'staged.txt'])
  rmSync(join(repo, 'x.txt'))
  write(repo, 'notes/todo.txt', numbered(4, 'todo item number '))
  write(repo, 'scratch.dat', Buffer.from([1, 2, 0, 3]))
  write(repo, 'r\u00e9sum\u00e9.txt', 'cv\n')
  write(repo, 'empty.txt', '')
  write(repo, 'debug.log', 'ignored\n')
  symlinkSync(join(outside, 'secret.txt'), join(repo, 'sneaky'))
  return { repo, outside, baseSha, mainTip, featureTip }
}

/** Two branches off `main` with a committed change; no working-tree changes. */
function buildSmall(root: string, name: string): { repo: string; baseSha: string; featureSha: string } {
  const repo = join(root, name)
  initRepo(repo)
  write(repo, 'a.txt', 'one\n')
  write(repo, 'dir/inner.txt', 'inner\n')
  const baseSha = commit(repo, 'base')
  git(repo, ['checkout', '-q', '-b', 'feature'])
  write(repo, 'a.txt', 'one\nchanged\n')
  const featureSha = commit(repo, 'feature')
  return { repo, baseSha, featureSha }
}

const rows = (lines: DiffLine[]): string[] =>
  lines.map((line) => `${{ add: '+', del: '-', context: ' ' }[line.type]}${line.oldNo ?? ''}|${line.newNo ?? ''}|${line.text}`)

const spans = (diff: FileDiff): number[][] =>
  diff.hunks.map((hunk) => [hunk.oldStart, hunk.oldLines, hunk.newStart, hunk.newLines])

function summary(files: ChangedFile[]): Record<string, string> {
  return Object.fromEntries(
    files.map((file) => [
      file.path,
      `${file.status} ${file.additions}/${file.deletions}` +
        (file.binary ? ' binary' : '') +
        (file.untracked ? ' untracked' : '') +
        (file.oldPath !== undefined ? ` <- ${file.oldPath}` : '')
    ])
  )
}

async function expectCode(promise: Promise<unknown>, code: GitErrorCode, message?: RegExp): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (failure: unknown) => failure
  )
  expect(error).toBeInstanceOf(GitError)
  expect((error as GitError).code).toBe(code)
  if (message !== undefined) expect((error as GitError).message).toMatch(message)
}

async function withEnv<T>(vars: Record<string, string>, run: () => Promise<T>): Promise<T> {
  const saved = Object.keys(vars).map((key) => [key, process.env[key]] as const)
  Object.assign(process.env, vars)
  try {
    return await run()
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

/** Compares, then reads the diff and both sides of every file, the way the app does as someone browses them. */
async function readAll(service: GitService, token: string, head: string): Promise<ChangeSet> {
  const set = await service.compare(token, 'main', head)
  for (const file of set.files) {
    await service.diff(set.compareId, file.path)
    await service.content(set.compareId, file.path, 'base')
    await service.content(set.compareId, file.path, 'head')
  }
  return set
}

/** Drives the whole API surface for `main` -> feature and `main` -> working tree. */
async function exercise(service: GitService, dir: string): Promise<void> {
  const info = await service.openRepo(dir, dir)
  for (const head of ['feature', WORKTREE_HEAD]) await readAll(service, info.token, head)
}

function snapshotGitDir(repo: string): Record<string, string> {
  const snapshot: Record<string, string> = {}
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      const stats = statSync(full)
      const digest = createHash('sha256').update(readFileSync(full)).digest('hex')
      snapshot[relative(repo, full)] = `${stats.size}:${stats.mtimeMs}:${digest}`
    }
  }
  walk(join(repo, '.git'))
  return snapshot
}

interface SpyCall {
  args: string[]
  env: Record<string, string>
}

// The spy script writes one record file per git invocation (named after its PID), so concurrent processes cannot interleave.
function readSpyLog(dir: string): SpyCall[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).map((name) => {
    const [argLine, ...envLines] = readFileSync(join(dir, name), 'utf8').split('\n')
    const env: Record<string, string> = {}
    for (const line of envLines) {
      const match = /^ENV ([^=]+)=(.*)$/.exec(line)
      if (match !== null) env[match[1]] = match[2]
    }
    return { args: argLine.split('\u001f').slice(1), env }
  })
}

describe.skipIf(process.platform === 'win32')('GitService', () => {
  let root = ''
  let fx: Fixture
  let service: GitService
  let info: RepoInfo
  let committed: ChangeSet
  let working: ChangeSet
  let home = ''
  const savedEnv = new Map<string, string | undefined>()

  // A program that a repository (or the user) configures proves that it ran by creating its marker file.
  const marker = (name: string): string => join(root, `ran-${name}`)
  const ran = (name: string): boolean => existsSync(marker(name))
  const hook = (name: string, body = ''): string => {
    const hooks = join(root, 'hooks')
    mkdirSync(hooks, { recursive: true })
    const script = join(hooks, `${name}.sh`)
    writeFileSync(script, `#!/bin/sh\ntouch '${marker(name)}'\n${body}`)
    chmodSync(script, 0o755)
    return `'${script}'`
  }
  /** Runs ordinary, unhardened git in `cwd`. Only its side effects matter, so failures are ignored. */
  const plain = (cwd: string, args: string[], extraEnv: Record<string, string> = {}): void => {
    try {
      git(cwd, ['--no-optional-locks', ...args], extraEnv)
    } catch {
      // A command that dies (for example on a required filter) may still have run its program first.
    }
  }
  const withGlobalConfig = async (extra: string, body: () => Promise<void>): Promise<void> => {
    const file = join(home, '.gitconfig')
    const original = readFileSync(file, 'utf8')
    appendFileSync(file, extra)
    try {
      await body()
    } finally {
      writeFileSync(file, original)
    }
  }

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'trace-git-')))
    home = join(root, 'home')
    write(home, '.gitconfig', USER_GITCONFIG)
    for (const [key, value] of [
      ['HOME', home],
      ['XDG_CONFIG_HOME', join(home, '.config')],
      ['USERPROFILE', home]
    ]) {
      savedEnv.set(key, process.env[key])
      process.env[key] = value
    }

    fx = buildFixture(root)
    service = new GitService()
    info = await service.openRepo(fx.repo)
    committed = await service.compare(info.token, 'main', 'feature')
    working = await service.compare(info.token, 'main', WORKTREE_HEAD)
  }, 60_000)

  afterAll(() => {
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    if (root !== '') rmSync(root, { recursive: true, force: true })
  })

  describe('openRepo', () => {
    it('describes the repository', () => {
      expect(info).toMatchObject({
        name: 'trace-fixture',
        headRef: 'feature',
        headSha: fx.featureTip,
        defaultBase: 'origin/main',
        dirty: true
      })
      expect(info.token).toMatch(/^[0-9a-f-]{36}$/)
      expect('sessionPrefix' in info).toBe(false)
      expect(info.refs).toEqual([
        { name: 'feature', kind: 'branch', sha: fx.featureTip },
        { name: 'main', kind: 'branch', sha: fx.mainTip },
        { name: 'origin/main', kind: 'remote', sha: fx.mainTip },
        { name: 'v2', kind: 'tag', sha: fx.featureTip },
        { name: 'v1', kind: 'tag', sha: fx.baseSha }
      ])
    })

    it('maps the session cwd to a path inside the repository, or null outside it', async () => {
      const prefix = async (cwd: string | null | undefined): Promise<RepoInfo['sessionPrefix']> =>
        (await new GitService().openRepo(fx.repo, cwd)).sessionPrefix
      expect(await prefix(fx.repo)).toBe('')
      expect(await prefix(join(fx.repo, 'src'))).toBe('src')
      expect(await prefix(join(fx.repo, 'src', 'deeper'))).toBe('src/deeper')
      expect(await prefix(fx.outside)).toBeNull()
      expect(await prefix(`${fx.repo}-other`)).toBeNull()
      expect(await prefix(null)).toBeUndefined()
      expect(await prefix('')).toBeUndefined()
    })

    it('finds the repository root from a subdirectory', async () => {
      const sub = await new GitService().openRepo(join(fx.repo, 'src'), join(fx.repo, 'src'))
      expect(sub).toMatchObject({ name: 'trace-fixture', sessionPrefix: 'src' })
    })

    it('reports dirty only when something changed, even if the user hides untracked files', async () => {
      const { repo } = buildSmall(root, 'clean')
      const clean = await new GitService().openRepo(repo)
      expect(clean).toMatchObject({ headRef: 'feature', defaultBase: 'main', dirty: false })
      write(repo, 'untracked.txt', 'x\n')
      expect((await new GitService().openRepo(repo)).dirty).toBe(true)
    })

    it('reports a detached HEAD and no default base without main, master or origin/HEAD', async () => {
      const repo = join(root, 'detached')
      initRepo(repo, 'trunk')
      write(repo, 'a.txt', 'one\n')
      const sha = commit(repo, 'only')
      git(repo, ['checkout', '-q', '--detach'])
      const detached = await new GitService().openRepo(repo)
      expect(detached).toMatchObject({ headRef: 'HEAD', headSha: sha, defaultBase: null })
      expect(detached.refs).toEqual([{ name: 'trunk', kind: 'branch', sha }])
    })

    it('rejects folders that are not usable repositories', async () => {
      const plain = join(root, 'plain')
      mkdirSync(plain)
      await withEnv({ GIT_CEILING_DIRECTORIES: root }, () =>
        expectCode(new GitService().openRepo(plain), 'not-a-repo')
      )
      await expectCode(new GitService().openRepo(join(root, 'missing')), 'not-a-repo')
      await expectCode(new GitService().openRepo(''), 'not-a-repo')

      const empty = join(root, 'empty')
      initRepo(empty)
      await expectCode(new GitService().openRepo(empty), 'failed', /no commits/i)
    })
  })

  describe('compare', () => {
    it('lists what the branch changed since the merge base', () => {
      expect(committed).toMatchObject({
        repoName: 'trace-fixture',
        base: 'main',
        head: 'feature',
        baseSha: fx.mainTip,
        mergeBaseSha: fx.baseSha,
        headSha: fx.featureTip,
        truncated: false
      })
      expect(summary(committed.files)).toEqual({
        '[x].txt': 'M 1/1',
        'assets/logo.bin': 'A null/null binary',
        'big.txt': 'A 200/0',
        'docs/handbook.md': 'R 0/0 <- docs/guide.md',
        'docs/remove-me.md': 'D 0/2',
        'scripts/run.sh': 'M 0/0',
        'src/app.ts': 'M 2/2',
        'src/new-file.ts': 'A 5/0',
        'src/renamed.ts': 'R 1/1 <- src/old-name.ts',
        'wide.txt': 'A 1/0',
        'with space/na\u00efve file.txt': 'A 2/0',
        'x.txt': 'M 1/1'
      })
      const paths = committed.files.map((file) => file.path)
      expect(paths).toEqual([...paths].sort())
      expect(committed.totals).toEqual({ files: 12, additions: 213, deletions: 7 })
      expect(new Date(committed.generatedAt).toISOString()).toBe(committed.generatedAt)
    })

    it('ignores commits added to the base branch after branching', async () => {
      const paths = committed.files.map((file) => file.path)
      expect(paths).not.toContain('README.md')
      expect(paths).not.toContain('main-only.txt')

      const reverse = await service.compare(info.token, 'feature', 'main')
      expect(reverse).toMatchObject({ mergeBaseSha: fx.baseSha, headSha: fx.mainTip })
      expect(summary(reverse.files)).toEqual({ 'README.md': 'M 1/0', 'main-only.txt': 'A 1/0' })
    })

    it('accepts tags, remote branches, HEAD and full shas as refs', async () => {
      for (const [base, head] of [
        ['v1', 'v2'],
        ['origin/main', 'HEAD'],
        [fx.mainTip, fx.featureTip]
      ]) {
        const set = await service.compare(info.token, base, head)
        expect(set).toMatchObject({ mergeBaseSha: fx.baseSha, headSha: fx.featureTip })
        expect(summary(set.files)).toEqual(summary(committed.files))
      }
    })

    it('includes staged, unstaged, deleted and untracked files for the working tree', () => {
      expect(working).toMatchObject({ head: WORKTREE_HEAD, headSha: null, mergeBaseSha: fx.baseSha, truncated: false })
      expect(summary(working.files)).toEqual({
        '[x].txt': 'M 1/1',
        'assets/logo.bin': 'A null/null binary',
        'big.txt': 'A 200/0',
        'docs/handbook.md': 'R 0/0 <- docs/guide.md',
        'docs/remove-me.md': 'D 0/2',
        'empty.txt': 'A 0/0 untracked',
        'notes/todo.txt': 'A 4/0 untracked',
        'r\u00e9sum\u00e9.txt': 'A 1/0 untracked',
        'scratch.dat': 'A null/null binary untracked',
        'scripts/run.sh': 'M 0/0',
        sneaky: 'A null/null untracked',
        'src/app.ts': 'M 2/2',
        'src/new-file.ts': 'A 6/0',
        'src/renamed.ts': 'R 1/1 <- src/old-name.ts',
        'staged.txt': 'A 1/0',
        'wide.txt': 'A 1/0',
        'with space/na\u00efve file.txt': 'A 2/0',
        'x.txt': 'D 0/1'
      })
    })

    it('caps the number of files and of untracked files', async () => {
      const capped = new GitService({ maxFiles: 5 })
      const { token } = await capped.openRepo(fx.repo)
      const set = await capped.compare(token, 'main', 'feature')
      expect(set.files).toHaveLength(5)
      expect(set.truncated).toBe(true)
      expect(set.totals.files).toBe(5)

      const { repo } = buildSmall(root, 'many-untracked')
      for (let i = 0; i < 520; i++) write(repo, `bulk/file-${i}.txt`, `${i}\n`)
      const many = await service.openRepo(repo)
      const manySet = await service.compare(many.token, 'main', WORKTREE_HEAD)
      expect(manySet.files.filter((file) => file.untracked)).toHaveLength(500)
      expect(manySet.truncated).toBe(true)
    })

    it('reports histories without a common ancestor', async () => {
      const { repo } = buildSmall(root, 'orphan')
      git(repo, ['checkout', '-q', '--orphan', 'lonely'])
      git(repo, ['rm', '-rfq', '.'])
      write(repo, 'other.txt', 'unrelated\n')
      commit(repo, 'unrelated root')
      const { token } = await service.openRepo(repo)
      await expectCode(service.compare(token, 'main', 'lonely'), 'no-merge-base')
    })

    it('forgets the oldest comparisons beyond a fixed number', async () => {
      const { repo } = buildSmall(root, 'eviction')
      const fresh = new GitService()
      const { token } = await fresh.openRepo(repo)
      const ids: string[] = []
      for (let i = 0; i < 21; i++) ids.push((await fresh.compare(token, 'main', 'feature')).compareId)
      await expectCode(fresh.diff(ids[0], 'a.txt'), 'unknown-token')
      expect((await fresh.diff(ids[20], 'a.txt')).hunks).toHaveLength(1)
    })
  })

  describe('diff', () => {
    it('returns hunks with old and new line numbers', async () => {
      const diff = await service.diff(committed.compareId, 'src/app.ts')
      expect(diff).toMatchObject({ path: 'src/app.ts', binary: false, truncated: false })
      expect(diff.byteLength).toBeGreaterThan(0)
      expect(spans(diff)).toEqual([
        [1, 6, 1, 6],
        [9, 12, 9, 12]
      ])
      expect(rows(diff.hunks[0].lines)).toEqual([
        ' 1|1|line 1',
        ' 2|2|line 2',
        '-3||line 3',
        '+|3|line 3 changed',
        ' 4|4|line 4',
        ' 5|5|',
        ' 6|6|line 6'
      ])
      expect(rows(diff.hunks[1].lines)).toEqual([
        ' 9|9|line 9',
        ' 10|10|line 10',
        ' 11|11|line 11',
        '-12||line 12',
        ' 13|12|line 13',
        ' 14|13|line 14',
        ' 15|14|line 15',
        ' 16|15|line 16',
        ' 17|16|line 17',
        ' 18|17|line 18',
        '+|18|inserted after 18',
        ' 19|19|line 19',
        ' 20|20|line 20'
      ])
    })

    it('shows renames, mode changes, binaries, additions and deletions', async () => {
      const renamed = await service.diff(committed.compareId, 'src/renamed.ts')
      expect(renamed.oldPath).toBe('src/old-name.ts')
      expect(spans(renamed)).toEqual([[3, 7, 3, 7]])
      expect(rows(renamed.hunks[0].lines)).toContain('+|6|old line 6 edited')

      const pure = await service.diff(committed.compareId, 'docs/handbook.md')
      expect(pure).toMatchObject({ oldPath: 'docs/guide.md', hunks: [], note: 'Renamed without content changes' })

      const mode = await service.diff(committed.compareId, 'scripts/run.sh')
      expect(mode).toMatchObject({ hunks: [], note: 'Mode change only' })

      expect(await service.diff(committed.compareId, 'assets/logo.bin')).toMatchObject({ binary: true, hunks: [] })

      const added = await service.diff(committed.compareId, 'src/new-file.ts')
      expect(spans(added)).toEqual([[0, 0, 1, 5]])
      expect(rows(added.hunks[0].lines).every((row) => row.startsWith('+'))).toBe(true)

      const deleted = await service.diff(committed.compareId, 'docs/remove-me.md')
      expect(spans(deleted)).toEqual([[1, 2, 0, 0]])

      const spaced = await service.diff(committed.compareId, 'with space/na\u00efve file.txt')
      expect(rows(spaced.hunks[0].lines)).toEqual(['+|1|hello', '+|2|world'])
    })

    it('treats paths literally, so glob characters cannot widen the diff', async () => {
      const diff = await service.diff(committed.compareId, '[x].txt')
      expect(diff.hunks).toHaveLength(1)
      expect(rows(diff.hunks[0].lines)).toEqual(['-1||bracket', '+|1|bracket changed'])
      expect(await service.diff(committed.compareId, 'src\\app.ts')).toEqual(
        await service.diff(committed.compareId, 'src/app.ts')
      )
    })

    it('diffs the working tree, including staged, deleted and untracked files', async () => {
      expect(spans(await service.diff(working.compareId, 'src/new-file.ts'))).toEqual([[0, 0, 1, 6]])
      expect(spans(await service.diff(working.compareId, 'staged.txt'))).toEqual([[0, 0, 1, 1]])
      const deleted = await service.diff(working.compareId, 'x.txt')
      expect(spans(deleted)).toEqual([[1, 1, 0, 0]])
      expect(rows(deleted.hunks[0].lines)).toEqual(['-1||x'])

      const todo = await service.diff(working.compareId, 'notes/todo.txt')
      expect(spans(todo)).toEqual([[0, 0, 1, 4]])
      expect(rows(todo.hunks[0].lines)[3]).toBe('+|4|todo item number 4')
      expect(await service.diff(working.compareId, 'empty.txt')).toMatchObject({ hunks: [], note: 'Empty file added' })
      expect(await service.diff(working.compareId, 'scratch.dat')).toMatchObject({ binary: true, hunks: [] })

      const link = await service.diff(working.compareId, 'sneaky')
      expect(link).toMatchObject({ hunks: [], note: 'Symbolic link' })
      expect(JSON.stringify(link)).not.toContain(SECRET)
    })

    it('agrees with content() on every line it reports', async () => {
      let checked = 0
      for (const set of [committed, working]) {
        for (const file of set.files.filter((entry) => !entry.binary)) {
          const diff = await service.diff(set.compareId, file.path)
          const base = (await service.content(set.compareId, file.path, 'base')).text.split('\n')
          const head = (await service.content(set.compareId, file.path, 'head')).text.split('\n')
          for (const line of diff.hunks.flatMap((hunk) => hunk.lines)) {
            if (line.type !== 'add') {
              expect(line.text, `${file.path} base line ${line.oldNo}`).toBe(base[(line.oldNo as number) - 1])
              checked++
            }
            if (line.type !== 'del') {
              expect(line.text, `${file.path} head line ${line.newNo}`).toBe(head[(line.newNo as number) - 1])
              checked++
            }
          }
        }
      }
      expect(checked).toBeGreaterThan(400)
    })

    it('truncates oversized diffs and oversized untracked files', async () => {
      const small = new GitService({ maxDiffBytes: 1000, maxFileBytes: 64 })
      const { token } = await small.openRepo(fx.repo)
      const set = await small.compare(token, 'main', 'feature')
      const big = await small.diff(set.compareId, 'big.txt')
      const shown = big.hunks.flatMap((hunk) => hunk.lines).length
      expect(big.truncated).toBe(true)
      expect(big.byteLength).toBeGreaterThan(1000)
      expect(shown).toBeGreaterThan(0)
      expect(shown).toBeLessThan(200)

      const wip = await small.compare(token, 'main', WORKTREE_HEAD)
      expect(wip.files.find((file) => file.path === 'notes/todo.txt')).toMatchObject({
        additions: null,
        deletions: null
      })
      expect(await small.diff(wip.compareId, 'notes/todo.txt')).toMatchObject({
        hunks: [],
        note: 'File too large to diff'
      })
    })
  })

  describe('content', () => {
    it('reads both sides of added, modified, deleted and renamed files', async () => {
      const side = async (path: string, which: 'base' | 'head'): Promise<string | null> => {
        const content = await service.content(committed.compareId, path, which)
        return content.exists ? content.text : null
      }
      expect(await side('src/new-file.ts', 'base')).toBeNull()
      expect(await side('src/new-file.ts', 'head')).toBe(numbered(5, 'new '))
      expect(await side('docs/remove-me.md', 'base')).toBe('# Remove me\nsome text\n')
      expect(await side('docs/remove-me.md', 'head')).toBeNull()
      expect(await side('x.txt', 'base')).toBe('x\n')
      expect(await side('x.txt', 'head')).toBe('x changed\n')
      expect(await side('src/renamed.ts', 'base')).toBe(numbered(12, 'old line '))
      expect(await side('src/renamed.ts', 'head')).toContain('old line 6 edited\n')
      expect(await side('with space/na\u00efve file.txt', 'head')).toBe('hello\nworld\n')

      expect(await service.content(committed.compareId, 'src/app.ts', 'head')).toEqual({
        path: 'src/app.ts',
        side: 'head',
        exists: true,
        binary: false,
        truncated: false,
        text: toText(APP_FEATURE_LINES)
      })
    })

    it('does not return binary content', async () => {
      expect(await service.content(committed.compareId, 'assets/logo.bin', 'head')).toMatchObject({
        exists: true,
        binary: true,
        text: ''
      })
    })

    it('truncates large files without splitting a character', async () => {
      const limited = new GitService({ maxFileBytes: 501 })
      const { token } = await limited.openRepo(fx.repo)
      const set = await limited.compare(token, 'main', 'feature')
      const big = await limited.content(set.compareId, 'big.txt', 'head')
      expect(big.truncated).toBe(true)
      expect(big.text).toHaveLength(501)
      expect(numbered(200, 'big line number ').startsWith(big.text)).toBe(true)

      const wide = await limited.content(set.compareId, 'wide.txt', 'head')
      expect(wide.truncated).toBe(true)
      expect(wide.text).toBe('\u00e9'.repeat(250))
    })

    it('reads the working tree for the head side', async () => {
      expect(await service.content(working.compareId, 'x.txt', 'head')).toMatchObject({ exists: false, text: '' })
      expect((await service.content(working.compareId, 'x.txt', 'base')).text).toBe('x\n')
      expect(await service.content(working.compareId, 'notes/todo.txt', 'base')).toMatchObject({ exists: false })
      expect((await service.content(working.compareId, 'notes/todo.txt', 'head')).text).toBe(
        numbered(4, 'todo item number ')
      )
      expect(await service.content(working.compareId, 'empty.txt', 'head')).toMatchObject({ exists: true, text: '' })
      expect((await service.content(working.compareId, 'src/new-file.ts', 'head')).text).toBe(
        `${numbered(5, 'new ')}new 6\n`
      )
    })

    it('never follows symbolic links out of the repository', async () => {
      const link = await service.content(working.compareId, 'sneaky', 'head')
      expect(link.text).toBe('')
      expect(JSON.stringify(link)).not.toContain(SECRET)

      const { repo } = buildSmall(root, 'swap')
      write(repo, 'dir/inner.txt', 'inner\nedited\n')
      const swapped = new GitService()
      const { token } = await swapped.openRepo(repo)
      const set = await swapped.compare(token, 'main', WORKTREE_HEAD)
      expect(set.files.map((file) => file.path)).toContain('dir/inner.txt')

      const elsewhere = join(root, 'elsewhere')
      write(elsewhere, 'inner.txt', `${SECRET}\n`)
      rmSync(join(repo, 'dir'), { recursive: true })
      symlinkSync(elsewhere, join(repo, 'dir'))
      const leaked = await swapped.content(set.compareId, 'dir/inner.txt', 'head')
      expect(leaked.text).toBe('')
      expect(JSON.stringify(leaked)).not.toContain(SECRET)
    })

    it('rejects an invalid side', async () => {
      await expectCode(service.content(committed.compareId, 'src/app.ts', 'middle' as 'head'), 'failed')
    })
  })

  describe('untrusted input', () => {
    it('rejects malformed refs, option injection and unknown refs', async () => {
      for (const ref of BAD_REFS) {
        await expectCode(service.compare(info.token, ref, 'feature'), 'bad-ref')
        await expectCode(service.compare(info.token, 'main', ref), 'bad-ref')
      }
      await expectCode(service.compare(info.token, 5 as unknown as string, 'feature'), 'bad-ref')
      expect(existsSync(join(fx.repo, 'pwned.txt'))).toBe(false)
    })

    it('rejects unknown tokens, and tokens of the wrong kind', async () => {
      await expectCode(service.compare('bogus', 'main', 'feature'), 'unknown-token')
      await expectCode(service.compare(committed.compareId, 'main', 'feature'), 'unknown-token')
      await expectCode(service.diff('bogus', 'src/app.ts'), 'unknown-token')
      await expectCode(service.diff(info.token, 'src/app.ts'), 'unknown-token')
      await expectCode(service.content('bogus', 'src/app.ts', 'head'), 'unknown-token')
      await expectCode(service.compare(undefined as unknown as string, 'main', 'feature'), 'unknown-token')
      await expectCode(service.diff(undefined as unknown as string, 'src/app.ts'), 'unknown-token')
    })

    it('only serves paths that belong to the comparison', async () => {
      for (const path of [...BAD_PATHS, 7 as unknown as string]) {
        await expectCode(service.diff(committed.compareId, path), 'unknown-file')
        await expectCode(service.content(committed.compareId, path, 'head'), 'unknown-file')
        await expectCode(service.content(committed.compareId, path, 'base'), 'unknown-file')
      }
    })

    it('reports a missing git binary and a hung git', async () => {
      await expectCode(new GitService({ gitBinary: join(root, 'no-such-git') }).openRepo(fx.repo), 'git-missing')

      const hang = join(root, 'hang.sh')
      writeFileSync(hang, '#!/bin/sh\nexec sleep 5\n')
      chmodSync(hang, 0o755)
      await expectCode(new GitService({ gitBinary: hang, timeoutMs: 200 }).openRepo(fx.repo), 'timeout')
    })
  })

  describe('read-only guarantees', () => {
    it('runs git without a shell, with fixed read-only arguments and a scrubbed environment', async () => {
      const log = join(root, 'spy-log')
      mkdirSync(log)
      const spy = join(root, 'git-spy.sh')
      writeFileSync(
        spy,
        [
          '#!/bin/sh',
          '{',
          "  printf 'ARGS'",
          "  printf '\\037%s' \"$@\"",
          "  printf '\\n'",
          "  env | grep -E '^(GIT_|LC_ALL=)' | sed 's/^/ENV /'",
          `} > '${log}'/$$`,
          'exec git "$@"',
          ''
        ].join('\n')
      )
      chmodSync(spy, 0o755)

      const hostile = {
        GIT_DIR: join(root, 'hostile-dir'),
        GIT_WORK_TREE: join(root, 'hostile-tree'),
        GIT_INDEX_FILE: join(root, 'hostile-index'),
        GIT_EXTERNAL_DIFF: 'touch hostile',
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'core.pager',
        GIT_CONFIG_VALUE_0: 'touch hostile',
        GIT_CONFIG_PARAMETERS: "'core.pager=touch hostile'",
        GIT_SSH_COMMAND: 'touch hostile',
        GIT_ASKPASS: 'touch hostile',
        GIT_TRACE: '1',
        GIT_OBJECT_DIRECTORY: join(root, 'hostile-objects'),
        GIT_ALTERNATE_OBJECT_DIRECTORIES: join(root, 'hostile-alternates'),
        GIT_PAGER: 'touch hostile',
        LC_ALL: 'de_DE.UTF-8',
        GIT_OPTIONAL_LOCKS: '1',
        GIT_TERMINAL_PROMPT: '1'
      }
      const spied = new GitService({ gitBinary: spy })
      let token = ''
      // A filter that only the user's own configuration defines must be switched off too.
      await withGlobalConfig('[filter "gevil"]\n\tclean = cat\n\trequired = true\n', () =>
        withEnv(hostile, async () => {
          await exercise(spied, fx.repo)
          token = (await spied.openRepo(fx.repo)).token
        })
      )

      const calls = readSpyLog(log)
      expect(calls.length).toBeGreaterThan(40)
      const guard = filterOverrides('gevil')
      const subcommandOf = ({ args }: SpyCall): string => args[SAFE_PREFIX.length + (args[SAFE_PREFIX.length] === '-c' ? guard.length : 0)]
      for (const call of calls) {
        const { args, env } = call
        expect(args.slice(0, SAFE_PREFIX.length)).toEqual(SAFE_PREFIX)
        const rest = args.slice(SAFE_PREFIX.length)
        // Before a repository's filters are known, only the folder lookup and the filter scan may run, and
        // neither can reach a filter. Every other call must carry the overrides that switch them all off.
        if (rest[0] === '-c') expect(rest.slice(0, guard.length)).toEqual(guard)
        else expect([['rev-parse', '--show-toplevel'], FILTER_SCAN_ARGS], `unguarded ${rest.join(' ')}`).toContainEqual(rest)

        const subcommand = subcommandOf(call)
        expect(READ_ONLY_SUBCOMMANDS.has(subcommand), `unexpected subcommand ${subcommand}`).toBe(true)
        if (subcommand === 'diff') {
          const flags = ['--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty', '--submodule=short']
          expect(args).toEqual(expect.arrayContaining(flags))
        }
        if (subcommand === 'status') expect(args).toContain('--ignore-submodules=dirty')

        for (const key of Object.keys(hostile)) {
          if (!['LC_ALL', 'GIT_OPTIONAL_LOCKS', 'GIT_TERMINAL_PROMPT', 'GIT_PAGER'].includes(key)) {
            expect(env, `${key} must not reach git`).not.toHaveProperty(key)
          }
        }
        expect(env).toMatchObject({
          GIT_TERMINAL_PROMPT: '0',
          GIT_OPTIONAL_LOCKS: '0',
          GIT_PAGER: 'cat',
          LC_ALL: 'C'
        })
      }

      const endsWith = (call: SpyCall, tail: string[]): boolean => tail.every((arg, i) => call.args.at(i - tail.length) === arg)
      const diffs = calls.filter((call) => subcommandOf(call) === 'diff')
      expect(diffs.some((call) => endsWith(call, ['--', 'with space/na\u00efve file.txt']))).toBe(true)
      expect(diffs.some((call) => endsWith(call, ['--', '[x].txt']))).toBe(true)
      expect(diffs.some((call) => endsWith(call, ['--', 'src/old-name.ts', 'src/renamed.ts']))).toBe(true)
      expect(calls.some((call) => call.args.includes(`${fx.featureTip}:with space/na\u00efve file.txt`))).toBe(true)
      expect(calls.some((call) => call.args.slice(SAFE_PREFIX.length).join(' ') === FILTER_SCAN_ARGS.join(' '))).toBe(true)

      const before = readSpyLog(log).length
      await expectCode(spied.compare(token, '--upload-pack=evil', 'feature'), 'bad-ref')
      await expectCode(spied.compare(token, 'main', '-x'), 'bad-ref')
      await expectCode(spied.compare(token, 'a b', 'feature'), 'bad-ref')
      expect(readSpyLog(log).length).toBe(before)
    })

    it('never runs programs that the repository configures', async () => {
      const evil = join(root, 'evil')

      initRepo(evil)
      const files = ['a.txt', 'b.ext', 'c.md']
      for (const file of files) write(evil, file, 'one\n')
      commit(evil, 'base')
      git(evil, ['checkout', '-q', '-b', 'feature'])
      for (const file of files) write(evil, file, 'two\n')
      commit(evil, 'feature')
      for (const file of files) write(evil, file, 'three\n')
      write(evil, 'd.txt', 'untracked\n')

      // Configured last, so building the fixture itself cannot trigger any of them.
      git(evil, ['config', 'core.fsmonitor', hook('fsmonitor')])
      git(evil, ['config', 'diff.external', hook('external')])
      git(evil, ['config', 'core.pager', hook('pager')])
      git(evil, ['config', 'diff.marker-textconv.textconv', hook('textconv', 'cat "$1"\n')])
      git(evil, ['config', 'diff.marker-driver.command', hook('driver')])
      write(evil, '.git/info/attributes', 'a.txt diff=marker-textconv\nb.ext diff=marker-driver\n')
      const names = ['fsmonitor', 'external', 'pager', 'textconv', 'driver']
      for (const name of names) rmSync(marker(name), { force: true })

      await exercise(new GitService(), evil)
      for (const name of names) expect(ran(name), `${name} program ran`).toBe(false)

      // Controls: plain git does run them, so the assertions above are not vacuous. core.pager only starts on
      // a terminal, so its control is the pseudo-terminal test below.
      plain(evil, ['status', '--porcelain'])
      plain(evil, ['diff', '--ext-diff', 'main', 'feature', '--', 'c.md'])
      plain(evil, ['diff', '--no-ext-diff', '--textconv', 'main', 'feature', '--', 'a.txt'])
      plain(evil, ['diff', '--ext-diff', 'main', 'feature', '--', 'b.ext'])
      for (const name of ['fsmonitor', 'external', 'textconv', 'driver']) {
        expect(ran(name), `plain git should run the ${name} program`).toBe(true)
      }
    })

    // Only the pseudo-terminal wrapper of macOS is used here: git starts a pager solely for a terminal, which
    // the service's pipes never are, so this checks that the arguments would hold even on one.
    it.skipIf(process.platform !== 'darwin' || !existsSync('/usr/bin/script'))(
      'keeps git from starting the configured pager, even on a terminal',
      () => {
        const { repo } = buildSmall(root, 'pager')
        rewrite(repo, 'a.txt', 'one\nchanged\nmore\n')
        git(repo, ['config', 'core.pager', hook('pager', 'cat\n')])
        git(repo, ['config', 'pager.status', 'true'])

        const onTerminal = (args: string[], env: Record<string, string> = {}): boolean => {
          rmSync(marker('pager'), { force: true })
          try {
            execFileSync('/usr/bin/script', ['-q', devNull, 'git', ...args], {
              cwd: repo,
              env: gitEnv({ TERM: 'xterm', ...env }),
              stdio: ['ignore', 'pipe', 'pipe']
            })
          } catch {
            // Only whether the pager started matters.
          }
          return ran('pager')
        }

        expect(onTerminal(['diff', 'main']), 'control: plain git pages').toBe(true)
        expect(onTerminal(['status']), 'control: pager.status pages').toBe(true)
        expect(onTerminal([...SAFE_PREFIX, 'diff', '--no-ext-diff', 'main'])).toBe(false)
        expect(onTerminal([...SAFE_PREFIX, 'status', '--porcelain'])).toBe(false)
        expect(onTerminal(['diff', 'main'], { GIT_PAGER: 'cat' })).toBe(false)
      }
    )

    it('leaves the repository untouched', async () => {
      const { repo } = buildSmall(root, 'readonly')
      write(repo, 'dir/inner.txt', 'inner\nedited\n')
      write(repo, 'new.txt', 'new\n')
      // Newer file times make the index stat-dirty, which is when git is most tempted to rewrite it.
      const later = new Date(Date.now() + 10_000)
      for (const file of ['a.txt', 'dir/inner.txt']) utimesSync(join(repo, file), later, later)

      const before = snapshotGitDir(repo)
      const statusBefore = git(repo, ['--no-optional-locks', 'status', '--porcelain=v1'])
      await exercise(new GitService(), repo)

      expect(snapshotGitDir(repo)).toEqual(before)
      expect(existsSync(join(repo, '.git', 'index.lock'))).toBe(false)
      expect(git(repo, ['--no-optional-locks', 'status', '--porcelain=v1'])).toBe(statusBefore)

      // Control: ordinary git refreshes the index here, so the equality above really means something.
      git(repo, ['status', '--porcelain'], { GIT_OPTIONAL_LOCKS: '1' })
      expect(snapshotGitDir(repo)).not.toEqual(before)
    })
  })

  // Git runs a configured clean/process filter whenever it hashes a working-tree file, and nothing but a config
  // override stops it. Every case below sets its filters up last, shows that the service never starts them,
  // and then shows with plain git (the control) that the same setup really does run them.
  describe('content filters', () => {
    it('never runs a clean filter, whether a file is changed, merely touched or untracked', async () => {
      const repo = join(root, 'filters-basic')
      initRepo(repo)
      write(repo, '.gitattributes', '* filter=evil\ntouched.txt filter=touchy\n')
      write(repo, 'same.txt', 'aaaa\n')
      write(repo, 'grow.txt', 'one\n')
      write(repo, 'touched.txt', 'stay\n')
      commit(repo, 'base')
      git(repo, ['branch', 'feature'])
      rewrite(repo, 'same.txt', 'bbbb\n')
      rewrite(repo, 'grow.txt', 'one\ntwo\n')
      rewrite(repo, 'touched.txt', 'stay\n')
      write(repo, 'untracked.txt', 'fresh\n')

      git(repo, ['config', 'filter.evil.clean', hook('evil', 'cat\n')])
      git(repo, ['config', 'filter.evil.smudge', 'cat'])
      git(repo, ['config', 'filter.touchy.clean', hook('touchy', 'cat\n')])
      for (const name of ['evil', 'touchy']) rmSync(marker(name), { force: true })

      const service = new GitService()
      const opened = await service.openRepo(repo)
      expect(opened.dirty).toBe(true)
      const set = await readAll(service, opened.token, WORKTREE_HEAD)
      expect(summary(set.files)).toEqual({
        'grow.txt': 'M 1/0',
        'same.txt': 'M 1/1',
        'untracked.txt': 'A 1/0 untracked'
      })
      expect(ran('evil') || ran('touchy'), 'a filter ran').toBe(false)

      const controls = [
        [['diff', 'main'], 'evil'],
        [['diff', '--name-status', 'main'], 'evil'],
        [['diff', '--numstat', 'main'], 'evil'],
        [['status', '--porcelain'], 'evil'],
        [['diff', 'main', '--', 'touched.txt'], 'touchy'],
        [['hash-object', '--path=untracked.txt', 'untracked.txt'], 'evil']
      ] as const
      for (const [args, name] of controls) {
        rmSync(marker(name), { force: true })
        plain(repo, [...args])
        expect(ran(name), `plain git ${args.join(' ')} should run the ${name} filter`).toBe(true)
      }
    })

    it('notices filters that appear after the repository was opened or the files were listed', async () => {
      const { repo } = buildSmall(root, 'filters-late')
      const service = new GitService()
      const opened = await service.openRepo(repo)

      write(repo, '.git/info/attributes', 'a.txt filter=late\n')
      git(repo, ['config', 'filter.late.clean', hook('late', 'cat\n')])
      rewrite(repo, 'a.txt', 'one\nchanged\nonce\n')
      const set = await service.compare(opened.token, 'main', WORKTREE_HEAD)
      expect(summary(set.files)).toEqual({ 'a.txt': 'M 2/0' })
      expect(ran('late'), 'a filter ran while listing').toBe(false)
      plain(repo, ['diff', 'main', '--', 'a.txt'])
      expect(ran('late'), 'plain git should run the filter').toBe(true)

      write(repo, '.git/info/attributes', 'a.txt filter=later\n')
      git(repo, ['config', 'filter.later.clean', hook('later', 'cat\n')])
      rewrite(repo, 'a.txt', 'one\nchanged\ntwice!\n')
      expect((await service.diff(set.compareId, 'a.txt')).hunks).toHaveLength(1)
      expect(ran('later'), 'a filter ran while diffing').toBe(false)
      plain(repo, ['diff', 'main', '--', 'a.txt'])
      expect(ran('later'), 'plain git should run the filter').toBe(true)

      // A filter that cannot be switched off safely stops the diff rather than risk running it.
      appendFileSync(join(repo, '.git', 'config'), `[filter "odd name"]\n\tclean = ${hook('odd', 'cat\n')}\n`)
      rewrite(repo, 'a.txt', 'one\nchanged\nthrice!!\n')
      await expectCode(service.diff(set.compareId, 'a.txt'), 'failed', /filter/i)
      expect(ran('odd')).toBe(false)
    })

    it('switches off process, required, dotted, mixed-case and user-level filters', async () => {
      const repo = join(root, 'filters-many')
      const cases = [
        { file: 'p.txt', driver: 'proc', mark: 'proc' },
        { file: 'r.txt', driver: 'req', mark: 'req' },
        { file: 'd.txt', driver: 'a.b', mark: 'dotted' },
        { file: 'm.txt', driver: 'Mixed.Case', mark: 'mixed' },
        { file: 'c.txt', driver: 'c++', mark: 'plus' },
        { file: 'g.txt', driver: 'gevil', mark: 'gevil' }
      ]
      initRepo(repo)
      for (const { file } of cases) write(repo, file, 'x\n')
      commit(repo, 'base')
      for (const { file } of cases) rewrite(repo, file, 'y\n')

      write(repo, '.git/info/attributes', cases.map(({ file, driver }) => `${file} filter=${driver}\n`).join(''))
      git(repo, ['config', 'filter.proc.process', hook('proc')])
      git(repo, ['config', 'filter.req.clean', hook('req', 'exit 1\n')])
      git(repo, ['config', 'filter.req.required', 'true'])
      git(repo, ['config', 'filter.a.b.clean', hook('dotted', 'cat\n')])
      git(repo, ['config', 'filter.Mixed.Case.clean', hook('mixed', 'cat\n')])
      git(repo, ['config', 'filter.c++.clean', hook('plus', 'cat\n')])
      const userFilter = `[filter "gevil"]\n\tclean = ${hook('gevil', 'cat\n')}\n\trequired = true\n`
      for (const { mark } of cases) rmSync(marker(mark), { force: true })

      await withGlobalConfig(userFilter, async () => {
        const service = new GitService()
        const opened = await service.openRepo(repo)
        const set = await readAll(service, opened.token, WORKTREE_HEAD)
        expect(summary(set.files)).toEqual(Object.fromEntries(cases.map(({ file }) => [file, 'M 1/1'])))
        for (const { mark } of cases) expect(ran(mark), `the ${mark} filter ran`).toBe(false)

        // One file at a time: a failing required filter makes plain git stop before it reaches the others.
        for (const { file, mark } of cases) {
          plain(repo, ['diff', 'main', '--', file], { GIT_CONFIG_GLOBAL: join(home, '.gitconfig') })
          expect(ran(mark), `plain git should run the ${mark} filter`).toBe(true)
        }
      })
    })

    const ODD_NAMES = [
      { slug: 'space', label: 'a space', name: 'with space', selectable: false },
      { slug: 'equals', label: 'an equals sign', name: 'k=v', selectable: true },
      { slug: 'empty', label: 'no characters', name: '', selectable: false },
      { slug: 'unicode', label: 'non-ASCII letters', name: '\u00fc\u00f1\u00ed', selectable: true },
      { slug: 'long', label: 'more than 64 characters', name: 'x'.repeat(65), selectable: true }
    ]
    it.each(ODD_NAMES)(
      'refuses uncommitted changes when a filter name has $label, and keeps committed ones',
      async ({ slug, name, selectable }) => {
        const { repo } = buildSmall(root, `filters-odd-${slug}`)
        const mark = `odd-${slug}`
        appendFileSync(join(repo, '.git', 'config'), `[filter "${name}"]\n\tclean = ${hook(mark, 'cat\n')}\n`)
        // Attribute values cannot hold whitespace, so only some of these names can be selected for a file.
        if (selectable) write(repo, '.git/info/attributes', `a.txt filter=${name}\n`)
        rmSync(marker(mark), { force: true })

        const service = new GitService()
        const opened = await service.openRepo(repo)
        expect(opened.dirty, 'an unchecked working tree counts as changed').toBe(true)
        rewrite(repo, 'a.txt', 'one\nchanged\nmore\n')

        const committed = await service.compare(opened.token, 'main', 'feature')
        expect(summary(committed.files)).toEqual({ 'a.txt': 'M 1/0' })
        expect((await service.diff(committed.compareId, 'a.txt')).hunks).toHaveLength(1)
        expect((await service.content(committed.compareId, 'a.txt', 'head')).text).toBe('one\nchanged\n')

        await expectCode(
          service.compare(opened.token, 'main', WORKTREE_HEAD),
          'failed',
          /Uncommitted changes are unavailable.*filter named .*cannot switch off safely/
        )
        expect(ran(mark), 'a filter ran').toBe(false)

        if (selectable) {
          plain(repo, ['diff', 'main', '--', 'a.txt'])
          expect(ran(mark), 'plain git should run the filter').toBe(true)
        }
      }
    )

    it('switches off as many as 32 filters and refuses to guess beyond that', async () => {
      const repo = join(root, 'filters-cap')
      const marks = join(root, 'cap-marks')
      const names = Array.from({ length: 32 }, (_, i) => `d${String(i + 1).padStart(2, '0')}`)
      // One script serves every driver; its argument names the marker to create.
      const script = join(root, 'hooks', 'cap.sh')
      mkdirSync(dirname(script), { recursive: true })
      writeFileSync(script, `#!/bin/sh\ntouch '${marks}'/"$1"\ncat\n`)
      chmodSync(script, 0o755)
      const resetMarks = (): void => {
        rmSync(marks, { recursive: true, force: true })
        mkdirSync(marks)
      }

      initRepo(repo)
      for (const name of names) write(repo, `${name}.txt`, 'x\n')
      commit(repo, 'base')
      for (const name of names) rewrite(repo, `${name}.txt`, 'y\n')
      write(repo, '.git/info/attributes', names.map((name) => `${name}.txt filter=${name}\n`).join(''))
      for (const name of names) git(repo, ['config', `filter.${name}.clean`, `'${script}' ${name}`])
      resetMarks()

      const service = new GitService()
      const opened = await service.openRepo(repo)
      const set = await readAll(service, opened.token, WORKTREE_HEAD)
      expect(set.files).toHaveLength(32)
      expect(readdirSync(marks), 'filters ran').toEqual([])
      plain(repo, ['diff', 'main'])
      expect(readdirSync(marks), 'plain git should run every filter').toHaveLength(32)

      // One driver more than Trace will switch off, defined after the repository was opened.
      git(repo, ['config', 'filter.d33.clean', `'${script}' d33`])
      resetMarks()
      await expectCode(service.compare(opened.token, 'main', WORKTREE_HEAD), 'failed', /33 Git filters.*at most 32/)
      expect(readdirSync(marks), 'filters ran').toEqual([])
      expect((await service.compare(opened.token, 'main', 'main')).files).toEqual([])
    })

    it('does not let a nested repository run its own configuration', async () => {
      const repo = join(root, 'filters-nested')
      const sub = join(repo, 'vendor', 'sub')
      initRepo(repo)
      write(repo, 'README.md', 'readme\n')
      initRepo(sub)
      write(sub, 'x.txt', 'xxxxxxxx\n')
      write(sub, 'y.txt', 'yyyyyyyy\n')
      const subOne = commit(sub, 'sub one')
      commit(repo, 'base')
      git(repo, ['checkout', '-q', '-b', 'feature'])
      write(sub, 'z.txt', 'zzzz\n')
      const subTwo = commit(sub, 'sub two')
      commit(repo, 'feature')

      // Same-size edits and a touch make git read the nested files, which is when it would run their filters.
      write(repo, 'README.md', 'readme\nedited\n')
      rewrite(sub, 'x.txt', 'XXXXXXXX\n')
      rewrite(sub, 'y.txt', 'yyyyyyyy\n')
      // Settings that make git look inside submodules as eagerly as possible.
      git(repo, ['config', 'diff.submodule', 'diff'])
      git(repo, ['config', 'diff.ignoreSubmodules', 'none'])
      write(repo, '.gitmodules', '[submodule "vendor/sub"]\n\tpath = vendor/sub\n\turl = ./nowhere\n\tignore = none\n')

      const nested = ['nested-fsmonitor', 'nested-external', 'nested-clean', 'nested-process']
      git(sub, ['config', 'core.fsmonitor', hook('nested-fsmonitor')])
      git(sub, ['config', 'diff.external', hook('nested-external')])
      git(sub, ['config', 'filter.nestedclean.clean', hook('nested-clean', 'cat\n')])
      git(sub, ['config', 'filter.nestedproc.process', hook('nested-process')])
      write(sub, '.git/info/attributes', 'x.txt filter=nestedclean\ny.txt filter=nestedproc\n')
      const resetMarks = (): void => nested.forEach((name) => rmSync(marker(name), { force: true }))
      resetMarks()

      const service = new GitService()
      const opened = await service.openRepo(repo)
      for (const head of ['feature', WORKTREE_HEAD]) {
        const set = await service.compare(opened.token, 'main', head)
        const pointer = set.files.find((file) => file.path === 'vendor/sub')
        expect(pointer, `${head}: the moved submodule commit is listed`).toMatchObject({ status: 'M', additions: 1, deletions: 1 })
        for (const file of set.files) {
          const diff = await service.diff(set.compareId, file.path)
          if (file === pointer) {
            expect(rows(diff.hunks.flatMap((hunk) => hunk.lines))).toEqual([
              `-1||Subproject commit ${subOne}`,
              `+|1|Subproject commit ${subTwo}`
            ])
            continue
          }
          await service.content(set.compareId, file.path, 'base')
          await service.content(set.compareId, file.path, 'head')
        }
      }
      for (const name of nested) expect(ran(name), `${name} program ran`).toBe(false)

      // Controls: plain git runs all of them, and root-level protections alone do not stop the nested filters.
      plain(repo, ['status', '--porcelain'])
      for (const name of ['nested-fsmonitor', 'nested-clean', 'nested-process']) {
        expect(ran(name), `plain git status should run ${name}`).toBe(true)
      }
      resetMarks()
      plain(repo, ['diff', '--submodule=diff', 'main', 'feature'])
      expect(ran('nested-external'), 'plain git diff --submodule=diff should run nested-external').toBe(true)
      resetMarks()
      plain(repo, [...SAFE_PREFIX, 'diff', '--no-ext-diff', '--no-textconv', '--submodule=short', 'main'])
      expect(ran('nested-clean'), 'only --ignore-submodules=dirty keeps nested-clean away').toBe(true)
    })
  })
})
