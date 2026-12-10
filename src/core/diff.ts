// Small line diff (Myers) used for recorded edit arguments and for the fictional demo change set.
import type { DiffHunk, DiffLine, FileDiff } from './gitTypes'

export interface LineOp {
  t: 'eq' | 'add' | 'del'
  text: string
  /** Line number in the old text this operation sits at (next old line for additions). */
  oldNo: number
  /** Line number in the new text this operation sits at (next new line for deletions). */
  newNo: number
}

export function splitLines(text: string): string[] {
  if (text === '') return []
  const lines = text.split(/\r\n|\n/)
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

type Step = 'eq' | 'add' | 'del'

function myers(a: string[], b: string[], maxD: number): Step[] | null {
  const n = a.length
  const m = b.length
  if (n === 0) return new Array<Step>(m).fill('add')
  if (m === 0) return new Array<Step>(n).fill('del')
  const max = Math.min(n + m, maxD)
  const offset = max + 1
  const v = new Int32Array(2 * max + 3)
  const trace: Int32Array[] = []
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice())
    for (let k = -d; k <= d; k += 2) {
      let x: number
      if (k === -d || (k !== d && v[k - 1 + offset] < v[k + 1 + offset])) x = v[k + 1 + offset]
      else x = v[k - 1 + offset] + 1
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) {
        x++
        y++
      }
      v[k + offset] = x
      if (x >= n && y >= m) return backtrack(trace, n, m, offset, d)
    }
  }
  return null
}

function backtrack(trace: Int32Array[], n: number, m: number, offset: number, dFinal: number): Step[] {
  const out: Step[] = []
  let x = n
  let y = m
  for (let d = dFinal; d > 0; d--) {
    const v = trace[d]
    const k = x - y
    const prevK = k === -d || (k !== d && v[k - 1 + offset] < v[k + 1 + offset]) ? k + 1 : k - 1
    const prevX = v[prevK + offset]
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) {
      out.push('eq')
      x--
      y--
    }
    out.push(x === prevX ? 'add' : 'del')
    x = prevX
    y = prevY
  }
  while (x > 0 && y > 0) {
    out.push('eq')
    x--
    y--
  }
  return out.reverse()
}

export interface LineDiff {
  ops: LineOp[]
  add: number
  del: number
  /** True when the input was too different to diff precisely and was treated as a full replacement. */
  approximate: boolean
}

export function diffLines(oldText: string, newText: string, maxD = 1500): LineDiff {
  const a = splitLines(oldText)
  const b = splitLines(newText)
  let prefix = 0
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++
  let suffix = 0
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++
  const midA = a.slice(prefix, a.length - suffix)
  const midB = b.slice(prefix, b.length - suffix)
  let mid = myers(midA, midB, maxD)
  let approximate = false
  if (!mid) {
    approximate = true
    mid = [...new Array<Step>(midA.length).fill('del'), ...new Array<Step>(midB.length).fill('add')]
  }
  const steps: Step[] = [...new Array<Step>(prefix).fill('eq'), ...mid, ...new Array<Step>(suffix).fill('eq')]
  const ops: LineOp[] = []
  let ai = 0
  let bi = 0
  let add = 0
  let del = 0
  for (const s of steps) {
    if (s === 'eq') {
      ops.push({ t: 'eq', text: a[ai], oldNo: ai + 1, newNo: bi + 1 })
      ai++
      bi++
    } else if (s === 'del') {
      ops.push({ t: 'del', text: a[ai], oldNo: ai + 1, newNo: bi + 1 })
      ai++
      del++
    } else {
      ops.push({ t: 'add', text: b[bi], oldNo: ai + 1, newNo: bi + 1 })
      bi++
      add++
    }
  }
  return { ops, add, del, approximate }
}

/** Line counts only. Uses a small edit-distance budget; very different texts count as a full replacement. */
export function diffStats(oldText: string, newText: string, maxD = 400): { add: number; del: number } {
  const { add, del } = diffLines(oldText, newText, maxD)
  return { add, del }
}

export function toHunks(ops: LineOp[], context = 3): DiffHunk[] {
  const hunks: DiffHunk[] = []
  const n = ops.length
  let i = 0
  while (i < n) {
    while (i < n && ops[i].t === 'eq') i++
    if (i >= n) break
    const start = Math.max(0, i - context)
    let lastChange = i
    let j = i
    while (j < n) {
      if (ops[j].t !== 'eq') lastChange = j
      else if (j - lastChange > 2 * context) break
      j++
    }
    const end = Math.min(n, lastChange + context + 1)
    hunks.push(buildHunk(ops.slice(start, end)))
    i = end
  }
  return hunks
}

function buildHunk(slice: LineOp[]): DiffHunk {
  let oldLines = 0
  let newLines = 0
  const lines: DiffLine[] = slice.map((op) => {
    if (op.t === 'eq') {
      oldLines++
      newLines++
      return { type: 'context', text: op.text, oldNo: op.oldNo, newNo: op.newNo }
    }
    if (op.t === 'del') {
      oldLines++
      return { type: 'del', text: op.text, oldNo: op.oldNo }
    }
    newLines++
    return { type: 'add', text: op.text, newNo: op.newNo }
  })
  const first = slice[0]
  const oldStart = oldLines === 0 ? first.oldNo - 1 : first.oldNo
  const newStart = newLines === 0 ? first.newNo - 1 : first.newNo
  return {
    header: `@@ -${oldStart}${oldLines === 1 ? '' : `,${oldLines}`} +${newStart}${newLines === 1 ? '' : `,${newLines}`} @@`,
    oldStart,
    oldLines,
    newStart,
    newLines,
    lines
  }
}

export function makeFileDiff(path: string, oldText: string, newText: string, context = 3): FileDiff {
  const { ops, approximate } = diffLines(oldText, newText)
  const hunks = toHunks(ops, context)
  const byteLength = hunks.reduce((sum, h) => sum + h.lines.reduce((s, l) => s + l.text.length + 1, 0), 0)
  return {
    path,
    binary: false,
    truncated: false,
    hunks,
    byteLength,
    note: approximate ? 'Large change: shown as a full replacement.' : undefined
  }
}
