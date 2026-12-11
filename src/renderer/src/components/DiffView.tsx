import { memo, useEffect, useMemo, type CSSProperties, type ReactElement } from 'react'
import type { DiffLine, FileDiff } from '@core/gitTypes'
import { lineMarkKey, lineOnSide, type PrLineMark } from '@core/prFeedback'
import { LineMarkButton } from '../pr/parts'
import { useVirtual } from './hooks'

const ROW = 20

type Row = { kind: 'hunk'; text: string } | { kind: 'line'; line: DiffLine }

function flatten(diff: FileDiff): Row[] {
  const rows: Row[] = []
  for (const hunk of diff.hunks) {
    if (hunk.header) rows.push({ kind: 'hunk', text: hunk.header })
    for (const line of hunk.lines) rows.push({ kind: 'line', line })
  }
  return rows
}

/** Review threads pinned to this row. A context line exists on both sides, so a thread on either side can land here. */
function marksOn(line: DiffLine, marks: ReadonlyMap<string, PrLineMark>): PrLineMark | undefined {
  const head = line.type !== 'del' && line.newNo !== undefined ? marks.get(lineMarkKey('RIGHT', line.newNo)) : undefined
  const base = line.type !== 'add' && line.oldNo !== undefined ? marks.get(lineMarkKey('LEFT', line.oldNo)) : undefined
  if (head && base) {
    return {
      ...head,
      threads: [...head.threads, ...base.threads],
      open: head.open + base.open,
      resolved: head.resolved + base.resolved,
      copilot: head.copilot + base.copilot,
      bot: head.bot + base.bot,
      human: head.human + base.human,
      unknown: head.unknown + base.unknown
    }
  }
  return head ?? base
}

const MARK = { add: '+', del: '−', context: ' ' } as const

interface Props {
  diff: FileDiff
  /** False when the line numbers would be invented, as for a snippet recorded without its position in the file. */
  lineNumbers?: boolean
  /** Fill the parent (a full panel) rather than size to the content up to a limit. */
  fill?: boolean
  label?: string
  /** Row to scroll to when the diff changes. */
  focusRow?: number
  /** Scrolls to `focusRow` again when this changes, so choosing the same line twice still brings it back. */
  focusNonce?: number
  /** Pull request review threads pinned to lines of this diff, keyed by `lineMarkKey`. Their presence adds a gutter. */
  marks?: ReadonlyMap<string, PrLineMark>
  onMark?: (mark: PrLineMark) => void
  /** A line to highlight, such as the one a selected review thread is pinned to. */
  focusLine?: { side: 'LEFT' | 'RIGHT'; line: number } | null
}

/**
 * A read-only unified diff. Every line is rendered as inert text; only the rows near the viewport are mounted, so a
 * file with thousands of changed lines opens as quickly as one with ten.
 */
export const DiffView = memo(function DiffView({ diff, lineNumbers = true, fill = false, label = 'Code changes', focusRow, focusNonce, marks, onMark, focusLine }: Props): ReactElement {
  const rows = useMemo(() => flatten(diff), [diff])
  const virtual = useVirtual(rows.length, ROW, 12)
  const { reveal } = virtual

  useEffect(() => {
    if (focusRow !== undefined) reveal(focusRow, true)
  }, [focusRow, focusNonce, diff, reveal])

  if (diff.binary) return <p className="diff-note">Binary file. No text changes to show.</p>
  if (rows.length === 0) return <p className="diff-note">{diff.note ?? 'No text changes.'}</p>

  const visible = rows.slice(virtual.start, virtual.end)
  return (
    <div className={fill ? 'diff diff-fill' : 'diff'}>
      <div className="diff-scroll" ref={virtual.ref} onScroll={virtual.onScroll} role="region" aria-label={label} tabIndex={0}>
        <div className="diff-spacer" style={{ height: virtual.total }}>
          {visible.map((row, i) => {
            const index = virtual.start + i
            const style = { top: index * ROW } as CSSProperties
            if (row.kind === 'hunk') {
              return (
                <div key={index} className="diff-row diff-hunk" style={style}>
                  {marks && <span className="diff-gutter" aria-hidden="true" />}
                  <span className="diff-text">{row.text}</span>
                </div>
              )
            }
            const { line } = row
            const mark = marks ? marksOn(line, marks) : undefined
            const focused = focusLine ? lineOnSide(line, focusLine.side, focusLine.line) : false
            return (
              <div key={index} className={`diff-row diff-${line.type}`} style={style} data-focus={focused ? '' : undefined}>
                {marks && <span className="diff-gutter">{mark && <LineMarkButton mark={mark} selected={focused} onOpen={(m) => onMark?.(m)} />}</span>}
                {lineNumbers && (
                  <>
                    <span className="diff-no" aria-hidden="true">
                      {line.oldNo ?? ''}
                    </span>
                    <span className="diff-no" aria-hidden="true">
                      {line.newNo ?? ''}
                    </span>
                  </>
                )}
                <span className="diff-mark" aria-label={line.type === 'add' ? 'added' : line.type === 'del' ? 'removed' : undefined}>
                  {MARK[line.type]}
                </span>
                <span className="diff-text">{line.text}</span>
              </div>
            )
          })}
        </div>
      </div>
      {(diff.truncated || diff.note) && <p className="diff-note">{diff.note ?? 'Large diff. Only the first part is shown.'}</p>}
    </div>
  )
})
