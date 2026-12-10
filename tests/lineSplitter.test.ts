import { describe, expect, it } from 'vitest'
import { HEAD_BYTES, LineSplitter, TAIL_BYTES, type LineEvent } from '@core/lineSplitter'

const enc = new TextEncoder()
const dec = new TextDecoder()

interface Seen {
  line: number
  offset: number
  length: number
  text: string | null
  head?: string
  tail?: string
  terminated: boolean
}

/** Collects events, decoding bytes immediately because a line may be a view onto the caller's chunk. */
function collector(max = 1024): { splitter: LineSplitter; seen: Seen[] } {
  const seen: Seen[] = []
  const splitter = new LineSplitter(max, (e: LineEvent) =>
    seen.push({
      line: e.line,
      offset: e.offset,
      length: e.length,
      text: e.bytes ? dec.decode(e.bytes) : null,
      head: e.head ? dec.decode(e.head) : undefined,
      tail: e.tail ? dec.decode(e.tail) : undefined,
      terminated: e.terminated
    })
  )
  return { splitter, seen }
}

describe('LineSplitter', () => {
  it('splits lines and records byte offsets, including multi-byte characters', () => {
    const { splitter, seen } = collector()
    const text = 'α\nbb\n\nccc'
    splitter.push(enc.encode(text))
    splitter.end()
    expect(seen.map((s) => s.text)).toEqual(['α', 'bb', '', 'ccc'])
    expect(seen.map((s) => s.offset)).toEqual([0, 3, 6, 7])
    expect(seen.map((s) => s.length)).toEqual([2, 2, 0, 3])
    expect(seen.map((s) => s.terminated)).toEqual([true, true, true, false])
    expect(splitter.bytesSeen).toBe(enc.encode(text).length)
  })

  it('gives the same lines however the input is chunked, even one byte at a time', () => {
    const text = '{"a":1}\r\n{"b":"é"}\n\n{"c":3}\n{"d":'
    const whole = collector()
    whole.splitter.push(enc.encode(text))
    whole.splitter.end()
    const bytes = enc.encode(text)
    const split = collector()
    for (const b of bytes) split.splitter.push(Uint8Array.of(b))
    split.splitter.end()
    expect(split.seen).toEqual(whole.seen)
    expect(whole.seen[0].text).toBe('{"a":1}')
  })

  it('strips a CR from CRLF endings but still counts it for the next offset', () => {
    const { splitter, seen } = collector()
    splitter.push(enc.encode('ab\r\ncd\r\n'))
    splitter.end()
    expect(seen.map((s) => [s.text, s.offset, s.length])).toEqual([
      ['ab', 0, 2],
      ['cd', 4, 2]
    ])
  })

  it('flags an unterminated final line', () => {
    const { splitter, seen } = collector()
    splitter.push(enc.encode('{"a":1}\n{"b":'))
    splitter.end()
    expect(seen).toHaveLength(2)
    expect(seen[1]).toMatchObject({ text: '{"b":', terminated: false, line: 2 })
  })

  it('emits nothing for empty input or a trailing newline only', () => {
    const empty = collector()
    empty.splitter.end()
    expect(empty.seen).toEqual([])
    const trailing = collector()
    trailing.splitter.push(enc.encode('x\n'))
    trailing.splitter.end()
    expect(trailing.seen).toHaveLength(1)
  })

  it('does not keep pieces by reference when the caller reuses the same buffer', () => {
    const { splitter, seen } = collector()
    const buffer = Buffer.alloc(32)
    const feed = (text: string): void => {
      buffer.fill(0x58)
      const n = buffer.write(text, 0, 'utf8')
      splitter.push(buffer.subarray(0, n))
    }
    feed('{"a":1}\n{"b":')
    feed('2}\n{"c"')
    feed(':3}\n')
    splitter.end()
    expect(seen.map((s) => s.text)).toEqual(['{"a":1}', '{"b":2}', '{"c":3}'])
  })

  describe('oversize lines', () => {
    const MAX = 64

    it('keeps only a head and a tail and reports the full length', () => {
      const { splitter, seen } = collector(MAX)
      const middle = 'm'.repeat(5000)
      splitter.push(enc.encode(`{"type":"big","data":"${middle}","timestamp":"2026-03-03T10:00:00.000Z"}\n{"ok":1}\n`))
      splitter.end()
      expect(seen).toHaveLength(2)
      const [big, next] = seen
      expect(big.text).toBeNull()
      expect(big.length).toBe(`{"type":"big","data":"${middle}","timestamp":"2026-03-03T10:00:00.000Z"}`.length)
      expect(big.head?.startsWith('{"type":"big"')).toBe(true)
      expect(big.tail?.endsWith('"timestamp":"2026-03-03T10:00:00.000Z"}')).toBe(true)
      expect(big.head!.length).toBeLessThanOrEqual(HEAD_BYTES)
      expect(big.tail!.length).toBeLessThanOrEqual(TAIL_BYTES)
      expect(next).toMatchObject({ text: '{"ok":1}', line: 2, offset: big.length + 1 })
    })

    it('captures the right head and tail when the line crosses many chunks and the buffer is reused', () => {
      const { splitter, seen } = collector(MAX)
      const buffer = Buffer.alloc(40)
      const write = (text: string): void => {
        buffer.fill(0x21)
        const n = buffer.write(text, 0, 'utf8')
        splitter.push(buffer.subarray(0, n))
      }
      write('{"type":"x","toolCall')
      for (let i = 0; i < 30; i++) write('0123456789abcdefghij')
      write('"timestamp":"T"}')
      write('\n{"after":true}\n')
      splitter.end()
      expect(seen).toHaveLength(2)
      expect(seen[0].text).toBeNull()
      expect(seen[0].head?.startsWith('{"type":"x","toolCall0123456789')).toBe(true)
      expect(seen[0].tail?.endsWith('"timestamp":"T"}')).toBe(true)
      expect(seen[0].head).not.toContain('!')
      expect(seen[0].tail).not.toContain('!')
      expect(seen[1].text).toBe('{"after":true}')
    })

    it('reports an unterminated oversize final line', () => {
      const { splitter, seen } = collector(MAX)
      splitter.push(enc.encode(`{"type":"cut","data":"${'z'.repeat(300)}`))
      splitter.end()
      expect(seen).toHaveLength(1)
      expect(seen[0]).toMatchObject({ text: null, terminated: false })
      expect(seen[0].head?.startsWith('{"type":"cut"')).toBe(true)
    })

    it('treats a line exactly at the limit as normal', () => {
      const { splitter, seen } = collector(10)
      splitter.push(enc.encode('0123456789\n01234567890\n'))
      splitter.end()
      expect(seen[0].text).toBe('0123456789')
      expect(seen[1].text).toBeNull()
      expect(seen[1].length).toBe(11)
    })
  })
})
