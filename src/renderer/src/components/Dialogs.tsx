// Modal dialogs: the import report, the help sheet and the session picker. They use the platform <dialog> element, so
// focus is trapped, Escape closes them and focus returns to whatever opened them.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactElement, type ReactNode } from 'react'
import { formatBytes, formatDateTime, plural } from '@core/format'
import type { ImportDiagnostic, SessionSummary } from '@core/types'
import { openDemo, openFileDialog, openSessionById, refreshSessions } from '../actions'
import { native } from '../bridge'
import { setState, useTrace } from '../store'
import { Glyph } from './glyphs'
import { useVirtual } from './hooks'

function ModalShell({ title, wide, children }: { title: string; wide?: boolean; children: ReactNode }): ReactElement {
  const ref = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    const el = ref.current
    if (!el) return
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (!el.open) el.showModal()
    el.querySelector<HTMLElement>('[data-autofocus]')?.focus()
    return () => {
      if (el.open) el.close()
      if (opener?.isConnected) opener.focus()
    }
  }, [])

  const close = (): void => setState({ dialog: null })
  return (
    <dialog
      ref={ref}
      className="modal"
      data-wide={wide ? '' : undefined}
      aria-labelledby="modal-title"
      onClose={close}
      onClick={(e) => {
        if (e.target === e.currentTarget) close()
      }}
    >
      <div className="modal-card">
        <div className="modal-head">
          <h2 id="modal-title">{title}</h2>
          <button type="button" className="icon-button" aria-label="Close" onClick={close}>
            <Glyph name="close" size={16} />
          </button>
        </div>
        <div className="modal-body">{children}</div>
      </div>
    </dialog>
  )
}

/* ---------------------------------------------------------------- import report */

const SEVERITY: Array<{ id: ImportDiagnostic['severity']; label: string }> = [
  { id: 'error', label: 'Errors' },
  { id: 'warn', label: 'Warnings' },
  { id: 'info', label: 'Notes' }
]

function Stat({ label, value, tone }: { label: string; value: number | string; tone?: 'warn' }): ReactElement {
  return (
    <div className="stat" data-tone={tone}>
      <dt>{label}</dt>
      <dd>{typeof value === 'number' ? value.toLocaleString('en-US') : value}</dd>
    </div>
  )
}

