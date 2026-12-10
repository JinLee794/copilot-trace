// Left column of the Process view: the files Copilot touched, and the same steps as a plain list.
import { useEffect, useMemo, useState, type KeyboardEvent, type ReactElement } from 'react'
import { formatDuration, formatOffset, plural } from '@core/format'
import { isQuestion } from '@core/playback'
import { defaultExpanded, flattenTree, type TreeRow } from '@core/tree'
import { selectFirstTouch } from '../actions'
import type { Derived } from '../derived'
import { stepLabel } from '../labels'
import { seekPos } from '../playhead'
import { setState, useTrace, type LeftTab } from '../store'
import { ExtBadge, Glyph, kindGlyph } from './glyphs'
import { useVirtual } from './hooks'

const TREE_ROW = 30
const EVENT_ROW = 34
const WIDE_ROW = 48

const TABS: ReadonlyArray<{ id: LeftTab; label: string }> = [
  { id: 'files', label: 'Files' },
  { id: 'events', label: 'Events' }
]

export function LeftPanel({ derived }: { derived: Derived }): ReactElement {
  const tab = useTrace((s) => s.leftTab)

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    e.preventDefault()
    const next = TABS[(TABS.findIndex((t) => t.id === tab) + (e.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length]
    setState({ leftTab: next.id })
    document.getElementById(`left-tab-${next.id}`)?.focus()
  }

  return (
    <section className="panel left-panel" aria-label="Workspace">
      <div className="panel-head">
        <div className="mini-tabs" role="tablist" aria-label="Left panel" onKeyDown={onKeyDown}>
          {TABS.map((t) => (
            <button
              key={t.id}
              id={`left-tab-${t.id}`}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              aria-controls="left-tabpanel"
              tabIndex={tab === t.id ? 0 : -1}
              onClick={() => setState({ leftTab: t.id })}
            >
              {t.label}
            </button>
          ))}
        </div>
        <span className="panel-meta">{tab === 'files' ? plural(countFiles(derived.tree), 'file') : plural(derived.order.length, 'step')}</span>
      </div>
      <div id="left-tabpanel" role="tabpanel" aria-labelledby={`left-tab-${tab}`} className="left-body">
        {tab === 'files' ? <FileTree derived={derived} /> : <EventList derived={derived} />}
      </div>
    </section>
  )
}

function countFiles(nodes: Derived['tree']): number {
  let n = 0
  for (const node of nodes) n += node.kind === 'file' ? 1 : countFiles(node.children)
  return n
}

function parentIndex(rows: TreeRow[], at: number): number {
  const depth = rows[at].depth
  for (let i = at - 1; i >= 0; i--) if (rows[i].depth < depth) return i
  return at
}

function FileTree({ derived }: { derived: Derived }): ReactElement {
  const step = useTrace((s) => (s.selected === null ? null : (derived.steps[s.selected] ?? null)))
  const [open, setOpen] = useState(() => ({ tree: derived.tree, ids: defaultExpanded(derived.tree) }))
  let ids = open.ids
  if (open.tree !== derived.tree) {
    ids = defaultExpanded(derived.tree)
    setOpen({ tree: derived.tree, ids })
  }
  const rows = useMemo(() => flattenTree(derived.tree, ids), [derived.tree, ids])
  const virtual = useVirtual(rows.length, TREE_ROW)
  const { reveal } = virtual
  const [active, setActive] = useState(0)
  const cursor = Math.min(active, Math.max(0, rows.length - 1))
  const currentPath = step ? (step.primaryPath ?? step.paths[0]) : undefined

  useEffect(() => {
    if (!currentPath) return
    const at = rows.findIndex((r) => r.node.kind === 'file' && r.node.path === currentPath)
    if (at >= 0) {
      setActive(at)
      reveal(at)
    }
  }, [currentPath, rows, reveal])

  const toggle = (id: string): void =>
    setOpen((o) => {
      const next = new Set(o.ids)
      if (!next.delete(id)) next.add(id)
      return { tree: o.tree, ids: next }
    })

  const activate = (row: TreeRow): void => {
    if (row.node.kind === 'dir') toggle(row.node.id)
    else selectFirstTouch(row.node.path)
  }

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    const row = rows[cursor]
    if (!row || e.altKey || e.ctrlKey || e.metaKey) return
    let next = cursor
    switch (e.key) {
      case 'ArrowDown':
        next = Math.min(rows.length - 1, cursor + 1)
        break
      case 'ArrowUp':
        next = Math.max(0, cursor - 1)
        break
      case 'Home':
        next = 0
        break
      case 'End':
        next = rows.length - 1
        break
      case 'ArrowRight':
        if (row.node.kind === 'dir') {
          if (!row.expanded) toggle(row.node.id)
          else next = Math.min(rows.length - 1, cursor + 1)
        }
        break
      case 'ArrowLeft':
        if (row.node.kind === 'dir' && row.expanded) toggle(row.node.id)
        else next = parentIndex(rows, cursor)
        break
      case 'Enter':
      case ' ':
        activate(row)
        break
      default:
        return
    }
    e.preventDefault()
    if (next !== cursor) {
      setActive(next)
      reveal(next)
    }
  }

  if (rows.length === 0) {
    return <p className="empty-note">No file paths were recorded in this session. Reads and edits that name a file appear here.</p>
  }

  const visible = rows.slice(virtual.start, virtual.end)
  return (
    <>
      <div
        className="tree"
        ref={virtual.ref}
        onScroll={virtual.onScroll}
        role="tree"
        aria-label="Files Copilot touched"
        aria-activedescendant={`tree-${cursor}`}
        tabIndex={0}
        onKeyDown={onKeyDown}
      >
        <div className="virtual-spacer" style={{ height: virtual.total }}>
          {visible.map((row, i) => {
            const index = virtual.start + i
            const { node } = row
            const isCurrent = node.kind === 'file' && node.path === currentPath
            return (
              <div
                key={node.id}
                id={`tree-${index}`}
                className="tree-row"
                role="treeitem"
                aria-level={row.depth + 1}
                aria-expanded={node.kind === 'dir' ? row.expanded : undefined}
                aria-selected={isCurrent}
                aria-label={treeLabel(node)}
                data-kind={node.kind}
                data-active={index === cursor ? '' : undefined}
                data-current={isCurrent ? '' : undefined}
                style={{ top: index * TREE_ROW, paddingLeft: 10 + row.depth * 14 }}
                onClick={() => {
                  setActive(index)
                  activate(row)
                }}
              >
                {node.kind === 'dir' ? (
                  <span className="tree-caret" data-open={row.expanded ? '' : undefined}>
                    <Glyph name="right" size={12} />
                  </span>
                ) : (
                  <ExtBadge ext={node.ext} />
                )}
                {node.kind === 'dir' && <Glyph name="folder" size={14} />}
                <span className="tree-name" title={node.path}>
                  {node.name}
                </span>
                <span className="tree-counts" aria-hidden="true">
                  {node.failures > 0 && <span className="count count-failed">{node.failures}</span>}
                  {node.edits > 0 && <span className="count count-edit">{node.edits}</span>}
                  {node.reads > 0 && <span className="count count-read">{node.reads}</span>}
                </span>
              </div>
            )
          })}
        </div>
      </div>
      <p className="legend" aria-hidden="true">
        <span className="count count-read">reads</span>
        <span className="count count-edit">edits</span>
        <span className="count count-failed">failed</span>
      </p>
    </>
  )
}

