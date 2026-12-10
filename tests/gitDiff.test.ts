import { describe, it, expect } from 'vitest'
import type { DiffLine } from '../src/core/gitTypes'
import { countLines, parseUnifiedDiff, synthesizeAddedDiff } from '../src/core/gitDiff'

const SIGN: Record<DiffLine['type'], string> = { context: ' ', add: '+', del: '-' }

/** One compact string per line: sign, text and `@oldNo,newNo`. */
function show(lines: DiffLine[]): string[] {
  return lines.map((line) => `${SIGN[line.type]}${line.text} @${line.oldNo ?? '_'},${line.newNo ?? '_'}`)
}

const diffText = (...rows: string[]): string => rows.join('\n') + '\n'

describe('parseUnifiedDiff', () => {
  it('parses several hunks with old and new line numbers', () => {
    const parsed = parseUnifiedDiff(
      diffText(
        'diff --git a/src/app.ts b/src/app.ts',
        'index 1111111..2222222 100644',
        '--- a/src/app.ts',
        '+++ b/src/app.ts',
        '@@ -2,7 +2,7 @@ function alpha() {',
        ' two',
        ' three',
        ' four',
        '-five',
        '+FIVE',
        ' six',
        ' seven',
        ' eight',
        '@@ -20,4 +20,5 @@ function beta() {',
        ' twenty',
        ' twenty-one',
        '+inserted',
        ' twenty-two',
        ' twenty-three'
      )
    )

    expect(parsed.binary).toBe(false)
    expect(parsed.note).toBeUndefined()
    expect(parsed.hunks).toHaveLength(2)

    const [first, second] = parsed.hunks
    expect(first).toMatchObject({ header: '@@ -2,7 +2,7 @@ function alpha() {', oldStart: 2, oldLines: 7, newStart: 2, newLines: 7 })
    expect(show(first.lines)).toEqual([
      ' two @2,2',
      ' three @3,3',
      ' four @4,4',
      '-five @5,_',
      '+FIVE @_,5',
      ' six @6,6',
      ' seven @7,7',
      ' eight @8,8'
    ])
    expect(second).toMatchObject({ header: '@@ -20,4 +20,5 @@ function beta() {', oldStart: 20, oldLines: 4, newStart: 20, newLines: 5 })
    expect(show(second.lines)).toEqual([
      ' twenty @20,20',
      ' twenty-one @21,21',
      '+inserted @_,22',
      ' twenty-two @22,23',
      ' twenty-three @23,24'
    ])
  })

  it('drops "\\ No newline at end of file" markers without disturbing the numbering', () => {
    const parsed = parseUnifiedDiff(
      diffText(
        'diff --git a/a.txt b/a.txt',
        'index 1111111..2222222 100644',
        '--- a/a.txt',
        '+++ b/a.txt',
        '@@ -1,2 +1,2 @@',
        ' keep',
        '-old',
        '\\ No newline at end of file',
        '+new',
        '\\ No newline at end of file'
      )
    )

    expect(parsed.hunks).toHaveLength(1)
    expect(show(parsed.hunks[0].lines)).toEqual([' keep @1,1', '-old @2,_', '+new @_,2'])
  })

  it('reads a marker that follows the last line of a hunk before the next hunk', () => {
    const parsed = parseUnifiedDiff(diffText('@@ -1 +1 @@', '-a', '+b', '\\ No newline at end of file', '@@ -5 +5 @@', '-c', '+d'))

    expect(parsed.hunks.map((hunk) => show(hunk.lines))).toEqual([
      ['-a @1,_', '+b @_,1'],
      ['-c @5,_', '+d @_,5']
    ])
  })

  it('flags "Binary files ... differ" without hunks', () => {
    const parsed = parseUnifiedDiff(
      diffText('diff --git a/logo.png b/logo.png', 'index 1111111..2222222 100644', 'Binary files a/logo.png and b/logo.png differ')
    )

    expect(parsed).toEqual({ hunks: [], binary: true })
  })

  it('flags a "GIT binary patch" and ignores its payload', () => {
    const parsed = parseUnifiedDiff(
      diffText(
        'diff --git a/logo.png b/logo.png',
        'index 1111111..2222222 100644',
        'GIT binary patch',
        'literal 12',
        'Tc${NkWMyDvWMOn=1poj5AA1dB',
        '',
        'literal 0',
        'HcmV?d00001'
      )
    )

    expect(parsed).toEqual({ hunks: [], binary: true })
  })

  it('explains a rename without content changes', () => {
    const parsed = parseUnifiedDiff(
      diffText('diff --git a/old.ts b/new.ts', 'similarity index 100%', 'rename from old.ts', 'rename to new.ts')
    )

    expect(parsed).toEqual({ hunks: [], binary: false, note: 'Renamed without content changes' })
  })

  it('does not add a note to a rename that also changes content', () => {
    const parsed = parseUnifiedDiff(
      diffText(
        'diff --git a/old.ts b/new.ts',
        'similarity index 90%',
        'rename from old.ts',
        'rename to new.ts',
        'index 1111111..2222222 100644',
        '--- a/old.ts',
        '+++ b/new.ts',
        '@@ -1,2 +1,2 @@',
        ' same',
        '-before',
        '+after'
      )
    )

    expect(parsed.note).toBeUndefined()
    expect(parsed.hunks).toHaveLength(1)
  })

  it('explains a mode change with no hunks', () => {
    const parsed = parseUnifiedDiff(diffText('diff --git a/run.sh b/run.sh', 'old mode 100644', 'new mode 100755'))

    expect(parsed).toEqual({ hunks: [], binary: false, note: 'Mode change only' })
  })

  it('explains an empty file that was added or deleted', () => {
    expect(
      parseUnifiedDiff(diffText('diff --git a/empty.txt b/empty.txt', 'new file mode 100644', 'index 0000000..e69de29')).note
    ).toBe('Empty file added')
    expect(
      parseUnifiedDiff(diffText('diff --git a/empty.txt b/empty.txt', 'deleted file mode 100644', 'index e69de29..0000000')).note
    ).toBe('Empty file deleted')
  })

  it('accepts hunk headers without counts', () => {
    const parsed = parseUnifiedDiff(diffText('@@ -1 +1 @@', '-a', '+b', '@@ -0,0 +1 @@', '+only', '@@ -7 +6,0 @@', '-gone'))

    expect(parsed.hunks.map(({ oldStart, oldLines, newStart, newLines }) => [oldStart, oldLines, newStart, newLines])).toEqual([
      [1, 1, 1, 1],
      [0, 0, 1, 1],
      [7, 1, 6, 0]
    ])
    expect(show(parsed.hunks[1].lines)).toEqual(['+only @_,1'])
    expect(show(parsed.hunks[2].lines)).toEqual(['-gone @7,_'])
  })

  it('numbers an added file from line 1 and a deleted file from its first old line', () => {
    const added = parseUnifiedDiff(
      diffText('diff --git a/n.txt b/n.txt', 'new file mode 100644', 'index 0000000..1111111', '--- /dev/null', '+++ b/n.txt', '@@ -0,0 +1,2 @@', '+one', '+two')
    )
    const deleted = parseUnifiedDiff(
      diffText('diff --git a/n.txt b/n.txt', 'deleted file mode 100644', 'index 1111111..0000000', '--- a/n.txt', '+++ /dev/null', '@@ -1,2 +0,0 @@', '-one', '-two')
    )

    expect(added.hunks[0]).toMatchObject({ oldStart: 0, oldLines: 0, newStart: 1, newLines: 2 })
    expect(show(added.hunks[0].lines)).toEqual(['+one @_,1', '+two @_,2'])
    expect(show(deleted.hunks[0].lines)).toEqual(['-one @1,_', '-two @2,_'])
  })

  it('keeps carriage returns in CRLF content', () => {
    const parsed = parseUnifiedDiff(diffText('--- a/w.txt', '+++ b/w.txt', '@@ -1,2 +1,2 @@', ' same\r', '-old\r', '+new\r'))

    expect(show(parsed.hunks[0].lines)).toEqual([' same\r @1,1', '-old\r @2,_', '+new\r @_,2'])
  })

  it('tolerates CRLF line endings on the structural lines', () => {
    const parsed = parseUnifiedDiff('diff --git a/w.txt b/w.txt\r\n--- a/w.txt\r\n+++ b/w.txt\r\n@@ -1 +1 @@ title\r\n-a\r\n+b\r\n')

    expect(parsed.hunks).toHaveLength(1)
    expect(parsed.hunks[0].header).toBe('@@ -1 +1 @@ title')
    expect(show(parsed.hunks[0].lines)).toEqual(['-a\r @1,_', '+b\r @_,1'])
  })

  it('does not mistake body lines that look like file headers', () => {
    const parsed = parseUnifiedDiff(
      diffText('--- a/t.md', '+++ b/t.md', '@@ -1,3 +1,3 @@', ' above', '--- not a header', '+++ not a header either', ' below')
    )

    expect(parsed.hunks).toHaveLength(1)
    expect(parsed.hunks[0].lines).toEqual([
      { type: 'context', text: 'above', oldNo: 1, newNo: 1 },
      { type: 'del', text: '-- not a header', oldNo: 2 },
      { type: 'add', text: '++ not a header either', newNo: 2 },
      { type: 'context', text: 'below', oldNo: 3, newNo: 3 }
    ])
  })

  it('does not mistake body lines that look like hunk headers', () => {
    const parsed = parseUnifiedDiff(diffText('@@ -1,2 +1,2 @@', ' keep', '-@@ -9 +9 @@', '+@@ -8 +8 @@'))

    expect(parsed.hunks).toHaveLength(1)
    expect(show(parsed.hunks[0].lines)).toEqual([' keep @1,1', '-@@ -9 +9 @@ @2,_', '+@@ -8 +8 @@ @_,2'])
  })

  it('treats a blank row inside a hunk as an empty context line', () => {
    const parsed = parseUnifiedDiff('@@ -1,3 +1,3 @@\n a\n\n-b\n+c\n')

    expect(parsed.hunks[0].lines).toEqual([
      { type: 'context', text: 'a', oldNo: 1, newNo: 1 },
      { type: 'context', text: '', oldNo: 2, newNo: 2 },
      { type: 'del', text: 'b', oldNo: 3 },
      { type: 'add', text: 'c', newNo: 3 }
    ])
  })

  it('returns the lines it has when a hunk is cut short', () => {
    const parsed = parseUnifiedDiff('@@ -1,10 +1,10 @@\n a\n-b\n+c\n')

    expect(parsed.hunks).toHaveLength(1)
    expect(parsed.hunks[0]).toMatchObject({ oldLines: 10, newLines: 10 })
    expect(show(parsed.hunks[0].lines)).toEqual([' a @1,1', '-b @2,_', '+c @_,2'])
  })

  it('returns nothing for empty output', () => {
    expect(parseUnifiedDiff('')).toEqual({ hunks: [], binary: false })
  })
})

