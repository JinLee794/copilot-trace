import { memo, useEffect, useMemo, type CSSProperties, type ReactElement } from 'react'
import type { DiffLine, FileDiff } from '@core/gitTypes'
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
}

/**
 * A read-only unified diff. Every line is rendered as inert text; only the rows near the viewport are mounted, so a
 * file with thousands of changed lines opens as quickly as one with ten.
 */
export const DiffView = memo(function DiffView({ diff, lineNumbers = true, fill = false, label = 'Code changes', focusRow }: Props): ReactElement {
  const rows = useMemo(() => flatten(diff), [diff])
  const virtual = useVirtual(rows.length, ROW, 12)
  const { reveal } = virtual

  useEffect(() => {
    if (focusRow !== undefined) reveal(focusRow)
  }, [focusRow, diff, reveal])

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
                  <span className="diff-text">{row.text}</span>
                </div>
              )
            }
            const { line } = row
            return (
              <div key={index} className={`diff-row diff-${line.type}`} style={style}>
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