function ReportDialog(): ReactElement {
  const session = useTrace((s) => s.session)
  if (!session) {
    return (
      <ModalShell title="Import report">
        <p className="empty-note">No session is open.</p>
      </ModalShell>
    )
  }
  const { report, source, meta } = session
  const demo = source.kind === 'demo'
  const unknown = Object.entries(report.unknownTypes).sort((a, b) => b[1] - a[1])
  const known = Object.keys(report.recognizedTypes).length

  return (
    <ModalShell title="Import report" wide>
      <p className="note">
        {demo ? 'A fictional demo built into the app. Nothing was read from this computer.' : `Read from ${source.label} (${formatBytes(source.size)}), in place and read-only.`}
        {!demo && meta.producer ? ` Written by ${meta.producer}${meta.version ? ` ${meta.version}` : ''}.` : ''}
      </p>

      <dl className="stats">
        <Stat label="Lines" value={report.lines} />
        <Stat label="Blank lines" value={report.blankLines} />
        <Stat label="Records" value={report.records} />
        <Stat label="Malformed lines" value={report.malformedLines} tone={report.malformedLines > 0 ? 'warn' : undefined} />
        <Stat label="Oversize records" value={report.oversizeRecords} tone={report.oversizeRecords > 0 ? 'warn' : undefined} />
        <Stat label="Steps" value={session.steps.length} />
      </dl>

      <h3 className="sec-title">What the importer noticed</h3>
      {report.diagnostics.length === 0 ? (
        <p className="empty-note">Nothing to report.</p>
      ) : (
        SEVERITY.map(({ id, label }) => {
          const list = report.diagnostics.filter((d) => d.severity === id)
          if (list.length === 0) return null
          return (
            <div key={id} className="diag-group" data-severity={id}>
              <h4>{label}</h4>
              <ul className="diag-list">
                {list.map((d, i) => (
                  <li key={`${d.code}-${i}`}>
                    <span>{d.message}</span>
                    <span className="diag-meta">
                      {d.line !== undefined ? `line ${d.line.toLocaleString('en-US')}` : ''}
                      {d.count > 1 ? `${d.line !== undefined ? ' · ' : ''}×${d.count.toLocaleString('en-US')}` : ''}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )
        })
      )}

      <h3 className="sec-title">Event types</h3>
      <p className="note">
        {plural(known, 'event type')} recognised.{' '}
        {unknown.length === 0
          ? 'No unrecognised types.'
          : `${plural(unknown.length, 'type')} not recognised. Their records are kept as plain events and nothing is guessed about them.`}
      </p>
      {unknown.length > 0 && (
        <ul className="type-list">
          {unknown.slice(0, 40).map(([type, count]) => (
            <li key={type}>
              <code>{type}</code>
              <span>×{count.toLocaleString('en-US')}</span>
            </li>
          ))}
        </ul>
      )}
      {unknown.length > 40 && <p className="note">And {unknown.length - 40} more.</p>}

      <h3 className="sec-title">Withheld on purpose</h3>
      <p className="note">
        {report.withheldReasoning > 0 ? `${plural(report.withheldReasoning, 'record')} carried model reasoning fields. ` : 'No records carried model reasoning fields. '}
        They are never read into the app, shown, searched or copied. Only observable messages, tool calls and results appear.
      </p>
      <p className="note">Imported in {report.elapsedMs.toLocaleString('en-US')} ms.</p>
    </ModalShell>
  )
}

/* ---------------------------------------------------------------- help */

const SHORTCUTS: Array<[string, string]> = [
  ['Space', 'Play or pause'],
  ['← →', 'Previous or next step (Shift moves five)'],
  ['Home  End', 'First or last step'],
  ['J  K', 'Previous or next notable step (a failure, question, interruption or correction); with none left, the start or the end'],
  ['F', 'Follow Copilot with the camera'],
  ['G', 'Group the timeline: by prompt, session, agent or day, then off again'],
  ['C', 'Collapse every timeline group except the one at the playhead'],
  ['1  2  3', 'Overview, Follow or Inspect camera'],
  ['[  ]', 'Slower or faster playback'],
  ['E', 'Show or hide raw evidence for the selected step'],
  ['/', 'Search'],
  ['?', 'This sheet']
]

const TIMELINE_SHORTCUTS: Array<[string, string]> = [
  ['+  −  0', 'Zoom the timeline in, out, or to the whole session (with the timeline focused)'],
  ['Ctrl  Scroll', 'Zoom at the pointer; a trackpad pinch does the same. Scroll alone pans when zoomed in'],
  ['Click a group', 'Zoom to it and move the playhead to its first step'],
  ['Drag the band', 'Zoom to the range you sweep out on the group band'],
  ['Shift  Drag', 'Zoom to a swept range from anywhere on the timeline'],
  ['↑ ↓', 'Previous or next group (with the timeline focused)'],
  ['Esc', 'Pause playback; when paused, undo the last zoom']
]

const REVIEW_SHORTCUTS: Array<[string, string]> = [
  ['← → ↑ ↓', 'Move between areas on the review board'],
  ['Enter  Space', 'Select the focused area'],
  ['Esc', 'Let go of the selected area or beat'],
  ['+  −  0', 'Zoom in, zoom out, fit the whole board']
]

const DIALOGUE_SHORTCUTS: Array<[string, string]> = [['Enter  Space', 'On a focused dialogue box, show the whole line at once (a click does the same)']]

const MAP_SHORTCUTS: Array<[string, string]> = [
  ['← → ↑ ↓', 'Move between parts of the architecture map'],
  ['Enter  Space', 'Select the focused part'],
  ['Esc', 'Clear the selection'],
  ['+  −  0', 'Zoom in, zoom out, fit the whole map'],
  ['Drag  Scroll  Double-click', 'Pan, zoom and fit with the pointer']
]

function KeyList({ items }: { items: Array<[string, string]> }): ReactElement {
  return (
    <dl className="keys">
      {items.map(([keys, what]) => (
        <div key={keys}>
          <dt>
            {keys.split('  ').map((k) => (
              <kbd key={k}>{k}</kbd>
            ))}
          </dt>
          <dd>{what}</dd>
        </div>
      ))}
    </dl>
  )
}

function HelpDialog(): ReactElement {
  return (
    <ModalShell title="Shortcuts and definitions" wide>
      <h3 className="sec-title">Keyboard</h3>
      <KeyList items={SHORTCUTS} />
      <h3 className="sec-title">Timeline</h3>
      <KeyList items={TIMELINE_SHORTCUTS} />
      <h3 className="sec-title">Dialogue</h3>
      <KeyList items={DIALOGUE_SHORTCUTS} />
      <h3 className="sec-title">Review board</h3>
      <KeyList items={REVIEW_SHORTCUTS} />
      <h3 className="sec-title">Architecture tab</h3>
      <KeyList items={MAP_SHORTCUTS} />

      <h3 className="sec-title">What you are looking at</h3>
      <dl className="defs">
        <div>
          <dt>Recorded</dt>
          <dd>Read directly from the log: tool calls, their results, the questions Copilot asked and the answers.</dd>
        </div>
        <div>
          <dt>Derived</dt>
          <dd>Computed from recorded fields by a fixed rule, such as a step&apos;s duration or the lines an edit added.</dd>
        </div>
        <div>
          <dt>Heuristic</dt>
          <dd>A guess from wording or timing, such as a command that looks like a test run or a prompt that looks like a correction. It can be wrong, and it is always labelled.</dd>
        </div>
      </dl>
      <p className="note">Steps are spaced by order, not by clock time, and long gaps are shown as breaks. A quiet interval means nothing was recorded. It is not evidence of what Copilot was thinking.</p>
      <p className="note">
        On the Architecture tab, Derived means read from the repository&apos;s files by a fixed rule, such as an import that resolves to a file or a route declared in code. Heuristic is a reading of what those facts probably mean, such as which tier a folder belongs to or whether a file looks unused. Recorded is used there only for what the session log says the session did.
      </p>
      <p className="note">Model reasoning is never read or shown. Everything in the log is displayed as plain text, and nothing in it is ever run.</p>
    </ModalShell>
  )
}

/* ---------------------------------------------------------------- session picker */

const ROW = 54

function SessionRows({ list, active, onOpen }: { list: SessionSummary[]; active: number; onOpen: (s: SessionSummary) => void }): ReactElement {
  const virtual = useVirtual(list.length, ROW)
  const { reveal } = virtual
  useEffect(() => {
    reveal(active)
  }, [active, reveal])

  const rows = []
  for (let i = virtual.start; i < virtual.end; i++) {
    const s = list[i]
    if (!s) break
    const when = s.updatedAt ?? s.createdAt
    rows.push(
      <div
        key={s.id}
        id={`session-${i}`}
        className="session-row"
        role="option"
        aria-selected={i === active}
        data-current={i === active ? '' : undefined}
        style={{ top: i * ROW }}
        onClick={() => onOpen(s)}
      >
        <span className="session-title">{s.title}</span>
        <span className="session-sub">
          {[s.workspaceName, when ? formatDateTime(when) : null, formatBytes(s.bytes)].filter(Boolean).join(' · ')}
        </span>
      </div>
    )
  }
  return (
    <div className="session-list" ref={virtual.ref} onScroll={virtual.onScroll} role="listbox" id="session-list" aria-label="Sessions on this computer">
      <div className="virtual-spacer" style={{ height: virtual.total }}>
        {rows}
      </div>
    </div>
  )
}

function SessionsDialog(): ReactElement {
  const sessions = useTrace((s) => s.sessions)
  const error = useTrace((s) => s.sessionsError)
  const current = useTrace((s) => s.session)
  const [query, setQuery] = useState('')
  const [cursor, setCursor] = useState(0)

  useEffect(() => {
    void refreshSessions()
  }, [])

  const list = useMemo(() => {
    const all = (sessions?.sessions ?? []).filter((s) => s.hasEvents)
    const q = query.trim().toLowerCase()
    const matched = q ? all.filter((s) => s.title.toLowerCase().includes(q) || (s.workspaceName?.toLowerCase().includes(q) ?? false) || s.id.toLowerCase().startsWith(q)) : all
    return [...matched].sort((a, b) => (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0))
  }, [sessions, query])
  const active = Math.min(cursor, Math.max(0, list.length - 1))

  const open = (s: SessionSummary): void => void openSessionById(s.id, s.title)
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'ArrowDown') setCursor(Math.min(list.length - 1, active + 1))
    else if (e.key === 'ArrowUp') setCursor(Math.max(0, active - 1))
    else if (e.key === 'PageDown') setCursor(Math.min(list.length - 1, active + 6))
    else if (e.key === 'PageUp') setCursor(Math.max(0, active - 6))
    else if (e.key === 'Enter' && list[active]) open(list[active])
    else return
    e.preventDefault()
  }

  const demoOpen = current?.source.kind === 'demo'
  return (
    <ModalShell title="Open a session" wide>
      <div className="session-actions">
        <button type="button" className="button" onClick={() => openDemo()} aria-current={demoOpen ? 'true' : undefined}>
          {demoOpen ? 'Fictional demo (open)' : 'Open the fictional demo'}
        </button>
        {native?.pickEventsFile && (
          <button type="button" className="button" onClick={() => void openFileDialog()}>
            Open an events.jsonl file…
          </button>
        )}
      </div>

      {!native ? (
        <p className="note">Sessions on this computer can only be read by the desktop app. This page shows the fictional demo.</p>
      ) : error ? (
        <>
          <p className="error-note" role="alert">
            {error}
          </p>
          <button type="button" className="button" onClick={() => void refreshSessions()}>
            Try again
          </button>
        </>
      ) : !sessions ? (
        <p className="empty-note" role="status">
          Looking for sessions…
        </p>
      ) : (
        <>
          <div className="session-filter">
            <Glyph name="search" size={16} />
            <input
              data-autofocus
              type="search"
              role="combobox"
              aria-expanded="true"
              aria-controls="session-list"
              aria-activedescendant={list.length > 0 ? `session-${active}` : undefined}
              aria-label="Filter sessions by title or folder"
              placeholder="Filter by title or folder"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value)
                setCursor(0)
              }}
              onKeyDown={onKeyDown}
              spellCheck={false}
              autoComplete="off"
            />
          </div>
          <p className="note">
            {plural(list.length, 'session')}
            {query.trim() ? ` match, of ${sessions.total.toLocaleString('en-US')}` : ''} in <code>{sessions.rootLabel}</code>. Sessions are read in place and never changed.
          </p>
          {list.length === 0 ? <p className="empty-note">{sessions.total === 0 ? 'No sessions with an events.jsonl were found there.' : 'No session matches.'}</p> : <SessionRows list={list} active={active} onOpen={open} />}
        </>
      )}
    </ModalShell>
  )
}

export function Dialogs(): ReactElement | null {
  const dialog = useTrace((s) => s.dialog)
  if (dialog === 'report') return <ReportDialog />
  if (dialog === 'help') return <HelpDialog />
  if (dialog === 'sessions') return <SessionsDialog />
  return null
}
