// Worker thread entry: imports one file and posts the result back. Kept tiny so it can be bundled on its own.
import { parentPort, workerData } from 'node:worker_threads'
import { importFileSync, type ImportRequest } from './importFile'
import type { WorkerMessage } from './parseFile'

function post(message: WorkerMessage): void {
  parentPort?.postMessage(message)
}

try {
  const result = importFileSync(workerData as ImportRequest, (progress) => post({ type: 'progress', progress }))
  post({ type: 'done', result })
} catch (error) {
  const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : undefined
  post({ type: 'error', code, message: error instanceof Error ? error.message : String(error) })
}
