// Entry point of the bundled canvas server (out/canvas/server/index.mjs). The Copilot extension imports this module
// only when a TRACE canvas is first opened, and creates one engine for the whole extension process.
import { fileURLToPath } from 'node:url'
import { TraceEngine, type EngineOptions } from './engine'
import { TraceHub } from './hub'
import { workerAnalyzer, workerParser } from './workers'

export { EngineError, TraceEngine } from './engine'
export type { EngineStats, PanelContext, PanelInput, PanelSummary } from './engine'

export interface CreateEngineOptions {
  /** Folder of the built canvas page. Defaults to the sibling `web` folder of this bundle. */
  webRoot?: string
  cacheBytes?: number
  log?: EngineOptions['log']
}

/** Megabytes from TRACE_CANVAS_CACHE_MB, when it is a sensible number. */
function cacheBytesFromEnv(): number | undefined {
  const mb = Number(process.env.TRACE_CANVAS_CACHE_MB)
  return Number.isFinite(mb) && mb >= 16 && mb <= 4096 ? Math.round(mb * 1024 * 1024) : undefined
}

export function createEngine(options: CreateEngineOptions = {}): TraceEngine {
  const hub = new TraceHub({
    parse: workerParser(new URL('./parseWorker.mjs', import.meta.url)),
    analyze: workerAnalyzer(new URL('./analysisWorker.mjs', import.meta.url)),
    cacheBytes: options.cacheBytes ?? cacheBytesFromEnv()
  })
  return new TraceEngine({
    hub,
    webRoot: options.webRoot ?? fileURLToPath(new URL('../web/', import.meta.url)),
    log: options.log
  })
}
