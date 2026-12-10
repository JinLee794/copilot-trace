// Main-process logic that does not need Electron: discovery, file import, evidence reads and the session service.
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { parseFlatYaml } from '@core/yaml'
import { discoverSessions, eventsPathFor, readWorkspaceInfo, summaryTitle } from '../src/main/discovery'
import { readEvidence } from '../src/main/evidenceReader'
import { importFileSync } from '../src/main/importFile'
import { friendlyError, ServiceError, SessionService, type ParseFn } from '../src/main/sessions'
import { LogBuilder } from './helpers'

let root: string

function sampleLog(): LogBuilder {
  return new LogBuilder()
    .start('/workspace/acme-portal')
    .user('Please read the config')
    .turnStart()
    .tool('c1', 'view', { path: '/workspace/acme-portal/src/config.ts' }, { text: 'export const timeout = 30' })
    .assistant('Reading done', { reasoningText: 'SECRET-CHAIN-OF-THOUGHT', reasoningOpaque: 'OPAQUE-BLOB' })
    .turnEnd()
}

function writeSession(id: string, log: LogBuilder, yaml?: string, mtime?: Date): string {
  const dir = join(root, id)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'events.jsonl')
  writeFileSync(file, log.toString() + '\n')
  if (yaml !== undefined) writeFileSync(join(dir, 'workspace.yaml'), yaml)
  if (mtime) utimesSync(file, mtime, mtime)
  return file
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'trace-main-'))
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

describe('parseFlatYaml', () => {
  it('reads flat scalars, strips quotes and comments, and skips nesting, lists and block scalars', () => {
    const parsed = parseFlatYaml(
      [
        'id: abc-123',
        'name: "Fix the \\"login\\" page"',
        "cwd: '/workspace/it''s'",
        'branch: main # trailing comment',
        'summary: |',
        '  hidden block',
        'nested:',
        '  child: value',
        '- list item',
        '# comment: nope',
        'empty:',
        '__proto__: polluted'
      ].join('\n')
    )
    expect(parsed.id).toBe('abc-123')
    expect(parsed.name).toBe('Fix the "login" page')
    expect(parsed.cwd).toBe("/workspace/it's")
    expect(parsed.branch).toBe('main')
    expect(parsed.summary).toBeUndefined()
    expect(parsed.child).toBeUndefined()
    expect(parsed.empty).toBe('')
    expect(Object.getPrototypeOf(parsed)).toBeNull()
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })

  it('keeps the first occurrence and caps value length', () => {
    const parsed = parseFlatYaml(`a: one\na: two\nb: ${'x'.repeat(1000)}`, 50)
    expect(parsed.a).toBe('one')
    expect(parsed.b).toHaveLength(50)
  })
})

describe('discovery', () => {
  it('lists newest first, titles from workspace.yaml, and never exposes the working directory', async () => {
    writeSession('11111111-aaaa', sampleLog(), 'name: Older session\ncwd: /workspace/acme-portal\n', new Date('2026-01-01T00:00:00Z'))
    writeSession('22222222-bbbb', sampleLog(), 'cwd: /workspace/other-project\ncreated_at: 2026-02-01T10:00:00Z\n', new Date('2026-02-01T00:00:00Z'))
    writeSession('33333333-cccc', sampleLog(), undefined, new Date('2026-03-01T00:00:00Z'))
    mkdirSync(join(root, '44444444-empty'))
    mkdirSync(join(root, 'not a session!'))

    const list = await discoverSessions(root)
    expect(list.total).toBe(3)
    expect(list.sessions.map((s) => s.id)).toEqual(['33333333-cccc', '22222222-bbbb', '11111111-aaaa'])
    expect(list.sessions[0].title).toBe('Session 33333333')
    expect(list.sessions[1].title).toBe('other-project · 22222222')
    expect(list.sessions[1].workspaceName).toBe('other-project')
    expect(list.sessions[1].createdAt).toBe(Date.parse('2026-02-01T10:00:00Z'))
    expect(list.sessions[2].title).toBe('Older session')
    expect(JSON.stringify(list)).not.toContain('/workspace/')
  })

  it('caps how many sessions are described but still counts all of them', async () => {
    const list = await discoverSessions(root, 2)
    expect(list.sessions).toHaveLength(2)
    expect(list.total).toBe(3)
  })

  it('treats a missing root as empty', async () => {
    const list = await discoverSessions(join(root, 'does-not-exist'))
    expect(list).toMatchObject({ total: 0, sessions: [] })
  })

  it('only resolves well-formed session ids', () => {
    expect(eventsPathFor(root, 'abc-123')).toBe(join(root, 'abc-123', 'events.jsonl'))
    for (const bad of ['', '..', '../x', 'a/b', 'a\\b', '.hidden', 'x'.repeat(200), 'a b']) expect(eventsPathFor(root, bad)).toBeNull()
  })

  it('titles fall back to the folder name, then the id', () => {
    expect(summaryTitle('abcdef1234', { name: '  Spaced \n name ' })).toBe('Spaced name')
    expect(summaryTitle('abcdef1234', { cwd: '/x/y/proj' })).toBe('proj · abcdef12')
    expect(summaryTitle('abcdef1234', {})).toBe('Session abcdef12')
  })

  it('reads workspace.yaml from at most a small prefix of the file', async () => {
    const dir = join(root, 'big-yaml')
    mkdirSync(dir)
    writeFileSync(join(dir, 'workspace.yaml'), `cwd: /workspace/x\n${'junk: y\n'.repeat(10_000)}`)
    expect((await readWorkspaceInfo(dir)).cwd).toBe('/workspace/x')
  })
})