function treeLabel(node: TreeRow['node']): string {
  const parts = [node.name]
  if (node.edits > 0) parts.push(plural(node.edits, 'edit'))
  if (node.reads > 0) parts.push(plural(node.reads, 'read'))
  if (node.failures > 0) parts.push(`${node.failures} failed`)
  return parts.join(', ')
}

/** Every visible step in replay order. Selecting a row moves the playhead, so the list and the scene never disagree. */
export function EventList({ derived, wide = false }: { derived: Derived; wide?: boolean }): ReactElement {
  const pos = useTrace((s) => s.pos)
  const rowHeight = wide ? WIDE_ROW : EVENT_ROW
  const virtual = useVirtual(derived.order.length, rowHeight)
  const { reveal } = virtual

  useEffect(() => {
    reveal(pos)
  }, [pos, reveal])

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    const last = derived.order.length - 1
    let next = pos
    switch (e.key) {
      case 'ArrowDown':
        next = Math.min(last, pos + 1)
        break
      case 'ArrowUp':
        next = Math.max(0, pos - 1)
        break
      case 'PageDown':
        next = Math.min(last, pos + 8)
        break
      case 'PageUp':
        next = Math.max(0, pos - 8)
        break
      case 'Home':
        next = 0
        break
      case 'End':
        next = last
        break
      default:
        return
    }
    e.preventDefault()
    if (next !== pos) seekPos(next)
  }

  if (derived.order.length === 0) return <p className="empty-note">No steps to list. Check the filters above.</p>

  const visible = []
  for (let p = virtual.start; p < virtual.end; p++) visible.push(p)
  return (
    <div
      className={wide ? 'event-list event-list-wide' : 'event-list'}
      ref={virtual.ref}
      onScroll={virtual.onScroll}
      role="listbox"
      aria-label="Steps in replay order"
      aria-activedescendant={`event-${pos}`}
      tabIndex={0}
      onKeyDown={onKeyDown}
    >
      <div className="virtual-spacer" style={{ height: virtual.total }}>
        {visible.map((p) => {
          const step = derived.steps[derived.order[p]]
          const ms = step.t1 - step.t0
          const question = isQuestion(step)
          return (
            <div
              key={step.id}
              id={`event-${p}`}
              className="event-row"
              role="option"
              aria-selected={p === pos}
              data-kind={step.kind}
              data-status={step.status}
              data-current={p === pos ? '' : undefined}
              style={{ top: p * rowHeight }}
              title={`${stepLabel(step)}: ${step.title}`}
              onClick={() => seekPos(p)}
            >
              <span className="ev-time">{formatOffset(step.t0 - derived.t0)}</span>
              <span className="ev-glyph">
                <Glyph name={kindGlyph(step.kind)} size={14} />
              </span>
              <span className="ev-main">
                <span className="ev-title">{step.title}</span>
                {wide && (
                  <span className="ev-detail">
                    {stepLabel(step)}
                    {ms > 0 ? ` · ${formatDuration(ms)}` : ''}
                    {step.detail && step.detail !== step.title ? ` · ${step.detail}` : ''}
                  </span>
                )}
              </span>
              {step.status === 'failed' && (
                <span className="ev-flag ev-flag-failed" title="Failed">
                  <Glyph name="alert" size={13} title="Failed" />
                </span>
              )}
              {step.status === 'unfinished' && (
                <span className="ev-flag ev-flag-unfinished" title="No result was recorded">
                  <Glyph name="clock" size={13} title="No result was recorded" />
                </span>
              )}
              {question && (
                <span className="ev-flag ev-flag-question" title="Input requested">
                  <Glyph name="flag" size={13} title="Input requested" />
                </span>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}
