// Framing for the coordination socket between TRACE canvas providers of one OS user. A frame is two 32-bit lengths, a
// JSON header and an optional binary body, so a parsed session crosses as raw bytes rather than as escaped JSON text.

export const MAX_HEADER_BYTES = 64 * 1024
export const MAX_BODY_BYTES = 768 * 1024 * 1024

export interface Frame {
  header: Record<string, unknown>
  body: Buffer | null
}

export class FrameError extends Error {}

/** The buffers to write for one frame; the body is passed through without copying. */
export function encodeFrame(header: Record<string, unknown>, body?: Uint8Array): Buffer[] {
  const json = Buffer.from(JSON.stringify(header), 'utf8')
  if (json.length > MAX_HEADER_BYTES) throw new FrameError('Frame header too large.')
  const bodyLength = body?.byteLength ?? 0
  if (bodyLength > MAX_BODY_BYTES) throw new FrameError('Frame body too large.')
  const lengths = Buffer.alloc(8)
  lengths.writeUInt32BE(json.length, 0)
  lengths.writeUInt32BE(bodyLength, 4)
  const parts: Buffer[] = [lengths, json]
  if (body && bodyLength > 0) parts.push(Buffer.from(body.buffer, body.byteOffset, bodyLength))
  return parts
}

/** Collects stream chunks and returns whole frames. Throws on a frame over the limits, after which it is unusable. */
export class FrameReader {
  private chunks: Buffer[] = []
  private buffered = 0
  private need: { header: number; body: number } | null = null

  push(chunk: Buffer): Frame[] {
    this.chunks.push(chunk)
    this.buffered += chunk.length
    const frames: Frame[] = []
    for (;;) {
      if (!this.need) {
        if (this.buffered < 8) break
        const lengths = this.take(8)
        const header = lengths.readUInt32BE(0)
        const body = lengths.readUInt32BE(4)
        if (header === 0 || header > MAX_HEADER_BYTES || body > MAX_BODY_BYTES) throw new FrameError('Frame over the size limits.')
        this.need = { header, body }
      }
      const { header, body } = this.need
      if (this.buffered < header + body) break
      this.need = null
      let parsed: unknown
      try {
        parsed = JSON.parse(this.take(header).toString('utf8'))
      } catch {
        throw new FrameError('Frame header is not JSON.')
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new FrameError('Frame header is not an object.')
      frames.push({ header: parsed as Record<string, unknown>, body: body > 0 ? this.take(body) : null })
    }
    return frames
  }

  private take(n: number): Buffer {
    const first = this.chunks[0]
    let out: Buffer
    if (first.length >= n) {
      out = first.subarray(0, n)
      if (first.length === n) this.chunks.shift()
      else this.chunks[0] = first.subarray(n)
    } else {
      out = Buffer.allocUnsafe(n)
      let at = 0
      while (at < n) {
        const chunk = this.chunks[0]
        const used = Math.min(chunk.length, n - at)
        chunk.copy(out, at, 0, used)
        at += used
        if (used === chunk.length) this.chunks.shift()
        else this.chunks[0] = chunk.subarray(used)
      }
    }
    this.buffered -= n
    return out
  }
}