describe('synthesizeAddedDiff', () => {
  it('builds one all-added hunk numbered from line 1', () => {
    const diff = synthesizeAddedDiff('notes/todo.txt', 'one\ntwo\n')

    expect(diff).toMatchObject({ path: 'notes/todo.txt', binary: false, truncated: false, byteLength: 8 })
    expect(diff.oldPath).toBeUndefined()
    expect(diff.hunks).toHaveLength(1)
    expect(diff.hunks[0]).toMatchObject({ header: '@@ -0,0 +1,2 @@', oldStart: 0, oldLines: 0, newStart: 1, newLines: 2 })
    expect(show(diff.hunks[0].lines)).toEqual(['+one @_,1', '+two @_,2'])
  })

  it('treats a missing final newline and a blank line as lines of their own', () => {
    expect(show(synthesizeAddedDiff('a', 'one\ntwo').hunks[0].lines)).toEqual(['+one @_,1', '+two @_,2'])
    expect(show(synthesizeAddedDiff('a', 'one\n\nthree\n').hunks[0].lines)).toEqual(['+one @_,1', '+ @_,2', '+three @_,3'])
    expect(show(synthesizeAddedDiff('a', '\n').hunks[0].lines)).toEqual(['+ @_,1'])
  })

  it('keeps carriage returns and counts bytes rather than characters', () => {
    const diff = synthesizeAddedDiff('a', 'caf\u00e9\r\n')

    expect(show(diff.hunks[0].lines)).toEqual(['+caf\u00e9\r @_,1'])
    expect(diff.byteLength).toBe(7)
  })

  it('explains an empty file', () => {
    expect(synthesizeAddedDiff('empty.txt', '')).toEqual({
      path: 'empty.txt',
      binary: false,
      truncated: false,
      hunks: [],
      byteLength: 0,
      note: 'Empty file added'
    })
  })

  it('caps the number of lines but still reports the real size in the header', () => {
    const diff = synthesizeAddedDiff('big.txt', 'a\nb\nc\nd\ne\n', 2)

    expect(diff.truncated).toBe(true)
    expect(diff.hunks[0]).toMatchObject({ header: '@@ -0,0 +1,5 @@', newLines: 5 })
    expect(show(diff.hunks[0].lines)).toEqual(['+a @_,1', '+b @_,2'])
  })
})

describe('countLines', () => {
  it.each([
    ['', 0],
    ['a', 1],
    ['a\n', 1],
    ['a\nb', 2],
    ['a\nb\n', 2],
    ['\n', 1],
    ['a\n\n', 2],
    ['a\r\nb\r\n', 2]
  ])('counts %j as %i', (text, expected) => {
    expect(countLines(text)).toBe(expected)
  })
})