describe('importFileSync', () => {
  it('imports a file and records what was actually read', () => {
    const file = writeSession('55555555-dddd', sampleLog())
    const progress: number[] = []
    const result = importFileSync({ path: file, label: 'x/events.jsonl' }, (p) => progress.push(p.bytes))
    expect(result.session.steps.length).toBeGreaterThan(2)
    expect(result.session.source).toMatchObject({ kind: 'file', label: 'x/events.jsonl', size: result.size })
    expect(result.session.source.mtimeMs).toBe(result.mtimeMs)
    expect(result.session.report.malformedLines).toBe(0)
    expect(result.session.meta.workspaceName).toBe('acme-portal')
  })

  it('does not keep the reasoning fields or the working directory in the result', () => {
    const file = writeSession('55555555-eeee', sampleLog())
    const json = JSON.stringify(importFileSync({ path: file, label: 'l', cwd: '/workspace/acme-portal' }).session)
    expect(json).not.toContain('SECRET-CHAIN-OF-THOUGHT')
    expect(json).not.toContain('OPAQUE-BLOB')
    expect(json).not.toContain('/workspace/acme-portal')
  })

  it('reports progress while reading a file larger than one chunk', () => {
    const log = new LogBuilder().start()
    for (let i = 0; i < 12_000; i++) log.tool(`c${i}`, 'bash', { command: `echo ${i} ${'x'.repeat(200)}` }, { text: 'ok'.repeat(150) })
    const file = writeSession('66666666-ffff', log)
    const seen: number[] = []
    const result = importFileSync({ path: file, label: 'big' }, (p) => seen.push(p.bytes))
    expect(result.size).toBeGreaterThan(9 * (1 << 20))
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.at(-1)).toBeLessThanOrEqual(result.size)
    expect(result.session.steps.filter((s) => s.kind === 'command')).toHaveLength(12_000)
    expect(result.session.report.malformedLines).toBe(0)
  })

  it('rejects with a code for missing files', () => {
    expect(() => importFileSync({ path: join(root, 'nope.jsonl'), label: 'n' })).toThrow(/ENOENT/)
  })
})

describe('readEvidence', () => {
  it('returns the sanitised record for a step, without reasoning fields', async () => {
    const file = writeSession('77777777-1111', sampleLog())
    const { session, size, mtimeMs } = importFileSync({ path: file, label: 'l' })
    const reply = session.steps.find((s) => s.kind === 'reply')
    expect(reply).toBeDefined()
    const [evidence] = await readEvidence({ path: file, size, mtimeMs }, [reply?.refs.start])
    expect(evidence.type).toBe('assistant.message')
    expect(evidence.json).toContain('Reading done')
    expect(evidence.json).not.toContain('SECRET-CHAIN-OF-THOUGHT')
    expect(evidence.json).not.toContain('OPAQUE-BLOB')
    expect(evidence.redactions.reasoning).toBeGreaterThan(0)
    expect(evidence.sourceChanged).toBeUndefined()
  })

  it('flags a file that shrank or was rewritten, but not one that only grew', async () => {
    const file = writeSession('77777777-2222', sampleLog())
    const { session, size, mtimeMs } = importFileSync({ path: file, label: 'l' })
    const ref = session.steps[0].refs.start
    const source = { path: file, size, mtimeMs }

    appendFileSync(file, '{"type":"later","data":{},"id":"z","timestamp":"2026-03-03T11:00:00Z","parentId":null}\n')
    expect((await readEvidence(source, [ref]))[0].sourceChanged).toBeUndefined()

    truncateSync(file, Math.floor(size / 2))
    const last = [...session.steps].reverse().find((s) => s.refs.start)
    const shrunk = await readEvidence(source, [ref, last?.refs.start])
    expect(shrunk[0].sourceChanged).toBe(true)
    expect(shrunk[1].error).toMatch(/beyond the end/)
  })

  it('rejects malformed references and caps how many are read', async () => {
    const file = writeSession('77777777-3333', sampleLog())
    const { size, mtimeMs } = importFileSync({ path: file, label: 'l' })
    const bad = await readEvidence({ path: file, size, mtimeMs }, [null, { line: 1, offset: -5, length: 10 }, { line: 1, offset: 0, length: 0 }, 'x'])
    expect(bad.every((e) => e.error === 'Invalid record reference.')).toBe(true)
    await expect(readEvidence({ path: file, size, mtimeMs }, 'nope')).rejects.toThrow()
    const many = await readEvidence({ path: file, size, mtimeMs }, Array.from({ length: 40 }, () => ({ line: 1, offset: 0, length: 20 })))
    expect(many).toHaveLength(16)
  })

  it('reads only the first and last bytes of an oversize record', async () => {
    const huge = JSON.stringify({ type: 'tool.execution_complete', data: { toolCallId: 'big1', success: true, result: { content: 'z'.repeat(1_500_000) } }, id: 'e1', timestamp: '2026-03-03T10:00:05.000Z', parentId: null })
    const file = join(root, 'oversize.jsonl')
    writeFileSync(file, `${huge}\n`)
    const evidence = (await readEvidence({ path: file, size: huge.length + 1, mtimeMs: statSync(file).mtimeMs }, [{ line: 1, offset: 0, length: huge.length }]))[0]
    expect(evidence.type).toBe('tool.execution_complete')
    expect(evidence.json).toContain('big1')
    expect(evidence.json).not.toContain('zzzzzzzz')
    expect(evidence.note).toMatch(/not loaded/)
  })
})

