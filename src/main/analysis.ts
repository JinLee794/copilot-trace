// Runs the architecture analysis in a worker thread so a large repository never blocks the main process.
import AnalysisWorker from './analysisWorker?nodeWorker'
import type { AnalyzeInput, CodebaseMap } from '../core/arch/types'

export type AnalysisMessage = { type: 'done'; result: CodebaseMap } | { type: 'error'; message: string }

export class AnalysisError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
  }
}

const TIMEOUT_MS = 120_000

export function analyzeInWorker(input: AnalyzeInput): Promise<CodebaseMap> {
  return new Promise((resolve, reject) => {
    const worker = AnalysisWorker({ workerData: input })
    let settled = false
    const settle = (action: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      void worker.terminate()
      action()
    }
    const timer = setTimeout(() => settle(() => reject(new AnalysisError('timeout', 'Analyzing this repository took too long and was stopped.'))), TIMEOUT_MS)

    worker.on('message', (message: AnalysisMessage) => {
      if (message.type === 'done') settle(() => resolve(message.result))
      else settle(() => reject(new AnalysisError('analysis-failed', message.message)))
    })
    worker.on('error', (error) => settle(() => reject(new AnalysisError('analysis-failed', error.message))))
    worker.on('exit', (code) => settle(() => reject(new AnalysisError('analysis-failed', `The analyzer stopped unexpectedly (exit code ${code}).`))))
  })
}
