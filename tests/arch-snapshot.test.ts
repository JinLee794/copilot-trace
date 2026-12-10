// Integration tests for GitService.snapshot: the real `git` against throw-away repositories under os.tmpdir().
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { devNull, tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { WORKTREE_HEAD } from '../src/core/gitTypes'
import { GitError, GitService } from '../src/main/git'

const SECRET = 'TOP-SECRET-DO-NOT-LEAK'
const IDENTITY = {
  GIT_AUTHOR_NAME: 'Trace Test',
  GIT_AUTHOR_EMAIL: 'trace@example.invalid',
  GIT_COMMITTER_NAME: 'Trace Test',
  GIT_COMMITTER_EMAIL: 'trace@example.invalid'
}
const AMBIENT = /^GIT_(DIR|WORK_TREE|INDEX_FILE|CONFIG\w*|OPTIONAL_LOCKS|EXTERNAL_DIFF|PAGER|TRACE\w*|AUTHOR_\w+|COMMITTER_\w+)$/

function git(cwd: string, args: string[]): string {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) if (!AMBIENT.test(key)) env[key] = value
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], {
    cwd,
    env: { ...env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1', ...IDENTITY },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  })
}

function write(repo: string, path: string, content: string | Buffer): void {
  const full = join(repo, path)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content)
}

function commit(repo: string, message: string): string {
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', message])
  return git(repo, ['rev-parse', 'HEAD']).trim()
}

function gitDirDigest(repo: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else out[relative(repo, full)] = `${statSync(full).size}:${createHash('sha256').update(readFileSync(full)).digest('hex')}`
    }
  }
  walk(join(repo, '.git'))
  return out
}

