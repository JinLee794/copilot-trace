// The limits TRACE canvases share across every Copilot conversation of one OS user: the socket framing, the shared
// pool (one parse at a time, a byte-bounded cache, one analysis, two live scenes) and how conversations choose the one
// process that runs it, take over from it, and fall back to their own limits.
import { appendFileSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionDigest } from '../src/main/importFile'
import { Coordinator, defaultCoordinationDir } from '../src/canvas/server/coordinator'
import { QueueFullError } from '../src/canvas/server/jobs'
import { PoolCore } from '../src/canvas/server/pool'
import { encodeFrame, FrameError, FrameReader } from '../src/canvas/server/wire'
import type { ParseJsonFn } from '../src/canvas/server/workers'

const dirs: string[] = []
const coordinators: Coordinator[] = []

afterEach(() => {
  for (const c of coordinators.splice(0)) c.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  // Short, so the socket path stays within the platform limit.
  const dir = mkdtempSync(join(tmpdir(), 'tc-'))
  dirs.push(dir)
  return dir
}

function log(dir: string, name: string, bytes = 100): string {
  const path = join(dir, name)
  writeFileSync(path, 'x'.repeat(bytes))
  return path
}

/** A parser standing in for the worker: answers `bytes` of JSON, and can be held until released. */
function fakeParser(bytes = 1000): { parse: ParseJsonFn; calls: string[]; hold: () => () => void } {
  const calls: string[] = []
  let gate: Promise<void> | null = null
  return {
    calls,
    hold() {
      let open!: () => void
      gate = new Promise((done) => (open = done))
      return () => {
        gate = null
        open()
      }
    },
    parse: async (input) => {
      calls.push(input.path)
      if (gate) await gate
      const info = statSync(input.path)
      return { json: new Uint8Array(bytes), digest: { title: input.label } as unknown as SessionDigest, size: info.size, mtimeMs: info.mtimeMs }
    }
  }
}

async function until(condition: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const end = Date.now() + timeoutMs
  while (!(await condition())) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 10))
  }
}

describe('socket framing', () => {
  it('reassembles frames split at any byte, with and without a body', () => {
    const bytes = Buffer.concat([...encodeFrame({ t: 'a', n: 1 }), ...encodeFrame({ t: 'b' }, new Uint8Array([1, 2, 3]))])
    const reader = new FrameReader()
    const frames = []
    for (const byte of bytes) frames.push(...reader.push(Buffer.from([byte])))
    expect(frames.map((f) => f.header)).toEqual([{ t: 'a', n: 1 }, { t: 'b' }])
    expect(frames[0].body).toBeNull()
    expect([...(frames[1].body ?? [])]).toEqual([1, 2, 3])
  })

  it('refuses a header too large to be ours', () => {
    const lengths = Buffer.alloc(8)
    lengths.writeUInt32BE(10 * 1024 * 1024, 0)
    expect(() => new FrameReader().push(lengths)).toThrow(FrameError)
  })
})

describe('shared pool', () => {
  it('parses a log once for everyone who asks while it is parsed, then answers from the cache until it changes', async () => {
    const dir = tempDir()
    const path = log(dir, 'a.jsonl')
    const fake = fakeParser()
    const pool = new PoolCore({ parse: fake.parse })
    const open = fake.hold()
    const first = pool.load({ path, label: 'a' })
    const second = pool.load({ path, label: 'a' })
    await until(() => fake.calls.length === 1)
    open()
    expect((await first).cached).toBe(false)
    expect((await second).cached).toBe(false)
    expect((await pool.load({ path, label: 'a' })).cached).toBe(true)
    appendFileSync(path, 'more')
    expect((await pool.load({ path, label: 'a' })).cached).toBe(false)
    expect(pool.stats().parses.started).toBe(2)
  })

  it('keeps parsed logs within the byte budget, evicting the least recently used', async () => {
    const dir = tempDir()
    const pool = new PoolCore({ parse: fakeParser(400).parse, cacheBytes: 1000 })
    for (const name of ['a', 'b', 'c', 'd']) await pool.load({ path: log(dir, name), label: name })
    const { cache } = pool.stats()
    expect(cache.bytes).toBeLessThanOrEqual(1000)
    expect(cache).toMatchObject({ entries: 2, evictions: 2 })
  })

  it('parses one log at a time and refuses more than three waiting', async () => {
    const dir = tempDir()
    const fake = fakeParser()
    const pool = new PoolCore({ parse: fake.parse })
    const open = fake.hold()
    const loads = ['a', 'b', 'c', 'd'].map((name) => pool.load({ path: log(dir, name), label: name }))
    await until(() => fake.calls.length === 1)
    await until(() => pool.stats().parses.queued === 3)
    expect(pool.stats().parses.running).toBe(1)
    await expect(pool.load({ path: log(dir, 'e'), label: 'e' })).rejects.toBeInstanceOf(QueueFullError)
    open()
    await Promise.all(loads)
    expect(fake.calls).toHaveLength(4)
  })

  it('seats at most two live scenes, first come first served, and frees what a departed owner held', () => {
    const pool = new PoolCore({ parse: fakeParser().parse })
    const seated: string[] = []
    pool.onSceneGranted = (owner, view) => seated.push(`${owner}/${view}`)
    expect(pool.scene('p1', 'a', true)).toBe('granted')
    expect(pool.scene('p2', 'b', true)).toBe('granted')
    expect(pool.scene('p2', 'c', true)).toBe('queued')
    expect(pool.scene('p3', 'd', true)).toBe('queued')
    expect(pool.scene('p1', 'a', true)).toBe('granted')
    pool.dropOwner('p1')
    expect(seated).toEqual(['p2/c'])
    pool.scene('p2', 'b', false)
    expect(seated).toEqual(['p2/c', 'p3/d'])
    expect(pool.stats().scenes).toEqual({ live: 2, waiting: 0, max: 2 })
  })

  it('hands the analysis permit on in order and takes it back from an owner that left', async () => {
    const pool = new PoolCore({ parse: fakeParser().parse })
    const release = await pool.acquire('p1', 'analysis')
    const second = pool.acquire('p2', 'analysis')
    const third = pool.acquire('p3', 'analysis')
    await expect(pool.acquire('p4', 'analysis')).rejects.toBeInstanceOf(QueueFullError)
    release()
    const releaseSecond = await second
    pool.dropOwner('p2')
    await expect(third).resolves.toBeTypeOf('function')
    releaseSecond()
    expect(pool.stats().analyses).toEqual({ running: 1, queued: 0 })
  })
})

