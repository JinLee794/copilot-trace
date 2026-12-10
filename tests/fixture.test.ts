// The committed synthetic fixture is what `npm run e2e` imports through the real file path, so keep its contract here.
import { fileURLToPath } from 'node:url'
import { statSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { readEvidence } from '../src/main/evidenceReader'
import { importFileSync } from '../src/main/importFile'

const file = fileURLToPath(new URL('./fixtures/edge-cases.events.jsonl', import.meta.url))

describe('edge-cases fixture', () => {
  const { session, size, mtimeMs } = importFileSync({ path: file, label: 'fixture/events.jsonl', cwd: '/workspace/fixture-app' })

  it('surfaces malformed, unknown and unfinished data instead of hiding it', () => {
    expect(size).toBe(statSync(file).size)
    expect(session.report).toMatchObject({ records: 24, malformedLines: 1, withheldReasoning: 1, unknownTypes: { 'future.widget_rendered': 1 } })
    expect(session.report.diagnostics.map((d) => d.code).sort()).toEqual(['json-parse-error', 'unfinished-tool', 'unknown-event-type'])
    expect(session.report.diagnostics.find((d) => d.code === 'json-parse-error')?.line).toBe(12)
  })

  it('reads the recorded process: a failed edit and its retry, a failing command, a skill, a question and an interrupt', () => {
    const rows = session.steps.map((s) => [s.kind, s.status, s.op])
    expect(rows).toEqual([
      ['other', 'info', 'start'],
      ['prompt', 'info', 'message'],
      ['reply', 'info', 'message'],
      ['read', 'ok', 'view'],
      ['edit', 'failed', 'edit'],
      ['edit', 'ok', 'edit'],
      ['command', 'failed', 'bash'],
      ['quiet', 'info', 'gap'],
      ['skill', 'ok', 'skill'],
      ['input', 'ok', 'question'],
      ['edit', 'unfinished', 'create'],
      ['input', 'info', 'interrupt']
    ])
    const flags = (index: number) => session.steps[index].flags.map((f) => `${f.id}:${f.provenance}`)
    expect(flags(4)).toEqual(['retried-as:heuristic'])
    expect(flags(6)).toContain('nonzero-exit:recorded')
    expect(flags(7)).toEqual(['quiet-gap:heuristic'])
    expect(session.files.map((f) => f.path)).toEqual(['src/http.ts', 'src/retry.ts'])
  })

  it('never carries the reasoning fields, in the summary or in the raw evidence', async () => {
    expect(JSON.stringify(session)).not.toContain('SENTINEL')
    const reply = session.steps.find((s) => s.kind === 'reply')
    const [evidence] = await readEvidence({ path: file, size, mtimeMs }, [reply?.refs.start])
    expect(evidence.json).toContain('Reading the helper first.')
    expect(evidence.json).not.toContain('SENTINEL')
    expect(evidence.redactions.reasoning).toBeGreaterThan(0)
  })
})
