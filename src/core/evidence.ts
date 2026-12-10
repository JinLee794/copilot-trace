// Builds the evidence shown for one log record from bytes the privileged reader supplied. Pure and read-only:
// nothing here touches the file system, and nothing in the record is ever executed or fetched.
import { formatBytes } from './format'
import { clip, emptyStats, redactText, sanitizeRecord, withholdHiddenText } from './sanitize'
import type { RawEvidence, RawRef } from './types'

/** Records above this size are not loaded for display; only their first and last bytes are read. */
export const EVIDENCE_MAX_BYTES = 1024 * 1024
export const EVIDENCE_MAX_CHARS = 60_000

export interface EvidenceInput {
  ref: RawRef
  /** The whole record, when it is within `EVIDENCE_MAX_BYTES`. */
  bytes?: Uint8Array
  /** First and last bytes of a larger record. */
  head?: Uint8Array
  tail?: Uint8Array
  /** True when the file no longer matches what was imported. */
  sourceChanged?: boolean
}

const decoder = new TextDecoder('utf-8')

function decode(bytes: Uint8Array | undefined): string {
  if (!bytes) return ''
  const text = decoder.decode(bytes)
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

export function buildEvidence(input: EvidenceInput): RawEvidence {
  const { ref } = input
  const sourceChanged = input.sourceChanged ? true : undefined
  if (!input.bytes) return oversizeEvidence(input, sourceChanged)

  const text = decode(input.bytes)
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    const stats = emptyStats()
    const shown = clip(redactText(withholdHiddenText(text, stats), stats), EVIDENCE_MAX_CHARS)
    return {
      ref,
      json: shown,
      redactions: stats,
      sourceChanged,
      error: 'This line is not valid JSON, so it is shown as plain text.'
    }
  }

  const { value, stats } = sanitizeRecord(parsed)
  const rec = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
  let json = JSON.stringify(value, null, 2) ?? ''
  let note: string | undefined
  if (json.length > EVIDENCE_MAX_CHARS) {
    stats.truncated++
    note = `Pretty-printed record is ${json.length.toLocaleString('en-US')} characters; the first ${EVIDENCE_MAX_CHARS.toLocaleString('en-US')} are shown.`
    json = json.slice(0, EVIDENCE_MAX_CHARS)
  }
  return {
    ref,
    type: typeof rec.type === 'string' ? clip(rec.type, 80) : undefined,
    timestamp: typeof rec.timestamp === 'string' ? clip(rec.timestamp, 40) : undefined,
    json,
    redactions: stats,
    sourceChanged,
    note
  }
}

/** Only facts that can be read from the first and last bytes. The body of the record is deliberately not loaded. */
function oversizeEvidence(input: EvidenceInput, sourceChanged: true | undefined): RawEvidence {
  const head = decode(input.head)
  const tail = decode(input.tail)
  const type = /^\s*\{\s*"type"\s*:\s*"([^"\\]{1,80})"/.exec(head)?.[1]
  const toolCallId = /"toolCallId"\s*:\s*"([^"\\]{1,200})"/.exec(head)?.[1]
  const toolName = /"toolName"\s*:\s*"([^"\\]{1,80})"/.exec(head)?.[1]
  const success = /"success"\s*:\s*(true|false)/.exec(head)?.[1]
  const timestamp = /"timestamp"\s*:\s*"([^"\\]{1,40})"\s*[,}]/.exec(tail)?.[1] ?? /"timestamp"\s*:\s*"([^"\\]{1,40})"/.exec(head)?.[1]
  const facts: Record<string, unknown> = {}
  if (type) facts.type = type
  if (toolName) facts.toolName = toolName
  if (toolCallId) facts.toolCallId = toolCallId
  if (success) facts.success = success === 'true'
  if (timestamp) facts.timestamp = timestamp
  const stats = emptyStats()
  return {
    ref: input.ref,
    type,
    timestamp,
    json: JSON.stringify(facts, null, 2),
    redactions: stats,
    sourceChanged,
    note: `This record is ${formatBytes(input.ref.length)}, above the ${formatBytes(EVIDENCE_MAX_BYTES)} display limit (usually an embedded image or a very large tool result). Only the fields above were read from its first and last bytes; the rest was not loaded.`
  }
}
