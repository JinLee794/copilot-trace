// Pure helpers for `git diff` output. No Node or DOM imports so the module runs in main, renderer and tests.
import type { DiffHunk, FileDiff } from './gitTypes'

export interface ParsedDiff {
  hunks: DiffHunk[]
  binary: boolean
  /** Explains a diff that has no hunks, e.g. "Mode change only". */
  note?: string
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/
const DEFAULT_MAX_ADDED_LINES = 5000

/** Number of lines in `text`; an unterminated last line counts, like `git diff --numstat`. */
export function countLines(text: string): number {
  if (text === '') return 0
  let count = 0
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) count++
  return text.endsWith('\n') ? count : count + 1
}

/**
 * Parses the output of `git diff` for a single file.
 *
 * Hunk bodies are consumed by the line counts in their header, so body lines such as `--- x` or `+++ x`
 * are never mistaken for file headers. Body text is kept verbatim (including a trailing `\r`).
 * `\ No newline at end of file` markers are dropped.
 */
export function parseUnifiedDiff(text: string): ParsedDiff {
  const rows = text.split('\n')
  if (rows[rows.length - 1] === '') rows.pop()

  const hunks: DiffHunk[] = []
  const seen = { rename: false, copy: false, mode: false, created: false, deleted: false }
  let binary = false

  for (let i = 0; i < rows.length; ) {
    const row = stripCarriageReturn(rows[i])
    const match = HUNK_HEADER.exec(row)
    if (match) {
      const hunk: DiffHunk = {
        header: row,
        oldStart: Number(match[1]),
        oldLines: match[2] === undefined ? 1 : Number(match[2]),
        newStart: Number(match[3]),
        newLines: match[4] === undefined ? 1 : Number(match[4]),
        lines: []
      }
      i = readHunkBody(rows, i + 1, hunk)
      hunks.push(hunk)
      continue
    }
    i++

    if (row === 'GIT binary patch') {
      binary = true
      break
    }
    if (row.startsWith('Binary files ')) binary = true
    else if (row.startsWith('old mode ') || row.startsWith('new mode ')) seen.mode = true
    else if (row.startsWith('new file mode ')) seen.created = true
    else if (row.startsWith('deleted file mode ')) seen.deleted = true
    else if (row.startsWith('rename from ') || row.startsWith('rename to ')) seen.rename = true
    else if (row.startsWith('copy from ') || row.startsWith('copy to ')) seen.copy = true
  }

  if (binary) return { hunks: [], binary: true }
  if (hunks.length > 0) return { hunks, binary: false }
  const note = describeEmptyDiff(seen)
  return note ? { hunks, binary: false, note } : { hunks, binary: false }
}

/** Builds the all-added diff shown for an untracked file. */
export function synthesizeAddedDiff(path: string, text: string, maxLines = DEFAULT_MAX_ADDED_LINES): FileDiff {
  if (text === '') {
    return { path, binary: false, truncated: false, hunks: [], byteLength: 0, note: 'Empty file added' }
  }

  const rows = text.split('\n')
  if (rows[rows.length - 1] === '') rows.pop()
  const shown = rows.slice(0, Math.max(0, maxLines))
  const hunk: DiffHunk = {
    header: `@@ -0,0 +1,${rows.length} @@`,
    oldStart: 0,
    oldLines: 0,
    newStart: 1,
    newLines: rows.length,
    lines: shown.map((line, index) => ({ type: 'add', text: line, newNo: index + 1 }))
  }
  return {
    path,
    binary: false,
    truncated: shown.length < rows.length,
    hunks: [hunk],
    byteLength: new TextEncoder().encode(text).length
  }
}

function readHunkBody(rows: string[], start: number, hunk: DiffHunk): number {
  let oldNo = hunk.oldStart
  let newNo = hunk.newStart
  let oldLeft = hunk.oldLines
  let newLeft = hunk.newLines
  let i = start

  while (i < rows.length) {
    const row = rows[i]
    if (row.startsWith('\\')) {
      i++
      continue
    }
    if (oldLeft <= 0 && newLeft <= 0) break

    // Some configurations (diff.suppressBlankEmpty) print blank context lines without the leading space.
    const marker = row === '' ? ' ' : row[0]
    if (marker === ' ' && oldLeft > 0 && newLeft > 0) {
      hunk.lines.push({ type: 'context', text: row.slice(1), oldNo: oldNo++, newNo: newNo++ })
      oldLeft--
      newLeft--
    } else if (marker === '-' && oldLeft > 0) {
      hunk.lines.push({ type: 'del', text: row.slice(1), oldNo: oldNo++ })
      oldLeft--
    } else if (marker === '+' && newLeft > 0) {
      hunk.lines.push({ type: 'add', text: row.slice(1), newNo: newNo++ })
      newLeft--
    } else {
      break
    }
    i++
  }
  return i
}

function describeEmptyDiff(seen: { rename: boolean; copy: boolean; mode: boolean; created: boolean; deleted: boolean }): string | undefined {
  if (seen.rename) return seen.mode ? 'Renamed with mode change' : 'Renamed without content changes'
  if (seen.copy) return seen.mode ? 'Copied with mode change' : 'Copied without content changes'
  if (seen.mode) return 'Mode change only'
  if (seen.created) return 'Empty file added'
  if (seen.deleted) return 'Empty file deleted'
  return undefined
}

function stripCarriageReturn(row: string): string {
  return row.endsWith('\r') ? row.slice(0, -1) : row
}
