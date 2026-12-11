// Streams one events.jsonl through the importer. Synchronous on purpose: it runs inside the parser worker (or a test),
// never on the main thread's event loop. The file is opened read-only and is never written, moved or locked.
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { SessionImporter } from '../core/importer'
import type { LoadProgress } from '../core/api'
import type { ParsedSession } from '../core/types'

export const READ_CHUNK_BYTES = 1 << 20
const PROGRESS_EVERY_BYTES = 8 << 20

export interface ImportRequest {
  path: string
  label: string
  /** Working directory hint, used only to shorten displayed paths. */
  cwd?: string
}

/** Counts that describe an imported session without any of its text, for hosts that report what they opened. */
export interface SessionDigest {
  label: string
  steps: number
  files: number
  turns: number
  records: number
  malformedLines: number
  unknownTypes: number
  startedAt?: number
  endedAt?: number
}

export function digestSession(session: ParsedSession): SessionDigest {
  const { report, meta } = session
  return {
    label: session.source.label,
    steps: session.steps.length,
    files: session.files.length,
    turns: session.turns,
    records: report.records,
    malformedLines: report.malformedLines,
    unknownTypes: Object.keys(report.unknownTypes).length,
    startedAt: meta.startedAt,
    endedAt: meta.endedAt
  }
}

export interface ImportedFile {
  session: ParsedSession
  /** Bytes actually read. A log that is still being written may be larger by the time evidence is requested. */
  size: number
  mtimeMs: number
}

export function importFileSync(request: ImportRequest, onProgress?: (progress: LoadProgress) => void): ImportedFile {
  const fd = openSync(request.path, 'r')
  try {
    const total = fstatSync(fd).size
    const importer = new SessionImporter({ cwd: request.cwd, source: { kind: 'file', label: request.label } })
    const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES)
    let position = 0
    let reported = 0
    for (;;) {
      const read = readSync(fd, chunk, 0, chunk.length, position)
      if (read === 0) break
      position += read
      importer.push(chunk.subarray(0, read))
      if (onProgress && position - reported >= PROGRESS_EVERY_BYTES) {
        reported = position
        onProgress({ bytes: position, total: Math.max(total, position), records: importer.linesSeen })
      }
    }
    // Taken after the read so a file that grew while it was read is not mistaken for a changed one later.
    const mtimeMs = fstatSync(fd).mtimeMs
    const session = importer.finish()
    session.source = { ...session.source, size: position, mtimeMs }
    return { session, size: position, mtimeMs }
  } finally {
    closeSync(fd)
  }
}
