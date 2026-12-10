import { useEffect, useRef, useState, type ReactElement } from 'react'
import { formatBytes, plural } from '@core/format'
import type { Derived } from '../derived'
import { stepLabel } from '../labels'
import { setState, useTrace } from '../store'

export function StatusBar(): ReactElement {
  const session = useTrace((s) => s.session)
  const report = session?.report
  const demo = session?.source.kind === 'demo'
  const trouble = report ? report.malformedLines > 0 || report.diagnostics.some((d) => d.severity !== 'info') : false

  return (
    <footer className="statusbar">
      <span>Unofficial. Reads local logs, never changes them.</span>
      <span className="statusbar-source">
        {!session ? 'No session open' : demo ? 'Fictional demo: synthetic data, nothing read from this computer' : `${session.source.label} · ${formatBytes(session.source.size)}`}
      </span>
      {report && (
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
