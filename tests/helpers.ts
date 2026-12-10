// Synthetic log builder for tests. Every record is invented here; nothing is read from a real session.
import { importText, type ImportOptions } from '@core/importer'
import type { ParsedSession, TraceStep } from '@core/types'

export const T0 = Date.UTC(2026, 2, 3, 10, 0, 0)

type Data = Record<string, unknown>

export class LogBuilder {
  private t: number
  private seq = 0
  private readonly out: string[] = []

  constructor(start = T0) {
    this.t = start
  }

  /** Moves the clock forward without writing a record. */
  wait(ms: number): this {
    this.t += ms
    return this
  }

  get now(): number {
    return this.t
  }

  raw(line: string): this {
    this.out.push(line)
    return this
  }

  /** Writes one record in the same key order the real logs use: type, data, id, timestamp, parentId. */
  event(type: string, data: Data = {}, advanceMs = 400): this {
    this.t += advanceMs
    this.out.push(JSON.stringify({ type, data, id: `evt-${++this.seq}`, timestamp: new Date(this.t).toISOString(), parentId: null }))
    return this
  }

  start(cwd = '/workspace/acme-portal'): this {
    return this.event('session.start', {
      sessionId: 'demo-session',
      version: 1,
      producer: 'copilot-agent',
      copilotVersion: '9.9.9-test',
      startTime: new Date(this.t).toISOString(),
      selectedModel: 'test-model',
      context: { cwd }
    })
  }

  user(content: string, extra: Data = {}): this {
    return this.event('user.message', { content, source: 'user', ...extra }, 800)
  }

  assistant(content: string, extra: Data = {}): this {
    return this.event('assistant.message', { content, toolRequests: [], ...extra }, 600)
  }

  turnStart(): this {
    return this.event('assistant.turn_start', { turnId: '0' }, 100)
  }

  turnEnd(): this {
    return this.event('assistant.turn_end', { turnId: '0' }, 100)
  }

  toolStart(id: string, toolName: string, args: Data = {}, extra: Data = {}): this {
    return this.event('tool.execution_start', { toolCallId: id, toolName, arguments: args, turnId: '0', ...extra }, 150)
  }

  toolDone(id: string, outcome: { success?: boolean; text?: string; error?: string; exitCode?: number } = {}, advanceMs = 600): this {
    const { success = !outcome.error, text, error, exitCode } = outcome
    return this.event(
      'tool.execution_complete',
      {
        toolCallId: id,
        success,
        ...(text !== undefined ? { result: { content: text, detailedContent: text } } : {}),
        ...(error ? { error: { message: error, code: 'failed' } } : {}),
        ...(exitCode !== undefined ? { shellExecution: { exitCode } } : {})
      },
      advanceMs
    )
  }

  tool(id: string, toolName: string, args: Data, outcome: Parameters<LogBuilder['toolDone']>[1] = {}, runMs = 600): this {
    return this.toolStart(id, toolName, args).toolDone(id, outcome, runMs)
  }

  toString(newline = '\n'): string {
    return this.out.join(newline)
  }

  lines(): string[] {
    return [...this.out]
  }
}

/**
 * Joins the parts of an invented, credential-shaped test value at run time. Secret scanners read source text, so a
 * redaction test must not carry a literal that looks like a real key, token or password. Each value built with this
 * says "fake" and is not a secret; the code under test still sees the whole shape.
 */
export function fake(...parts: string[]): string {
  return parts.join('')
}

export function importLog(log: LogBuilder | string, options?: ImportOptions): ParsedSession {
  return importText(typeof log === 'string' ? log : log.toString(), options)
}

export function byTitle(steps: TraceStep[], pattern: string | RegExp): TraceStep {
  const found = steps.find((s) => (typeof pattern === 'string' ? s.title.includes(pattern) : pattern.test(s.title)))
  if (!found) throw new Error(`no step matches ${String(pattern)}; titles: ${steps.map((s) => s.title).join(' | ')}`)
  return found
}

export function flagIds(step: TraceStep): string[] {
  return step.flags.map((f) => f.id)
}

/** The parsed result without the one field that depends on wall-clock time. */
export function stable(session: ParsedSession): unknown {
  return { ...session, report: { ...session.report, elapsedMs: 0 } }
}
