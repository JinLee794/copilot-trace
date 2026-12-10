import { describe, expect, it } from 'vitest'
import { ByteBudgetCache } from '../src/canvas/server/cache'
import { JobAbortedError, JobQueue, QueueFullError } from '../src/canvas/server/jobs'

const bytes = (n: number): Uint8Array => new Uint8Array(n)

describe('ByteBudgetCache', () => {
  it('evicts the least recently used values by bytes, not by count', () => {
    const cache = new ByteBudgetCache<string>(100)
    cache.set('a', 'f', bytes(40), 'a')
    cache.set('b', 'f', bytes(40), 'b')
    expect(cache.get('a', 'f')?.meta).toBe('a') // a is now the most recent
    cache.set('c', 'f', bytes(40), 'c')
    expect(cache.get('b', 'f')).toBeUndefined()
    expect(cache.get('a', 'f')?.meta).toBe('a')
    expect(cache.stats()).toMatchObject({ entries: 2, bytes: 80, evictions: 1 })
  })

  it('does not keep a value over the per-entry limit, and keeps what it had', () => {
    const cache = new ByteBudgetCache(100)
    cache.set('small', 'f', bytes(30), undefined)
    expect(cache.set('huge', 'f', bytes(51), undefined)).toBe(false)
    expect(cache.get('small', 'f')).toBeDefined()
    expect(cache.stats().bytes).toBe(30)
  })

  it('never serves a value whose source changed', () => {
    const cache = new ByteBudgetCache(100)
    cache.set('log', '10:1', bytes(10), undefined)
    expect(cache.get('log', '11:2')).toBeUndefined()
    expect(cache.stats()).toMatchObject({ entries: 0, bytes: 0 })
  })
})

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}

describe('JobQueue', () => {
  it('runs one job at a time and shares a job between callers asking for the same key', async () => {
    const queue = new JobQueue<string>(1, 4)
    const first = deferred<string>()
    let started = 0
    const a1 = queue.run('a', () => (started++, first.promise))
    const a2 = queue.run('a', () => (started++, Promise.resolve('other')))
    const b = queue.run('b', () => (started++, Promise.resolve('b')))
    expect(queue.stats()).toEqual({ running: 1, queued: 1 })
    expect(started).toBe(1)
    first.resolve('a')
    await expect(Promise.all([a1, a2, b])).resolves.toEqual(['a', 'a', 'b'])
    expect(started).toBe(2)
  })

  it('refuses new work when the queue is full', async () => {
    const queue = new JobQueue<string>(1, 1)
    const hold = deferred<string>()
    const running = queue.run('a', () => hold.promise)
    const waiting = queue.run('b', () => Promise.resolve('b'))
    await expect(queue.run('c', () => Promise.resolve('c'))).rejects.toBeInstanceOf(QueueFullError)
    hold.resolve('a')
    await expect(Promise.all([running, waiting])).resolves.toEqual(['a', 'b'])
  })

  it('aborts a running job once every caller has given up, but not before', async () => {
    const queue = new JobQueue<string>(1, 4)
    let jobSignal: AbortSignal | undefined
    const c1 = new AbortController()
    const c2 = new AbortController()
    const start = (signal: AbortSignal): Promise<string> => {
      jobSignal = signal
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new JobAbortedError())))
    }
    const p1 = queue.run('a', start, { signal: c1.signal })
    const p2 = queue.run('a', start, { signal: c2.signal })
    c1.abort()
    await expect(p1).rejects.toBeInstanceOf(JobAbortedError)
    expect(jobSignal?.aborted).toBe(false)
    c2.abort()
    await expect(p2).rejects.toBeInstanceOf(JobAbortedError)
    expect(jobSignal?.aborted).toBe(true)
    await new Promise((r) => setTimeout(r, 0))
    expect(queue.stats()).toEqual({ running: 0, queued: 0 })
  })

  it('drops a queued job nobody waits for without starting it', async () => {
    const queue = new JobQueue<string>(1, 4)
    const hold = deferred<string>()
    const running = queue.run('a', () => hold.promise)
    const controller = new AbortController()
    let started = false
    const queued = queue.run('b', () => ((started = true), Promise.resolve('b')), { signal: controller.signal })
    controller.abort()
    await expect(queued).rejects.toBeInstanceOf(JobAbortedError)
    hold.resolve('a')
    await running
    expect(started).toBe(false)
  })
})
