// The shared half of TRACE's canvas limits. One PoolCore holds, for every canvas provider of an OS user that it
// serves: the queue that parses one log at a time, the one cache of parsed sessions (bounded in bytes), the permit to
// analyze one repository at a time, and the few slots for live 3D scenes. Work is tracked per owner (a provider
// process), so everything an owner holds is given back when it goes away. A PoolCore never sees panels, handles,
// evidence or repositories: only log paths to parse, permits and opaque scene-view names.
import { realpath, stat } from 'node:fs/promises'
import type { LoadProgress } from '../../core/api'
import type { SessionDigest } from '../../main/importFile'
import { friendlyError } from '../../main/sessions'
import { ByteBudgetCache, type CacheStats } from './cache'
import { JobAbortedError, JobQueue, QueueFullError, type QueueStats } from './jobs'
import type { EncodedSession, ParseJsonFn } from './workers'

export const DEFAULT_CACHE_BYTES = 192 * 1024 * 1024
export const MAX_LIVE_SCENES = 2
const MAX_QUEUED_PARSES = 3
const MAX_QUEUED_ANALYSES = 2
const MAX_SCENE_WAITERS = 64

export interface PoolLoadRequest {
  /** A resolved absolute path to the log. The pool resolves and checks it again itself. */
  path: string
  label: string
  cwd?: string
}

export interface PoolLoaded extends EncodedSession {
  cached: boolean
}

export type PermitKind = 'analysis'
export type SceneReply = 'granted' | 'queued' | 'released'

export interface PoolStats {
  cache: CacheStats
  parses: QueueStats & { started: number }
  analyses: { running: number; queued: number }
  scenes: { live: number; waiting: number; max: number }
}

export interface PoolCoreOptions {
  parse: ParseJsonFn
  cacheBytes?: number
  maxScenes?: number
}

interface CachedMeta {
  digest: SessionDigest
  size: number
  mtimeMs: number
}

interface PermitWaiter {
  owner: string
  grant: (release: () => void) => void
  reject: (error: unknown) => void
}

export class PoolCore {
  readonly cache: ByteBudgetCache<CachedMeta>
  private readonly parses = new JobQueue<EncodedSession, LoadProgress>(1, MAX_QUEUED_PARSES)
  private started = 0
  private readonly permitHolders = new Map<number, string>()
  private readonly permitWaiters: PermitWaiter[] = []
  private nextPermit = 1
  private readonly sceneHolders = new Map<string, { owner: string; view: string }>()
  private sceneWaiters: { owner: string; view: string }[] = []
  readonly maxScenes: number
  /** Told when a waiting scene view gets a slot. */
  onSceneGranted: (owner: string, view: string) => void = () => {}

  constructor(private readonly options: PoolCoreOptions) {
    this.cache = new ByteBudgetCache<CachedMeta>(options.cacheBytes ?? DEFAULT_CACHE_BYTES)
    this.maxScenes = options.maxScenes ?? MAX_LIVE_SCENES
  }

  /**
   * A log as the JSON its page receives: from the cache when the file is unchanged, otherwise parsed once, however many
   * providers ask at the same time. Only one log is parsed at a time for everyone this pool serves.
   */
  async load(request: PoolLoadRequest, options: { signal?: AbortSignal; onProgress?: (progress: LoadProgress) => void } = {}): Promise<PoolLoaded> {
    let path: string
    let size: number
    let mtimeMs: number
    try {
      path = await realpath(request.path)
      const info = await stat(path)
      if (!info.isFile()) throw Object.assign(new Error('That is a folder, not a log file.'), { code: 'EISDIR' })
      size = info.size
      mtimeMs = info.mtimeMs
    } catch (error) {
      throw friendlyError(error)
    }
    const fingerprint = `${size}:${mtimeMs}`
    const hit = this.cache.get(path, fingerprint)
    if (hit) return { json: hit.value, digest: hit.meta.digest, size: hit.meta.size, mtimeMs: hit.meta.mtimeMs, cached: true }
    const encoded = await this.parses.run(
      `${path}\0${fingerprint}`,
      async (signal, progress) => {
        this.started++
        const parsed = await this.options.parse({ path, label: request.label, cwd: request.cwd }, signal, progress)
        // Stored once per parse, under the fingerprint taken before parsing: a log that grew meanwhile is parsed again.
        if (!signal.aborted) this.cache.set(path, fingerprint, parsed.json, { digest: parsed.digest, size: parsed.size, mtimeMs: parsed.mtimeMs })
        return parsed
      },
      options
    )
    return { ...encoded, cached: false }
  }

