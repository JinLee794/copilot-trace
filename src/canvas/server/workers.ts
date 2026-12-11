// Runs the desktop app's own worker entries (src/main/parseWorker.ts and analysisWorker.ts, bundled next to this file)
// for the canvas server. Every worker is unref'd, has a heap ceiling and a time limit, and is terminated on abort, so
// none of them can outlive the request that started it or keep the extension process alive.
import { Worker } from 'node:worker_threads'
import type { LoadProgress } from '../../core/api'
import type { AnalyzeInput, CodebaseMap } from '../../core/arch/types'
import type { AnalysisMessage } from '../../main/analysis'
import type { ImportRequest, SessionDigest } from '../../main/importFile'
import type { WorkerMessage } from '../../main/parseFile'

export class WorkerJobError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
  }
}

export interface EncodedSession {
  json: Uint8Array
  size: number
  mtimeMs: number
  digest: SessionDigest
}

export type ParseJsonFn = (request: ImportRequest, signal: AbortSignal, onProgress: (progress: LoadProgress) => void) => Promise<EncodedSession>
export type AnalyzeFn = (input: AnalyzeInput, signal: AbortSignal) => Promise<CodebaseMap>

export const PARSE_TIMEOUT_MS = 5 * 60_000
export const ANALYSIS_TIMEOUT_MS = 120_000
const PARSE_HEAP_MB = 1536
const ANALYSIS_HEAP_MB = 1024

interface RunOptions<R> {
  signal: AbortSignal
  timeoutMs: number
  heapMb: number
  timeoutMessage: string
  onMessage: (message: unknown, done: (result: R) => void, fail: (error: WorkerJobError) => void) => void
}

export function runWorker<R>(file: URL, workerData: unknown, options: RunOptions<R>): Promise<R> {
  const { signal } = options
  return new Promise<R>((resolve, reject) => {
    if (signal.aborted) {
      reject(new WorkerJobError('aborted', 'Cancelled.'))
      return
    }
    // The bundles are self-contained: they must not inherit flags or loaders the extension host started Node with.
    const worker = new Worker(file, { workerData, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: options.heapMb } })
    worker.unref()
    let settled = false
    const settle = (action: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      void worker.terminate()
      action()
    }
    const onAbort = (): void => settle(() => reject(new WorkerJobError('aborted', 'Cancelled.')))
    const timer = setTimeout(() => settle(() => reject(new WorkerJobError('timeout', options.timeoutMessage))), options.timeoutMs)
    timer.unref()
    signal.addEventListener('abort', onAbort, { once: true })
    worker.on('message', (message: unknown) =>
      options.onMessage(
        message,
        (result) => settle(() => resolve(result)),
        (error) => settle(() => reject(error))
      )
    )
    worker.on('error', (error: Error & { code?: string }) => {
      const tooBig = error.code === 'ERR_WORKER_OUT_OF_MEMORY'
      settle(() => reject(new WorkerJobError(tooBig ? 'too-large' : 'worker-failed', tooBig ? 'This needs more memory than TRACE allows for one job.' : error.message)))
    })
    worker.on('exit', (code) => settle(() => reject(new WorkerJobError('worker-exit', `The worker stopped unexpectedly (exit code ${code}).`))))
  })
}

/** Parses one log in the bundled parse worker and returns the session already serialized. */
export function workerParser(workerFile: URL): ParseJsonFn {
  return (request, signal, onProgress) =>
    runWorker<EncodedSession>(
      workerFile,
      { ...request, encode: 'json' },
      {
        signal,
        timeoutMs: PARSE_TIMEOUT_MS,
        heapMb: PARSE_HEAP_MB,
        timeoutMessage: 'Reading this log took too long and was stopped.',
        onMessage: (raw, done, fail) => {
          const message = raw as WorkerMessage
          if (message.type === 'progress') onProgress(message.progress)
          else if (message.type === 'done-json') done({ json: new Uint8Array(message.json), size: message.size, mtimeMs: message.mtimeMs, digest: message.digest })
          else if (message.type === 'error') fail(new WorkerJobError(message.code ?? 'parse-failed', message.message))
          else fail(new WorkerJobError('parse-failed', 'The parser answered in an unexpected form.'))
        }
      }
    )
}

/** Analyzes one repository snapshot in the bundled analysis worker. */
export function workerAnalyzer(workerFile: URL): AnalyzeFn {
  return (input, signal) =>
    runWorker<CodebaseMap>(workerFile, input, {
      signal,
      timeoutMs: ANALYSIS_TIMEOUT_MS,
      heapMb: ANALYSIS_HEAP_MB,
      timeoutMessage: 'Analyzing this repository took too long and was stopped.',
      onMessage: (raw, done, fail) => {
        const message = raw as AnalysisMessage
        if (message.type === 'done') done(message.result)
        else fail(new WorkerJobError('analysis-failed', message.message))
      }
    })
}
