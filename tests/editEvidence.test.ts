// Tests for rebuilding a code diff from the arguments recorded in a tool-call record.
import { describe, expect, it } from 'vitest'
import { editFromEvidence, patchToDiff } from '@core/editEvidence'

const record = (args: unknown): string => JSON.stringify({ type: 'tool.execution_start', data: { toolCallId: 'c1', toolName: 'edit', arguments: args } }, null, 2)

describe('editFromEvidence', () => {
  it('shows a replacement as removed and added lines without claiming file positions', () => {
    const edit = editFromEvidence(record({ path: 'src/a.ts', old_str: 'const a = 1\nconst b = 2', new_str: 'const a = 1\nconst b = 3' }), 'src/a.ts', false)
    expect(edit?.how).toBe('replace')
    expect(edit?.lineNumbers).toBe(false)
    const lines = edit?.diff.hunks.flatMap((h) => h.lines) ?? []
    expect(lines.filter((l) => l.type === 'del').map((l) => l.text)).toEqual(['const b = 2'])
    expect(lines.filter((l) => l.type === 'add').map((l) => l.text)).toEqual(['const b = 3'])
  })

  it('shows a created file as additions numbered from 1', () => {
    const edit = editFromEvidence(record({ path: 'src/new.ts', file_text: 'one\ntwo\nthree\n' }), 'src/new.ts', false)
    expect(edit?.how).toBe('create')
    expect(edit?.lineNumbers).toBe(true)
    const lines = edit?.diff.hunks.flatMap((h) => h.lines) ?? []
    expect(lines.map((l) => [l.type, l.newNo])).toEqual([
      ['add', 1],
      ['add', 2],
      ['add', 3]
    ])
  })

  it('accepts arguments recorded as a JSON string', () => {
    const edit = editFromEvidence(record(JSON.stringify({ old_string: 'a', new_string: 'b' })), 'x.ts', false)
    expect(edit?.how).toBe('replace')
  })

  it('marks the diff incomplete when the evidence was shortened', () => {
    expect(editFromEvidence(record({ old_str: 'a', new_str: 'b' }), 'x.ts', true)?.complete).toBe(false)
    expect(editFromEvidence(record({ old_str: 'a', new_str: 'b' }), 'x.ts', false)?.complete).toBe(true)
  })

  it('returns null for records that are not edits, and for text that is not JSON', () => {
    expect(editFromEvidence(record({ command: 'npm test' }), 'x.ts', false)).toBeNull()
    expect(editFromEvidence('{ not json', 'x.ts', false)).toBeNull()
    expect(editFromEvidence('"just a string"', 'x.ts', false)).toBeNull()
  })
})

describe('patchToDiff', () => {
  it('splits a recorded patch into one hunk per file and keeps +/- lines apart from headers', () => {
    const text = ['*** Begin Patch', '*** Update File: src/a.ts', '@@', ' keep', '-old', '+new', '*** Add File: src/b.ts', '+created', '*** End Patch'].join('\n')
    const diff = patchToDiff('src/a.ts', text)
    expect(diff.hunks.map((h) => h.header)).toEqual(['Update File: src/a.ts', 'Add File: src/b.ts'])
    const lines = diff.hunks.flatMap((h) => h.lines)
    expect(lines.map((l) => `${l.type}:${l.text}`)).toEqual(['context:keep', 'del:old', 'add:new', 'add:created'])
  })

  it('does not treat unified-diff file headers as changes', () => {
    const diff = patchToDiff('a.ts', ['diff --git a/a.ts b/a.ts', 'index 1..2 100644', '--- a/a.ts', '+++ b/a.ts', '@@ -1 +1 @@', '-x', '+y'].join('\n'))
    expect(diff.hunks.flatMap((h) => h.lines).map((l) => `${l.type}:${l.text}`)).toEqual(['del:x', 'add:y'])
  })
})
