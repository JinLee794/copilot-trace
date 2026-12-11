import { useEffect, useRef, useState, type ReactElement } from 'react'
import { formatBytes, plural } from '@core/format'
import { shortSha } from '@core/pr'
import type { Derived } from '../derived'
import { stepLabel } from '../labels'
import { setState, useTrace } from '../store'

export function StatusBar(): ReactElement {
  const session = useTrace((s) => s.session)
  const tab = useTrace((s) => s.tab)
  const pr = useTrace((s) => s.pr.opened)
  const report = session?.report
  const demo = session?.source.kind === 'demo'
  const trouble = report ? report.malformedLines > 0 || report.diagnostics.some((d) => d.severity !== 'info') : false
  // The pull request replaces the session in Final changes and Architecture; the Process tab still shows the session.
  const review = pr !== null && tab !== 'process'

  return (
    <footer className="statusbar">
      <span>{review ? 'Unofficial. Reads this pull request from GitHub with the signed-in GitHub CLI, read-only. Nothing is posted or changed.' : 'Unofficial. Reads local logs, never changes them.'}</span>
      <span className="statusbar-source">
        {review && pr
          ? `${pr.snapshot.key} · pinned ${shortSha(pr.snapshot.baseSha)} → ${shortSha(pr.snapshot.headSha)}`
          : !session
            ? 'No session open'
            : demo
              ? 'Fictional demo: synthetic data, nothing read from this computer'
              : `${session.source.label} · ${formatBytes(session.source.size)}`}
      </span>
      {report && !review && (
        <button type="button" className="statusbar-report" data-tone={trouble ? 'warn' : undefined} aria-haspopup="dialog" onClick={() => setState({ dialog: 'report' })}>
          {report.records.toLocaleString('en-US')} records · {report.malformedLines.toLocaleString('en-US')} malformed · {plural(report.diagnostics.length, 'note')}
        </button>
      )}
    </footer>
  )
}

/** One polite live region: opened sessions, and the step the playhead rests on once it stops. It stays quiet while playing. */
export function Announcer({ derived }: { derived: Derived }): ReactElement {
  const announce = useTrace((s) => s.announce)
  const pos = useTrace((s) => s.pos)
  const playing = useTrace((s) => s.playing)
  const [text, setText] = useState('')
  const timer = useRef(0)

  useEffect(() => {
    if (announce) setText(announce)
  }, [announce])

  useEffect(() => {
    window.clearTimeout(timer.current)
    if (playing) return
    const step = derived.steps[derived.order[pos]]
    if (!step) return
    timer.current = window.setTimeout(() => setText(`Step ${pos + 1} of ${derived.order.length}: ${stepLabel(step)}, ${step.title}`), 250)
    return () => window.clearTimeout(timer.current)
  }, [pos, playing, derived])

  return (
    <div className="sr-only" aria-live="polite" aria-atomic="true">
      {text}
    </div>
  )
}
