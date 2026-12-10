// Reads the edit that a recorded tool call asked for out of the sanitised evidence JSON, so the inspector can show it as
// a code diff. Nothing here reads files: the diff is rebuilt from the arguments in the log, which can be shortened.
import { FILE_TEXT_KEYS, NEW_KEYS, OLD_KEYS, PATCH_KEYS } from './classify'
import { makeFileDiff, splitLines } from './diff'
import type { DiffHunk, DiffLine, FileDiff } from './gitTypes'

export interface RecordedEdit {
  how: 'replace' | 'create' | 'patch'
  diff: FileDiff
  /** False when values in the record were shortened, so the diff may be missing lines. */
  complete: boolean
  /** True when line numbers are real positions in the file. The log records text, not offsets: only new files have them. */
  lineNumbers: boolean
}

type Rec = Record<string, unknown>

const isRec = (v: unknown): v is Rec => !!v && typeof v === 'object' && !Array.isArray(v)

function firstString(rec: Rec, keys: readonly string[]): string | undefined {
  for (const key of keys) if (typeof rec[key] === 'string') return rec[key] as string
  return undefined
}

function argumentsOf(json: string): Rec | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    return null
  }
  if (!isRec(parsed)) return null
  const data = isRec(parsed.data) ? parsed.data : parsed
  let args: unknown = data.arguments ?? data.args ?? data.input
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args)
    } catch {
      return null
    }
  }
  return isRec(args) ? args : null
}

const PATCH_SHAPE = /^\*\*\* (Begin|Update|Add|Delete)|^diff --git|^--- |^@@ /m

/** One hunk per file header or `@@` marker. A patch has no file offsets, so lines carry no numbers. */
export function patchToDiff(path: string, text: string): FileDiff {
  const hunks: DiffHunk[] = []
  let current: DiffHunk | null = null
  const open = (header: string): DiffHunk => {
    const hunk: DiffHunk = { header, oldStart: 0, oldLines: 0, newStart: 0, newLines: 0, lines: [] }
    hunks.push(hunk)
    return hunk
  }
  for (const line of text.split(/\r\n|\n/)) {
    if (/^\*\*\* (Begin|End) Patch/.test(line)) continue
    if (/^\*\*\* (Update|Add|Delete) File:|^diff --git /.test(line)) {
      current = open(line.replace(/^\*\*\* /, ''))
      continue
    }
    if (/^@@/.test(line)) {
      if (!current || current.lines.length > 0) current = open(line)
      continue
    }
    if (/^(--- |\+\+\+ |index )/.test(line) && current === null) {
      current = open('patch')
      continue
    }
    if (/^(--- |\+\+\+ |index )/.test(line)) continue
    current ??= open('patch')
    const type: DiffLine['type'] = line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : 'context'
    current.lines.push({ type, text: type === 'context' && line.startsWith(' ') ? line.slice(1) : type === 'context' ? line : line.slice(1) })
  }
  const kept = hunks.filter((h) => h.lines.length > 0)
  return { path, binary: false, truncated: false, hunks: kept, byteLength: text.length }
}

/** The edit described by a tool-call record, or null when the record is not an edit this view understands. */
export function editFromEvidence(json: string, path: string, shortened: boolean): RecordedEdit | null {
  const args = argumentsOf(json)
  if (!args) return null
  const patch = firstString(args, PATCH_KEYS)
  if (patch !== undefined && PATCH_SHAPE.test(patch.slice(0, 2000))) {
    return { how: 'patch', diff: patchToDiff(path, patch), complete: !shortened, lineNumbers: false }
  }
  const oldText = firstString(args, OLD_KEYS)
  const newText = firstString(args, NEW_KEYS)
  if (oldText !== undefined || newText !== undefined) {
    return { how: 'replace', diff: makeFileDiff(path, oldText ?? '', newText ?? ''), complete: !shortened, lineNumbers: false }
  }
  const fileText = firstString(args, FILE_TEXT_KEYS)
  if (fileText !== undefined && splitLines(fileText).length > 0) {
    return { how: 'create', diff: makeFileDiff(path, '', fileText), complete: !shortened, lineNumbers: true }
  }
  return null
}