describe('coordination between conversations', () => {
  function coordinator(dir: string | null, parse: ParseJsonFn, idleMs?: number, build?: string): Coordinator {
    const c = new Coordinator({ dir, core: () => new PoolCore({ parse }), idleMs, build })
    coordinators.push(c)
    c.retain()
    return c
  }

  it('chooses one coordinator among many starting at once, and parses a log they all open once', async () => {
    const dir = tempDir()
    const path = log(dir, 'shared.jsonl')
    const fake = fakeParser()
    const all = Array.from({ length: 4 }, () => coordinator(join(dir, 'coord'), fake.parse))
    const loaded = await Promise.all(all.map((c) => c.load({ path, label: 'shared' })))
    expect(loaded.every((l) => l.json.byteLength === 1000)).toBe(true)
    const roles = (await Promise.all(all.map((c) => c.stats()))).map((s) => s.role).sort()
    expect(roles).toEqual(['client', 'client', 'client', 'leader'])
    expect(fake.calls).toHaveLength(1)
    const stats = await all[0].stats()
    expect(stats).toMatchObject({ providers: 4, parses: { started: 1 }, cache: { entries: 1 } })
  })

  it('keeps one pool per TRACE build, so builds never exchange parsed sessions', async () => {
    const dir = join(tempDir(), 'coord')
    const path = log(dirs[0], 'shared.jsonl')
    const older = fakeParser()
    const newer = fakeParser()
    const a = coordinator(dir, older.parse, undefined, 'aaaa1111')
    const b = coordinator(dir, older.parse, undefined, 'aaaa1111')
    const c = coordinator(dir, newer.parse, undefined, 'bbbb2222')
    await Promise.all([a, b, c].map((x) => x.load({ path, label: 'shared' })))
    expect((await Promise.all([a.stats(), b.stats()])).map((s) => s.role).sort()).toEqual(['client', 'leader'])
    expect(await c.stats()).toMatchObject({ role: 'leader', providers: 1 })
    expect(older.calls).toHaveLength(1)
    expect(newer.calls).toHaveLength(1)
    expect(existsSync(join(dir, 'p-aaaa1111.sock')) && existsSync(join(dir, 'p-bbbb2222.sock'))).toBe(true)
  })

  it('keeps its folder and secret private, and refuses a process without the secret', async () => {
    const dir = join(tempDir(), 'coord')
    const c = coordinator(dir, fakeParser().parse)
    await c.load({ path: log(dirs[0], 'a'), label: 'a' })
    if (process.platform !== 'win32') {
      expect(statSync(dir).mode & 0o777).toBe(0o700)
      expect(statSync(join(dir, 'secret')).mode & 0o777).toBe(0o600)
      expect(statSync(join(dir, 'pool.sock')).mode & 0o777).toBe(0o600)
    }
    const socket = connect(join(dir, 'pool.sock'))
    const answers: unknown[] = []
    const reader = new FrameReader()
    socket.on('data', (chunk: Buffer) => answers.push(...reader.push(chunk).map((f) => f.header)))
    socket.on('error', () => {})
    await new Promise((done) => socket.once('connect', done))
    for (const part of encodeFrame({ t: 'hello', v: 1, token: '0'.repeat(64) })) socket.write(part)
    for (const part of encodeFrame({ t: 'stats', id: 1 })) socket.write(part)
    await new Promise((done) => socket.once('close', done))
    expect(answers).toEqual([])
    expect((await c.stats()).providers).toBe(1)
  })

  it('shares two live scenes across conversations and seats the next view when one leaves', async () => {
    const dir = join(tempDir(), 'coord')
    const parse = fakeParser().parse
    const a = coordinator(dir, parse)
    expect(await a.scene('a1', true)).toBe('granted')
    const b = coordinator(dir, parse)
    const seen: string[] = []
    b.onScene((view, state) => seen.push(`${view}:${state}`))
    expect(await b.scene('b1', true)).toBe('granted')
    expect(await b.scene('b2', true)).toBe('queued')
    expect((await a.stats()).scenes).toEqual({ live: 2, waiting: 1, max: 2 })
    await a.scene('a1', false)
    await until(() => seen.length === 1)
    expect(seen).toEqual(['b2:granted'])
    // A conversation that leaves gives back what its views held.
    b.release()
    await until(async () => (await a.stats()).scenes.live === 0)
    expect(await a.scene('a2', true)).toBe('granted')
  })

  it('hands the analysis permit across conversations and takes it back from one that leaves', async () => {
    const dir = join(tempDir(), 'coord')
    const parse = fakeParser().parse
    const a = coordinator(dir, parse)
    await a.stats()
    await a.load({ path: log(dirs[0], 'a'), label: 'a' })
    const b = coordinator(dir, parse)
    const held = await b.acquire('analysis')
    let granted = false
    const waiting = a.acquire('analysis').then((permit) => ((granted = true), permit))
    await new Promise((r) => setTimeout(r, 50))
    expect(granted).toBe(false)
    b.close()
    const permit = await waiting
    await until(() => held.lost.aborted)
    permit.release()
  })

  it('lets a surviving conversation take over, keeping the scenes its views hold', async () => {
    const dir = join(tempDir(), 'coord')
    const fake = fakeParser()
    const a = coordinator(dir, fake.parse)
    expect(await a.scene('a1', true)).toBe('granted')
    const b = coordinator(dir, fake.parse)
    const c = coordinator(dir, fake.parse)
    expect(await b.scene('b1', true)).toBe('granted')
    expect(await c.scene('c1', true)).toBe('queued')
    const seen: string[] = []
    c.onScene((view, state) => seen.push(`${view}:${state}`))
    a.close()
    await until(() => seen.includes('c1:granted'))
    const roles = async (): Promise<string> => (await Promise.all([b.stats(), c.stats()])).map((s) => s.role).sort().join()
    await until(async () => (await roles()) === 'client,leader')
    await until(async () => (await b.stats()).scenes.live === 2)
    expect(seen).toEqual(['c1:granted'])
    const stats = await b.stats()
    expect(stats.scenes).toEqual({ live: 2, waiting: 0, max: 2 })
    expect(stats.providers).toBe(2)
    const path = log(dirs[0], 'after.jsonl')
    await expect(b.load({ path, label: 'after' })).resolves.toMatchObject({ cached: false })
  })

  it('stops coordinating once no conversation uses it, and removes its socket', async () => {
    const dir = join(tempDir(), 'coord')
    const a = coordinator(dir, fakeParser().parse, 50)
    await a.load({ path: log(dirs[0], 'a'), label: 'a' })
    expect(existsSync(join(dir, 'pool.sock'))).toBe(true)
    a.release()
    await until(() => !existsSync(join(dir, 'pool.sock')))
    expect((await a.stats()).role).toBe('idle')
  })

  it('keeps limits to its own conversation when coordination is off or its folder cannot be used', async () => {
    const off = coordinator(null, fakeParser().parse)
    await off.load({ path: log(tempDir(), 'a'), label: 'a' })
    expect(await off.stats()).toMatchObject({ role: 'local', note: expect.stringContaining('turned off') })

    const notAFolder = log(tempDir(), 'file')
    const blocked = coordinator(notAFolder, fakeParser().parse)
    expect(await blocked.scene('v', true)).toBe('granted')
    expect(await blocked.stats()).toMatchObject({ role: 'local', note: expect.stringContaining('cannot be used') })

    expect(defaultCoordinationDir({ TRACE_COORDINATION: 'off' })).toBeNull()
    expect(defaultCoordinationDir({ TRACE_COORDINATION_DIR: '/tmp/x' })).toBe('/tmp/x')
    expect(defaultCoordinationDir({ COPILOT_HOME: '/h' })).toBe(join('/h', 'extensions', 'copilot-trace', 'artifacts', 'coordination'))
  })
})
