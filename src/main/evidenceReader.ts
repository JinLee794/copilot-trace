// Reads the raw records behind a step, on request, from the original file. Read-only: the file is opened with 'r'.
// Everything that leaves this module has been through the core sanitiser, so reasoning fields and secrets never reach the renderer.
import { open } from 'node:fs/promises'
import { buildEvidence, EVIDENCE_MAX_BYTES } from '../core/evidence'
import type { RawEvidence, RawRef } from '../core/types'

export const MAX_REFS_PER_REQUEST = 16
const OVERSIZE_HEAD_BYTES = 2048
const OVERSIZE_TAIL_BYTES = 512

export interface EvidenceSource {
  path: string
  /** Bytes read at import time. */
  size: number
  mtimeMs: number
}

function validRef(ref: unknown): ref is RawRef {
  if (typeof ref !== 'object' || ref === null) return false
  const r = ref as Record<string, unknown>
  return (
    Number.isSafeInteger(r.line) && (r.line as number) >= 1 &&
    Number.isSafeInteger(r.offset) && (r.offset as number) >= 0 &&
    Number.isSafeInteger(r.length) && (r.length as number) >= 1
  )
}

export async function readEvidence(source: EvidenceSource, refs: unknown): Promise<RawEvidence[]> {
  if (!Array.isArray(refs)) throw new Error('Evidence references must be a list')
  const wanted = refs.slice(0, MAX_REFS_PER_REQUEST)
  const handle = await open(source.path, 'r')
  try {
    const info = await handle.stat()
    // Appending to a live log leaves earlier records intact, so only a shrunk or rewritten file counts as changed.
    const sourceChanged = info.size < source.size || (info.size === source.size && Math.abs(info.mtimeMs - source.mtimeMs) > 1)
    const out: RawEvidence[] = []
    for (const candidate of wanted) {
      if (!validRef(candidate)) {
        out.push({ ref: { line: 0, offset: 0, length: 0 }, json: '', redactions: { reasoning: 0, secrets: 0, truncated: 0, binary: 0 }, error: 'Invalid record reference.' })
        continue
      }
      const ref: RawRef = { line: candidate.line, offset: candidate.offset, length: candidate.length }
      if (ref.offset + ref.length > info.size) {
        out.push({
          ref,
          json: '',
          redactions: { reasoning: 0, secrets: 0, truncated: 0, binary: 0 },
          sourceChanged: true,
          error: 'This record lies beyond the end of the file as it is now. The file has changed since it was imported.'
        })
        continue
      }
      if (ref.length <= EVIDENCE_MAX_BYTES) {
        const bytes = Buffer.alloc(ref.length)
        const { bytesRead } = await handle.read(bytes, 0, ref.length, ref.offset)
        out.push(buildEvidence({ ref, bytes: bytes.subarray(0, bytesRead), sourceChanged }))
      } else {
        const head = Buffer.alloc(OVERSIZE_HEAD_BYTES)
        const tail = Buffer.alloc(OVERSIZE_TAIL_BYTES)
        const [h, t] = await Promise.all([
          handle.read(head, 0, head.length, ref.offset),
          handle.read(tail, 0, tail.length, ref.offset + ref.length - tail.length)
        ])
        out.push(buildEvidence({ ref, head: head.subarray(0, h.bytesRead), tail: tail.subarray(0, t.bytesRead), sourceChanged }))
      }
    }
    return out
  } finally {
    await handle.close()
  }
}
