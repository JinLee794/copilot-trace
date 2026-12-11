// Worker thread entry: imports one file and posts the result back. Kept tiny so it can be bundled on its own.
// The desktop app takes the session as an object; the Copilot canvas asks for `encode: 'json'` and gets the bytes it
// serves, serialized here so the canvas server's own thread never holds or stringifies a large session.
import { parentPort, workerData } from 'node:worker_threads'
import { digestSession, importFileSync, type ImportRequest } from './importFile'
import type { WorkerMessage } from './parseFile'

function post(message: WorkerMessage, transfer?: ArrayBuffer[]): void {
  parentPort?.postMessage(message, transfer)
}

try {
  const request = workerData as ImportRequest & { encode?: 'json' }
  const result = importFileSync(request, (progress) => post({ type: 'progress', progress }))
  if (request.encode === 'json') {
    const json = new TextEncoder().encode(JSON.stringify(result.session)).buffer as ArrayBuffer
    post({ type: 'done-json', json, size: result.size, mtimeMs: result.mtimeMs, digest: digestSession(result.session) }, [json])
  } else {
    post({ type: 'done', result })
  }
} catch (error) {
  const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : undefined
  post({ type: 'error', code, message: error instanceof Error ? error.message : String(error) })
}
