// Runs expensive jobs (parsing a log, analyzing a repository) a few at a time. Requests for the same key share one job,
// so two panels asking for the same session parse it once. Each caller can give up through its AbortSignal; a job that
// nobody waits for any more is dropped from the queue or, when it is already running, aborted. When the queue is full,
// new work is refused straight away instead of piling up.

export class QueueFullError extends Error {
  readonly code = 'busy'
  constructor(message = 'TRACE is already busy with other work. Try again when it finishes.') {
    super(message)
  }
}

export class JobAbortedError extends Error {
  readonly code = 'aborted'
  constructor(message = 'Cancelled.') {
    super(message)
  }
}

export type JobStart<T, P> = (signal: AbortSignal, progress: (update: P) => void) => Promise<T>

export interface JobOptions<P> {
  signal?: AbortSignal
  onProgress?: (update: P) => void
}

interface Waiter<T, P> {
  resolve: (value: T) => void
  reject: (error: unknown) => void
  onProgress?: (update: P) => void
  detach: () => void
}

interface Job<T, P> {
  key: string
  start: JobStart<T, P>
  waiters: Set<Waiter<T, P>>
  controller: AbortController
  state: 'queued' | 'running'
}

export interface QueueStats {
  running: number
  queued: number
}

export class JobQueue<T, P = unknown> {
  private readonly jobs = new Map<string, Job<T, P>>()
  private readonly queue: Job<T, P>[] = []
  private running = 0

  constructor(
    readonly maxRunning = 1,
    readonly maxQueued = 4
  ) {}

  run(key: string, start: JobStart<T, P>, options: JobOptions<P> = {}): Promise<T> {
    const { signal, onProgress } = options
    if (signal?.aborted) return Promise.reject(new JobAbortedError())
    let job = this.jobs.get(key)
    if (!job) {
      if (this.queue.length >= this.maxQueued && this.running >= this.maxRunning) return Promise.reject(new QueueFullError())
      job = { key, start, waiters: new Set(), controller: new AbortController(), state: 'queued' }
      this.jobs.set(key, job)
      this.queue.push(job)
    }
    const owner = job
    const promise = new Promise<T>((resolve, reject) => {
      const onAbort = (): void => {
        owner.waiters.delete(waiter)
        reject(new JobAbortedError())
        if (owner.waiters.size === 0) this.cancel(owner)
      }
      const waiter: Waiter<T, P> = {
        resolve,
        reject,
        onProgress,
        detach: () => signal?.removeEventListener('abort', onAbort)
      }
      owner.waiters.add(waiter)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
    this.pump()
    return promise
  }

  stats(): QueueStats {
    return { running: this.running, queued: this.queue.length }
  }

  /** Rejects every waiter and stops every job. */
  cancelAll(): void {
    for (const job of [...this.jobs.values()]) {
      for (const waiter of job.waiters) {
        waiter.detach()
        waiter.reject(new JobAbortedError())
      }
      job.waiters.clear()
      this.cancel(job)
    }
  }

  private cancel(job: Job<T, P>): void {
    if (this.jobs.get(job.key) === job) this.jobs.delete(job.key)
    if (job.state === 'queued') {
      const at = this.queue.indexOf(job)
      if (at >= 0) this.queue.splice(at, 1)
    } else {
      job.controller.abort()
    }
  }

  private pump(): void {
    while (this.running < this.maxRunning && this.queue.length > 0) {
      const job = this.queue.shift() as Job<T, P>
      job.state = 'running'
      this.running++
      const progress = (update: P): void => {
        for (const waiter of job.waiters) waiter.onProgress?.(update)
      }
      let started: Promise<T>
      try {
        started = job.start(job.controller.signal, progress)
      } catch (error) {
        started = Promise.reject(error)
      }
      started
        .then(
          (value) => this.settle(job, (w) => w.resolve(value)),
          (error) => this.settle(job, (w) => w.reject(error))
        )
        .finally(() => {
          this.running--
          this.pump()
        })
    }
  }

  private settle(job: Job<T, P>, action: (waiter: Waiter<T, P>) => void): void {
    if (this.jobs.get(job.key) === job) this.jobs.delete(job.key)
    for (const waiter of job.waiters) {
      waiter.detach()
      action(waiter)
    }
    job.waiters.clear()
  }
}
