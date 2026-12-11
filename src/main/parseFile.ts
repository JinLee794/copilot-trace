// Runs the importer in a worker thread so a very large log never blocks the main process.
import ParseWorker from './parseWorker?nodeWorker'
import type { LoadProgress } from '../core/api'
import type { ImportedFile, ImportRequest, SessionDigest } from './importFile'

export type WorkerMessage =
  | { type: 'progress'; progress: LoadProgress }
  | { type: 'done'; result: ImportedFile }
  /** Sent instead of `done` when the request asks for `encode: 'json'`: the session as UTF-8 JSON, transferred. */
  | { type: 'done-json'; json: ArrayBuffer; size: number; mtimeMs: number; digest: SessionDigest }
  | { type: 'error'; code?: string; message: string }

export class ParseError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
  }
}

export function parseFile(
  request: ImportRequest,
  onProgress?: (progress: LoadProgress) => void,
  signal?: AbortSignal
): Promise<ImportedFile> {
  return new Promise((resolve, reject) => {
    const worker = ParseWorker({ workerData: request })
    let settled = false
    const settle = (action: () => void): void => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      void worker.terminate()
      action()
    }
    const onAbort = (): void => settle(() => reject(new ParseError('aborted', 'Import cancelled')))

    worker.on('message', (message: WorkerMessage) => {
      if (message.type === 'progress') onProgress?.(message.progress)
      else if (message.type === 'done') settle(() => resolve(message.result))
      else if (message.type === 'error') settle(() => reject(new ParseError(message.code ?? 'parse-failed', message.message)))
    })
    worker.on('error', (error) => settle(() => reject(new ParseError('worker-failed', error.message))))
    worker.on('exit', (code) => settle(() => reject(new ParseError('worker-exit', `The parser stopped unexpectedly (exit code ${code}).`))))
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })
  })
}
