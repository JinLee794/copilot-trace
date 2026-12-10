// Display-time sanitising. The log files are never modified; this only shapes what the UI may show.

export interface SanitizeStats {
  reasoning: number
  secrets: number
  truncated: number
  binary: number
}

export function emptyStats(): SanitizeStats {
  return { reasoning: 0, secrets: 0, truncated: 0, binary: 0 }
}

const HOME_POSIX = /(?:\/Users|\/home)\/[^/\s"'\\:;,)]+/g
const HOME_WINDOWS = /[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"':;,)]+/g

/** Keys that carry model reasoning. They are replaced before anything reaches a view. */
export const HIDDEN_KEY =
  /^(reasoning(Text|Opaque|Blocks|Content|Summary|Tokens|_content)?|responsesReasoning|thinking(Text|Blocks|Content)?|encrypted(Content|Reasoning|Thinking)?|chainOfThought|cot)$/i

export const REASONING_TYPE = /reasoning|thinking|chain[_-]?of[_-]?thought/i

export const WITHHELD = '[withheld: model reasoning is never displayed]'

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[secret: private key]'],
  [/\bgithub_pat_[A-Za-z0-9_]{30,255}\b/g, '[secret: github token]'],
  [/\bgh[pousr]_[A-Za-z0-9]{30,255}\b/g, '[secret: github token]'],
  [/\bsk-[A-Za-z0-9_-]{20,}\b/g, '[secret: api key]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[secret: access key id]'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, '[secret: slack token]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[secret: jwt]'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/gi, '$1 [secret]'],
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@"'<>]+:[^\s/@"'<>]+@/gi, '$1[secret]@'],
  [/\b(AccountKey|SharedAccessKey|Password|Pwd)=([^;\s"']{6,})/gi, '$1=[secret]'],
  [
    /\b((?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|secret|password|passwd|token)\b["']?\s*[:=]\s*["']?)([^\s"',;)}\]]{8,})/gi,
    '$1[secret]'
  ]
]

/** Masks home directories and obvious credential shapes. Best effort, not a guarantee. */
export function redactText(input: string, stats?: SanitizeStats): string {
  let out = input.replace(HOME_WINDOWS, '~').replace(HOME_POSIX, '~')
  for (const [re, replacement] of SECRET_PATTERNS) {
    out = out.replace(re, (...m) => {
      if (stats) stats.secrets++
      return replacement.replace(/\$(\d)/g, (_, n: string) => String(m[Number(n)] ?? ''))
    })
  }
  return out
}

export function clip(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, max)}… [${text.length - max} more chars]`
}

/** First non-empty line, collapsed and clipped. Used for step titles. */
export function firstLine(text: string, max = 120): string {
  const line = text.split(/\r?\n/).find((l) => l.trim().length > 0) ?? ''
  const squashed = line.replace(/\s+/g, ' ').trim()
  return squashed.length > max ? `${squashed.slice(0, max - 1)}…` : squashed
}

/** A title from prose: the first line with markdown emphasis, heading marks and link syntax removed. */
export function plainTitle(text: string, max = 120): string {
  const line = firstLine(text, 600)
    .replace(/\[([^\]]{1,200})\]\([^)\s]{1,400}\)/g, '$1')
    .replace(/^(?:#{1,6}|>|[-*+])\s+/, '')
    .replace(/(\*\*|__|~~|`)/g, '')
    .trim()
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

const BASE64ISH = /^[A-Za-z0-9+/=_\-\s]+$/

/**
 * Long runs of base64-like characters (embedded images, encrypted blobs) are never worth showing. Real base64 has
 * almost no whitespace (MIME wrapping is about 1.3%), whereas word lists and file listings are mostly separators.
 */
export function looksBinary(text: string): boolean {
  if (text.length <= 800) return false
  const sample = text.slice(0, 4000)
  if (!BASE64ISH.test(sample)) return false
  let whitespace = 0
  for (let i = 0; i < sample.length; i++) {
    const c = sample.charCodeAt(i)
    if (c === 32 || c === 10 || c === 13 || c === 9) whitespace++
  }
  return whitespace * 40 <= sample.length
}

export interface SanitizeOptions {
  maxString?: number
  maxArray?: number
  maxKeys?: number
  maxDepth?: number
}

const DEFAULTS: Required<SanitizeOptions> = { maxString: 4000, maxArray: 60, maxKeys: 60, maxDepth: 10 }

export function sanitizeValue(
  value: unknown,
  stats: SanitizeStats,
  options: SanitizeOptions = {},
  depth = 0,
  key = ''
): unknown {
  const o = { ...DEFAULTS, ...options }
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value
  if (typeof value === 'string') {
    if (looksBinary(value)) {
      stats.binary++
      return `[binary-looking data omitted · ${value.length} chars]`
    }
    const redacted = redactText(value, stats)
    if (redacted.length > o.maxString) stats.truncated++
    return clip(redacted, o.maxString)
  }
  if (typeof value !== 'object') return String(value)
  if (depth >= o.maxDepth) return '[nested value omitted]'
  if (Array.isArray(value)) {
    const items = value.slice(0, o.maxArray).map((v) => sanitizeValue(v, stats, options, depth + 1, key))
    if (value.length > o.maxArray) {
      stats.truncated++
      items.push(`… ${value.length - o.maxArray} more items`)
    }
    return items
  }
  const out: Record<string, unknown> = {}
  let count = 0
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (count >= o.maxKeys) {
      stats.truncated++
      out['…'] = `${Object.keys(value as object).length - o.maxKeys} more keys`
      break
    }
    count++
    if (HIDDEN_KEY.test(k)) {
      stats.reasoning++
      out[k] = WITHHELD
      continue
    }
    out[k] = sanitizeValue(v, stats, options, depth + 1, k)
  }
  return out
}

/** Sanitises one whole log record. Reasoning-typed records have their payload removed entirely. */
export function sanitizeRecord(record: unknown, options?: SanitizeOptions): { value: unknown; stats: SanitizeStats } {
  const stats = emptyStats()
  if (record && typeof record === 'object' && !Array.isArray(record)) {
    const r = record as Record<string, unknown>
    if (typeof r.type === 'string' && REASONING_TYPE.test(r.type)) {
      stats.reasoning++
      return { value: { ...pick(r, ['type', 'id', 'parentId', 'timestamp']), data: WITHHELD }, stats }
    }
  }
  return { value: sanitizeValue(record, stats, options), stats }
}

function pick(obj: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const k of keys) if (k in obj) out[k] = obj[k]
  return out
}

const HIDDEN_FIELD_IN_TEXT = new RegExp(`("(?:${HIDDEN_KEY.source.slice(1, -1)})"\\s*:\\s*)("(?:[^"\\\\]|\\\\.)*"?|[\\[{][\\s\\S]*)`, 'gi')

/**
 * Text-level counterpart of the key check, for lines that are not valid JSON. A reasoning key whose value is a string
 * loses the string; one whose value is an array or object loses everything after it, because its extent is unknown.
 */
export function withholdHiddenText(text: string, stats?: SanitizeStats): string {
  return text.replace(HIDDEN_FIELD_IN_TEXT, (_m, key: string) => {
    if (stats) stats.reasoning++
    return `${key}"${WITHHELD}"`
  })
}

/** True when the object (at any shallow depth) carries a reasoning field. */
export function hasReasoningFields(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false
  for (const k of Object.keys(data as object)) if (HIDDEN_KEY.test(k)) return true
  return false
}
