// Entry point of the bundled canvas server (out/canvas/server/index.mjs). The Copilot extension imports this module
// only when a TRACE canvas is first opened, and creates one engine for the whole extension process. The engine's pool
// is shared with the TRACE canvas processes of the user's other conversations (coordinator.ts).
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Coordinator, defaultCoordinationDir } from './coordinator'
import { TraceEngine, type EngineOptions } from './engine'
import { TraceHub } from './hub'
import { PoolCore } from './pool'
import { workerAnalyzer, workerParser } from './workers'

export { EngineError, TraceEngine } from './engine'
export type { EngineStats, PanelContext, PanelInput, PanelSummary } from './engine'
export type { CoordinationStats } from './coordinator'

export interface CreateEngineOptions {
  /** Folder of the built canvas page. Defaults to the sibling `web` folder of this bundle. */
  webRoot?: string
  cacheBytes?: number
  /** The private folder where conversations coordinate; null keeps limits to this process. */
  coordinationDir?: string | null
  log?: EngineOptions['log']
}

/** Megabytes from TRACE_CANVAS_CACHE_MB, when it is a sensible number. */
function cacheBytesFromEnv(): number | undefined {
  const mb = Number(process.env.TRACE_CANVAS_CACHE_MB)
  return Number.isFinite(mb) && mb >= 1 && mb <= 4096 ? Math.round(mb * 1024 * 1024) : undefined
}

export function createEngine(options: CreateEngineOptions = {}): TraceEngine {
  const parseWorker = new URL('./parseWorker.mjs', import.meta.url)
  const parse = workerParser(parseWorker)
  const cacheBytes = options.cacheBytes ?? cacheBytesFromEnv()
  const pool = new Coordinator({
    dir: options.coordinationDir === undefined ? defaultCoordinationDir() : options.coordinationDir,
    core: () => new PoolCore({ parse, cacheBytes }),
    build: buildId([new URL(import.meta.url), parseWorker]),
    log: options.log
  })
  const hub = new TraceHub({ pool, analyze: workerAnalyzer(new URL('./analysisWorker.mjs', import.meta.url)) })
  return new TraceEngine({
    hub,
    webRoot: options.webRoot ?? fileURLToPath(new URL('../web/', import.meta.url)),
    log: options.log
  })
}

/**
 * A short hash of the code that parses logs and serves them, so that only processes of the same build share a pool.
 * Undefined if the files cannot be read (as when running from source), which keeps the folder's default socket.
 */
function buildId(files: URL[]): string | undefined {
  try {
    const hash = createHash('sha256')
    for (const file of files) hash.update(readFileSync(file))
    return hash.digest('hex').slice(0, 8)
  } catch {
    return undefined
  }
}