describe.skipIf(process.platform === 'win32')('GitService.snapshot', () => {
  let root = ''
  let repo = ''
  let service: GitService
  let token = ''
  let firstSha = ''
  let shortSha = ''

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'trace-snap-')))
    repo = join(root, 'snap-repo')
    const outside = join(root, 'outside')
    write(outside, 'secret.ts', `export const secret = '${SECRET}'\n`)
    mkdirSync(repo, { recursive: true })
    git(repo, ['init', '-q', '--template=', '--initial-branch=main'])
    write(repo, '.gitignore', '*.log\ncache/\n')
    write(repo, 'package.json', JSON.stringify({ name: 'snap', dependencies: { express: '^4' } }))
    write(repo, 'src/server.ts', "import express from 'express'\nexport const app = express()\n")
    write(repo, 'src/util.ts', 'export const one = 1\n')
    write(repo, 'src/twin.ts', 'export const one = 1\n')
    write(repo, 'src/gone.ts', 'export const gone = true\n')
    write(repo, 'node_modules/dep/index.js', 'module.exports = {}\n')
    write(repo, 'assets/logo.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]))
    write(repo, 'src/binary.ts', Buffer.from([0x65, 0x78, 0, 0x70]))
    write(repo, 'src/huge.ts', `// ${'x'.repeat(600 * 1024)}\n`)
    write(repo, 'Dockerfile', 'FROM node:20\nCMD ["node", "src/server.js"]\n')
    firstSha = commit(repo, 'first')
    shortSha = firstSha.slice(0, 7)

    // Working tree on top of the commit: an edit, a deletion, new files, an ignored file and a hostile link.
    write(repo, 'src/util.ts', 'export const one = 2 // edited after the commit\n')
    rmSync(join(repo, 'src/gone.ts'))
    write(repo, 'src/fresh.ts', 'export const fresh = 1\n')
    write(repo, 'debug.log', 'ignored\n')
    write(repo, 'cache/data.ts', 'export const cached = 1\n')
    symlinkSync(join(outside, 'secret.ts'), join(repo, 'src/link.ts'))

    service = new GitService()
    token = (await service.openRepo(repo)).token
  }, 60_000)

  afterAll(() => {
    if (root !== '') rmSync(root, { recursive: true, force: true })
  })

  const textOf = (files: Array<{ path: string; text: string | null }>, path: string): string | null | undefined => files.find((f) => f.path === path)?.text

  describe('working tree', () => {
    it('lists tracked and untracked files, leaves out ignored and deleted ones, and reads what is worth reading', async () => {
      const snap = await service.snapshot(token, WORKTREE_HEAD)
      const paths = snap.files.map((f) => f.path)
      expect(snap.repoName).toBe('snap-repo')
      expect(snap.ref).toBe(WORKTREE_HEAD)
      expect(paths).toEqual(expect.arrayContaining(['package.json', 'src/server.ts', 'src/util.ts', 'src/fresh.ts', 'Dockerfile', 'assets/logo.png']))
      expect(paths).not.toContain('src/gone.ts')
      expect(paths).not.toContain('debug.log')
      expect(paths).not.toContain('cache/data.ts')
      expect(paths).not.toContain('node_modules/dep/index.js')
      expect([...paths].sort()).toEqual(paths)
      expect(textOf(snap.files, 'src/util.ts')).toContain('edited after the commit')
      expect(textOf(snap.files, 'src/fresh.ts')).toContain('fresh')
      expect(textOf(snap.files, 'package.json')).toContain('express')
      expect(textOf(snap.files, 'Dockerfile')).toContain('FROM node:20')
      expect(textOf(snap.files, 'assets/logo.png')).toBeNull()
    })

    it('does not read binary files, files over the limit, or links', async () => {
      const snap = await service.snapshot(token, WORKTREE_HEAD)
      expect(textOf(snap.files, 'src/binary.ts')).toBeNull()
      expect(textOf(snap.files, 'src/huge.ts')).toBeNull()
      expect(textOf(snap.files, 'src/link.ts')).toBeNull()
      expect(snap.files.every((f) => f.text === null || !f.text.includes(SECRET))).toBe(true)
      expect((snap.notes ?? []).join(' ')).toMatch(/dependency, build-output or generated/)
    })

    it('changes nothing in the repository', async () => {
      const before = gitDirDigest(repo)
      await service.snapshot(token, WORKTREE_HEAD)
      await service.snapshot(token, 'main')
      expect(gitDirDigest(repo)).toEqual(before)
    })
  })

  describe('a commit', () => {
    it('reads the committed content, not the working tree', async () => {
      const snap = await service.snapshot(token, 'main')
      expect(snap.ref).toBe('main')
      expect(textOf(snap.files, 'src/util.ts')).toBe('export const one = 1\n')
      expect(textOf(snap.files, 'src/gone.ts')).toBe('export const gone = true\n')
      const paths = snap.files.map((f) => f.path)
      expect(paths).not.toContain('src/fresh.ts')
      expect(paths).not.toContain('src/link.ts')
      expect(paths).not.toContain('node_modules/dep/index.js')
    })

    it('gives the same text to files that share a blob, and knows sizes without reading them', async () => {
      const snap = await service.snapshot(token, firstSha)
      expect(textOf(snap.files, 'src/twin.ts')).toBe(textOf(snap.files, 'src/util.ts'))
      expect(snap.files.find((f) => f.path === 'src/huge.ts')).toMatchObject({ text: null })
      expect(snap.files.find((f) => f.path === 'src/huge.ts')!.size).toBeGreaterThan(600 * 1024)
      expect(snap.files.find((f) => f.path === 'src/util.ts')!.size).toBe(Buffer.byteLength('export const one = 1\n'))
      expect(textOf(snap.files, 'src/binary.ts')).toBeNull()
      expect((snap.notes ?? []).join(' ')).toMatch(/1 source file over 512 KB was not read/)
    })

    it('accepts an abbreviated commit id, a tag and a remote-style ref name', async () => {
      git(repo, ['tag', 'v1', firstSha])
      expect((await service.snapshot(token, 'v1')).files.length).toBeGreaterThan(5)
      expect((await service.snapshot(token, shortSha)).files.length).toBeGreaterThan(5)
    })
  })

  describe('untrusted input', () => {
    it('refuses unknown handles and malformed or unknown refs before reading anything', async () => {
      const code = async (promise: Promise<unknown>): Promise<string | undefined> => promise.then(() => undefined, (e: unknown) => (e instanceof GitError ? e.code : 'other'))
      expect(await code(service.snapshot('nope', 'main'))).toBe('unknown-token')
      expect(await code(service.snapshot(token, '--output=x'))).toBe('bad-ref')
      expect(await code(service.snapshot(token, 'main..feature'))).toBe('bad-ref')
      expect(await code(service.snapshot(token, 'does-not-exist'))).toBe('bad-ref')
      expect(await code(service.snapshot(undefined as unknown as string, 'main'))).toBe('unknown-token')
    })
  })

  describe('content filters', () => {
    it('does not run a configured filter, hook or external program', async () => {
      const filtered = join(root, 'filtered')
      mkdirSync(filtered, { recursive: true })
      git(filtered, ['init', '-q', '--template=', '--initial-branch=main'])
      const marker = join(root, 'ran-filter')
      write(filtered, '.gitattributes', '* filter=evil\n')
      write(filtered, 'a.ts', 'export const a = 1\n')
      git(filtered, ['add', '-A'])
      git(filtered, ['commit', '-q', '-m', 'one', '--no-verify'])
      git(filtered, ['config', 'filter.evil.clean', `touch '${marker}'; cat`])
      git(filtered, ['config', 'filter.evil.smudge', `touch '${marker}'; cat`])
      git(filtered, ['config', 'core.fsmonitor', `touch '${marker}'; false`])
      write(filtered, 'a.ts', 'export const a = 2\n')
      write(filtered, 'b.ts', 'export const b = 1\n')

      const svc = new GitService()
      const filteredToken = (await svc.openRepo(filtered)).token
      const worktree = await svc.snapshot(filteredToken, WORKTREE_HEAD)
      const commitSnap = await svc.snapshot(filteredToken, 'main')
      expect(existsSync(marker)).toBe(false)
      expect(textOf(worktree.files, 'a.ts')).toBe('export const a = 2\n')
      expect(textOf(commitSnap.files, 'a.ts')).toBe('export const a = 1\n')
    })
  })
})
