// Worker thread entry: analyzes one repository snapshot and posts the map back. Kept tiny so it can be bundled on its own.
import { parentPort, workerData } from 'node:worker_threads'
import { analyzeCodebase } from '../core/arch/analyze'
import type { AnalyzeInput } from '../core/arch/types'
import type { AnalysisMessage } from './analysis'

function post(message: AnalysisMessage): void {
  parentPort?.postMessage(message)
}

try {
  post({ type: 'done', result: analyzeCodebase(workerData as AnalyzeInput) })
} catch (error) {
  post({ type: 'error', message: error instanceof Error ? error.message : String(error) })
}
