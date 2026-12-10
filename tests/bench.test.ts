// Opt-in: TRACE_BENCH_FILE=/path/to/events.jsonl npm run bench:import
// Streams a real log through the importer in 1 MiB chunks, exactly as the parser worker does, and prints what came out.
import { openSync, closeSync, readSync, statSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { SessionImporter } from '../src/core/importer'

const file = process.env.TRACE_BENCH_FILE

describe.skipIf(!file)('import benchmark (real log)', () => {
  it('imports without throwing and reports what it saw', () => {
    const path = file as string
    const size = statSync(path).size
    const fd = openSync(path, 'r')
    const importer = new SessionImporter({ source: { kind: 'file', label: 'bench', size } })
    const chunk = Buffer.allocUnsafe(1 << 20)
    const startedHeap = process.memoryUsage().heapUsed
    const t0 = performance.now()
    try {
      for (let pos = 0; ; ) {
        const n = readSync(fd, chunk, 0, chunk.length, pos)
        if (n === 0) break
        pos += n
        importer.push(chunk.subarray(0, n))
      }
    } finally {
      closeSync(fd)
    }
    const parsed = importer.finish()
    const ms = performance.now() - t0
    const kinds: Record<string, number> = {}
    for (const s of parsed.steps) kinds[s.kind] = (kinds[s.kind] ?? 0) + 1
    const flags: Record<string, number> = {}
    for (const s of parsed.steps) for (const f of s.flags) flags[`${f.id}:${f.provenance}`] = (flags[`${f.id}:${f.provenance}`] ?? 0) + 1
    console.log(
      JSON.stringify(
        {
          mb: +(size / 1048576).toFixed(1),
          wallMs: Math.round(ms),
          importerMs: Math.round(parsed.report.elapsedMs),
          heapDeltaMb: +((process.memoryUsage().heapUsed - startedHeap) / 1048576).toFixed(1),
          steps: parsed.steps.length,
          files: parsed.files.length,
          turns: parsed.turns,
          report: { ...parsed.report, recognizedTypes: Object.keys(parsed.report.recognizedTypes).length, diagnostics: parsed.report.diagnostics.map((d) => `${d.severity}:${d.code}×${d.count}`) },
          kinds,
          flags,
          unknownTypes: parsed.report.unknownTypes
        },
        null,
        2
      )
    )
    expect(parsed.steps.length).toBeGreaterThan(0)
    expect(parsed.report.malformedLines).toBe(0)
    if (process.env.TRACE_BENCH_DUMP) {
      const rows = parsed.steps.map((s) => `${String(s.index).padStart(3)} ${s.kind.padEnd(7)} ${s.status.padEnd(10)} ${s.op.padEnd(12)} ${s.title.slice(0, 70).padEnd(70)} ${s.flags.map((f) => f.id).join(',')}`)
      console.log(rows.join('\n'))
    }
  })
})