describe('SessionService', () => {
  const parse: ParseFn = async (request, onProgress) => importFileSync(request, onProgress)

  it('loads by id, keeps the file path private, and serves evidence by handle', async () => {
    writeSession('88888888-1111', sampleLog(), 'cwd: /workspace/acme-portal\ngit_root: /workspace/acme-portal\n')
    const service = new SessionService(parse, () => root)
    const loaded = await service.loadById('88888888-1111')
    expect(loaded.repoHint).toBe(true)
    expect(loaded.handle).toMatch(/^[0-9a-f-]{36}$/)
    expect(JSON.stringify(loaded)).not.toContain(root)
    expect(loaded.session.source.label).toBe('88888888-1111/events.jsonl')
    const [evidence] = await service.evidence(loaded.handle, [loaded.session.steps[0].refs.start])
    expect(evidence.json).toContain('session.start')
    expect(service.repoCandidate(loaded.handle)).toEqual({ dir: '/workspace/acme-portal', cwd: '/workspace/acme-portal' })
  })

  it('refuses unknown handles and invalid ids', async () => {
    const service = new SessionService(parse, () => root)
    await expect(service.evidence('nope', [])).rejects.toMatchObject({ code: 'unknown-handle' })
    await expect(service.loadById('../../etc/passwd')).rejects.toMatchObject({ code: 'bad-id' })
    await expect(service.loadById(42)).rejects.toMatchObject({ code: 'bad-id' })
    expect(service.repoCandidate('nope')).toBeNull()
  })

  it('forgets a released handle and the oldest handles beyond the limit', async () => {
    writeSession('88888888-2222', sampleLog())
    const service = new SessionService(parse, () => root)
    const first = await service.loadById('88888888-2222')
    service.release(first.handle)
    await expect(service.evidence(first.handle, [])).rejects.toBeInstanceOf(ServiceError)
    const handles: string[] = []
    for (let i = 0; i < 10; i++) handles.push((await service.loadById('88888888-2222')).handle)
    await expect(service.evidence(handles[0], [])).rejects.toMatchObject({ code: 'unknown-handle' })
    await expect(service.evidence(handles[9], [])).resolves.toEqual([])
  })

  it('maps low-level failures to messages without absolute paths', async () => {
    const service = new SessionService(parse, () => root)
    await expect(service.loadPath(join(root, 'missing.jsonl'))).rejects.toMatchObject({ code: 'not-found', message: 'That file no longer exists.' })
    await expect(service.loadPath(root)).rejects.toMatchObject({ code: 'not-a-file' })
    expect(friendlyError(Object.assign(new Error('x'), { code: 'EACCES' })).code).toBe('denied')
    expect(friendlyError(new Error('failed reading /Users/grace-hopper/secret.txt')).message).not.toContain('grace-hopper')
  })

  it('cancels an import that is superseded by a newer one', async () => {
    writeSession('88888888-3333', sampleLog())
    let aborted = false
    const slow: ParseFn = (_request, _progress, signal) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          aborted = true
          reject(Object.assign(new Error('stopped'), { code: 'aborted' }))
        })
      })
    const service = new SessionService(slow, () => root)
    const first = service.loadById('88888888-3333')
    first.catch(() => undefined)
    const second = service.loadById('88888888-3333')
    second.catch(() => undefined)
    await expect(first).rejects.toMatchObject({ code: 'aborted' })
    expect(aborted).toBe(true)
  })
})