  /** Waits for the one permit of `kind`, first come first served. The returned function gives it back. */
  acquire(owner: string, _kind: PermitKind, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(new JobAbortedError())
    if (this.permitHolders.size === 0) return Promise.resolve(this.grantPermit(owner))
    if (this.permitWaiters.length >= MAX_QUEUED_ANALYSES) return Promise.reject(new QueueFullError())
    return new Promise((resolve, reject) => {
      const waiter: PermitWaiter = {
        owner,
        grant: (release) => {
          signal?.removeEventListener('abort', onAbort)
          resolve(release)
        },
        reject
      }
      const onAbort = (): void => {
        const at = this.permitWaiters.indexOf(waiter)
        if (at >= 0) this.permitWaiters.splice(at, 1)
        reject(new JobAbortedError())
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.permitWaiters.push(waiter)
    })
  }

  /** Asks for, or gives up, a live 3D scene for one view of an owner. Idempotent. */
  scene(owner: string, view: string, want: boolean): SceneReply {
    const key = `${owner}\0${view}`
    if (!want) {
      this.sceneWaiters = this.sceneWaiters.filter((w) => w.owner !== owner || w.view !== view)
      if (this.sceneHolders.delete(key)) this.grantScenes()
      return 'released'
    }
    if (this.sceneHolders.has(key)) return 'granted'
    if (this.sceneHolders.size < this.maxScenes && this.sceneWaiters.length === 0) {
      this.sceneHolders.set(key, { owner, view })
      return 'granted'
    }
    if (!this.sceneWaiters.some((w) => w.owner === owner && w.view === view) && this.sceneWaiters.length < MAX_SCENE_WAITERS) {
      this.sceneWaiters.push({ owner, view })
    }
    return 'queued'
  }

  /** Gives back everything an owner holds or waits for: its permits, its scene slots and its places in line. */
  dropOwner(owner: string): void {
    for (const [id, holder] of [...this.permitHolders]) if (holder === owner) this.releasePermit(id)
    for (const waiter of [...this.permitWaiters]) {
      if (waiter.owner !== owner) continue
      this.permitWaiters.splice(this.permitWaiters.indexOf(waiter), 1)
      waiter.reject(new JobAbortedError())
    }
    this.sceneWaiters = this.sceneWaiters.filter((w) => w.owner !== owner)
    let freed = false
    for (const [key, holder] of [...this.sceneHolders]) {
      if (holder.owner !== owner) continue
      this.sceneHolders.delete(key)
      freed = true
    }
    if (freed) this.grantScenes()
  }

  stats(): PoolStats {
    return {
      cache: this.cache.stats(),
      parses: { ...this.parses.stats(), started: this.started },
      analyses: { running: this.permitHolders.size, queued: this.permitWaiters.length },
      scenes: { live: this.sceneHolders.size, waiting: this.sceneWaiters.length, max: this.maxScenes }
    }
  }

  /** Stops all work and forgets everything. */
  reset(): void {
    this.parses.cancelAll()
    this.cache.clear()
    for (const waiter of this.permitWaiters.splice(0)) waiter.reject(new JobAbortedError())
    this.permitHolders.clear()
    this.sceneHolders.clear()
    this.sceneWaiters = []
  }

  private grantPermit(owner: string): () => void {
    const id = this.nextPermit++
    this.permitHolders.set(id, owner)
    let released = false
    return () => {
      if (released) return
      released = true
      this.releasePermit(id)
    }
  }

  private releasePermit(id: number): void {
    if (!this.permitHolders.delete(id)) return
    const next = this.permitWaiters.shift()
    if (next) next.grant(this.grantPermit(next.owner))
  }

  private grantScenes(): void {
    while (this.sceneHolders.size < this.maxScenes && this.sceneWaiters.length > 0) {
      const next = this.sceneWaiters.shift() as { owner: string; view: string }
      this.sceneHolders.set(`${next.owner}\0${next.view}`, next)
      this.onSceneGranted(next.owner, next.view)
    }
  }
}
