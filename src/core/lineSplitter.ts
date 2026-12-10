// Splits a byte stream into JSONL lines while remembering exactly where each line started.
// Lines above `maxLineBytes` are not buffered; only a short head and tail are kept so the importer can name them.

export interface LineEvent {
  /** 1-based line number. */
  line: number
  /** Byte offset of the first byte of the line. */
  offset: number
  /** Byte length of the line, excluding the line terminator. */
  length: number
  /** Line bytes without terminator, or null when the line exceeded the limit. */
  bytes: Uint8Array | null
  /** First bytes of an oversize line. */
  head?: Uint8Array
  /** Last bytes of an oversize line. */
  tail?: Uint8Array
  /** False for the final line when the stream did not end with a newline. */
  terminated: boolean
}

const NL = 0x0a
const CR = 0x0d
export const HEAD_BYTES = 2048
export const TAIL_BYTES = 512

/** Chunks passed to `push` may be reused by the caller afterwards; nothing is retained by reference across calls. */
export class LineSplitter {
  private line = 1
  private lineStart = 0
  private consumed = 0
  private parts: Uint8Array[] = []
  private partBytes = 0
  private skipping = false
  private head: Uint8Array | undefined
  private tail: Uint8Array | undefined

  constructor(
    private readonly maxLineBytes: number,
    private readonly onLine: (event: LineEvent) => void
  ) {}

  get bytesSeen(): number {
    return this.consumed
  }

  get linesSeen(): number {
    return this.line - 1
  }

  push(chunk: Uint8Array): void {
    let pos = 0
    while (pos < chunk.length) {
      const nl = chunk.indexOf(NL, pos)
      if (nl === -1) {
        this.append(chunk.subarray(pos), true)
        this.consumed += chunk.length - pos
        return
      }
      this.append(chunk.subarray(pos, nl), false)
      this.consumed += nl - pos + 1
      this.emit(true)
      pos = nl + 1
    }
  }

  /** Flushes an unterminated final line. */
  end(): void {
    if (this.partBytes > 0 || this.skipping) this.emit(false)
  }

  private append(piece: Uint8Array, retain: boolean): void {
    if (piece.length === 0) return
    if (this.skipping) {
      this.partBytes += piece.length
      this.tail = lastBytes(this.tail, piece, TAIL_BYTES)
      return
    }
    if (this.partBytes + piece.length > this.maxLineBytes) {
      const joined = concat([...this.parts, piece], this.partBytes + piece.length)
      this.head = copyOf(joined, 0, HEAD_BYTES)
      this.tail = copyOf(joined, Math.max(0, joined.length - TAIL_BYTES))
      this.parts = []
      this.skipping = true
      this.partBytes += piece.length
      return
    }
    this.parts.push(retain ? copyOf(piece) : piece)
    this.partBytes += piece.length
  }

  private emit(terminated: boolean): void {
    let length = this.partBytes
    let bytes: Uint8Array | null = null
    let head: Uint8Array | undefined
    let tail: Uint8Array | undefined
    if (this.skipping) {
      head = this.head
      tail = this.tail
    } else {
      bytes = concat(this.parts, this.partBytes)
      if (terminated && bytes.length > 0 && bytes[bytes.length - 1] === CR) {
        bytes = bytes.subarray(0, bytes.length - 1)
        length -= 1
      }
    }
    const event: LineEvent = { line: this.line, offset: this.lineStart, length, bytes, head, tail, terminated }
    this.line += 1
    this.lineStart = this.consumed
    this.parts = []
    this.partBytes = 0
    this.skipping = false
    this.head = undefined
    this.tail = undefined
    this.onLine(event)
  }
}

/**
 * A real copy. `Buffer.prototype.slice` returns a view onto the same memory, so `slice()` is not safe when callers
 * hand over Node buffers that they reuse for the next read.
 */
function copyOf(source: Uint8Array, start = 0, end = source.length): Uint8Array {
  const out = new Uint8Array(Math.max(0, Math.min(end, source.length) - start))
  out.set(source.subarray(start, Math.min(end, source.length)))
  return out
}

function lastBytes(prev: Uint8Array | undefined, piece: Uint8Array, max: number): Uint8Array {
  if (piece.length >= max) return copyOf(piece, piece.length - max)
  if (!prev) return copyOf(piece)
  const joined = new Uint8Array(prev.length + piece.length)
  joined.set(prev, 0)
  joined.set(piece, prev.length)
  return joined.length <= max ? joined : copyOf(joined, joined.length - max)
}

function concat(parts: Uint8Array[], total: number): Uint8Array {
  if (parts.length === 0) return new Uint8Array(0)
  if (parts.length === 1) return parts[0]
  const out = new Uint8Array(total)
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}
