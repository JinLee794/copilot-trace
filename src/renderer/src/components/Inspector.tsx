import { useEffect, useMemo, useState, type ReactElement, type ReactNode } from 'react'
import { editFromEvidence } from '@core/editEvidence'
import { formatBytes, formatDuration, formatOffset, plural } from '@core/format'
import { isQuestion } from '@core/playback'
import type { ParsedSession, RawEvidence, RawRef, StepFlag, TraceStep } from '@core/types'
import { showInChanges } from '../actions'
import { fetchEvidence } from '../bridge'
import { useDerived } from '../derived'
import { PROVENANCE_HELP, PROVENANCE_LABEL, STATUS_LABEL, stepLabel } from '../labels'
import { seekStep } from '../playhead'
import { setState, useTrace } from '../store'
import { DiffView } from './DiffView'
import { Glyph, kindGlyph } from './glyphs'

// --- Raw evidence ---------------------------------------------------------------------------------------------------

interface EvidenceRef {
  label: string
  ref: RawRef
}

function refsOf(step: TraceStep): EvidenceRef[] {
  const out: EvidenceRef[] = []
  if (step.refs.start) out.push({ label: step.refs.end ? 'Call record' : 'Record', ref: step.refs.start })
  if (step.refs.end) out.push({ label: 'Result record', ref: step.refs.end })
  for (const ref of step.refs.extra ?? []) out.push({ label: 'Related record', ref })
  return out.slice(0, 16)
}

type EvidenceState = { status: 'idle' } | { status: 'loading' } | { status: 'ready'; items: RawEvidence[] } | { status: 'error'; message: string }

const CACHE_STEPS = 64
const caches = new WeakMap<ParsedSession, Map<string, RawEvidence[]>>()

function cacheFor(session: ParsedSession): Map<string, RawEvidence[]> {
  let cache = caches.get(session)
  if (!cache) caches.set(session, (cache = new Map()))
  return cache
}

/** Fetches the raw records behind a step from the main process. Debounced, so dragging across the timeline asks for nothing until it settles. */
function useEvidence(step: TraceStep | undefined): { refs: EvidenceRef[]; state: EvidenceState } {
  const session = useTrace((s) => s.session)
  const handle = useTrace((s) => s.handle)
  const refs = useMemo(() => (step ? refsOf(step) : []), [step])
  const [state, setEvidence] = useState<EvidenceState>({ status: 'idle' })

  useEffect(() => {
    if (!step || !session || refs.length === 0) {
      setEvidence({ status: 'idle' })
      return
    }
    const cache = cacheFor(session)
    const hit = cache.get(step.id)
    if (hit) {
      setEvidence({ status: 'ready', items: hit })
      return
    }
    setEvidence({ status: 'loading' })
    let cancelled = false
    const timer = window.setTimeout(() => {
      fetchEvidence(
        handle,
        refs.map((r) => r.ref)
      )
        .then((result) => {
          if (cancelled) return
          if (!result.ok) {
            setEvidence({ status: 'error', message: result.error.message })
            return
          }
          if (cache.size >= CACHE_STEPS) cache.delete(cache.keys().next().value as string)
          cache.set(step.id, result.value)
          setEvidence({ status: 'ready', items: result.value })
        })
        .catch((error: unknown) => {
          if (!cancelled) setEvidence({ status: 'error', message: error instanceof Error ? error.message : 'The raw record could not be read.' })
        })
    }, 80)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [step, session, handle, refs])

  return { refs, state }
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    try {
      const area = document.createElement('textarea')
      area.value = text
      area.setAttribute('readonly', '')
      area.style.position = 'fixed'
      area.style.opacity = '0'
      document.body.appendChild(area)
      area.select()
      const ok = document.execCommand('copy')
      area.remove()
      return ok
    } catch {
      return false
    }
  }
}

const PREVIEW_CHARS = 4000

function EvidenceRecord({ label, item }: { label: string; item: RawEvidence }): ReactElement {
  const [all, setAll] = useState(false)
  const [copied, setCopied] = useState<'idle' | 'done' | 'failed'>('idle')
  const long = item.json.length > PREVIEW_CHARS
  const text = all || !long ? item.json : item.json.slice(0, PREVIEW_CHARS)
  const { redactions } = item

  useEffect(() => {
    if (copied === 'idle') return
    const timer = window.setTimeout(() => setCopied('idle'), 1600)
    return () => window.clearTimeout(timer)
  }, [copied])

  return (
    <section className="ev-record" aria-label={label}>
      <div className="ev-head">
        <h4>{label}</h4>
        <span className="ev-where">
          line {item.ref.line.toLocaleString()} · byte {item.ref.offset.toLocaleString()} · {formatBytes(item.ref.length)}
        </span>
      </div>
      {(item.type || item.timestamp) && (
        <p className="ev-type">
          {item.type}
          {item.type && item.timestamp ? ' · ' : ''}
          {item.timestamp}
        </p>
      )}
      {item.sourceChanged && <p className="ev-warn">The file has changed since it was imported, so this record may no longer match what was imported.</p>}
      {redactions.reasoning > 0 && <p className="ev-note">{plural(redactions.reasoning, 'model reasoning field')} withheld. TRACE never reads or shows them.</p>}
      {redactions.secrets > 0 && <p className="ev-note">{plural(redactions.secrets, 'value')} that looked like a secret {redactions.secrets === 1 ? 'was' : 'were'} replaced.</p>}
      {redactions.truncated > 0 && <p className="ev-note">{plural(redactions.truncated, 'long value')} shortened for display.</p>}
      {redactions.binary > 0 && <p className="ev-note">{plural(redactions.binary, 'binary-looking value')} left out.</p>}
      {item.note && <p className="ev-note">{item.note}</p>}
      {item.error ? (
        <p className="ev-warn">{item.error}</p>
      ) : (
        <>
          <pre className="ev-json" tabIndex={0}>
            {text}
            {long && !all ? '\n…' : ''}
          </pre>
          <div className="ev-actions">
            {long && (
              <button type="button" className="link-button" onClick={() => setAll(!all)}>
                {all ? 'Show less' : `Show all ${formatBytes(item.json.length)}`}
              </button>
            )}
            <button
              type="button"
              className="link-button"
              onClick={() => {
                void copyText(item.json).then((ok) => setCopied(ok ? 'done' : 'failed'))
              }}
            >
              <Glyph name={copied === 'done' ? 'check' : 'copy'} size={13} />
              {copied === 'done' ? 'Copied' : copied === 'failed' ? 'Copy failed' : 'Copy JSON'}
            </button>
          </div>
        </>
      )}
    </section>
  )
}

function EvidenceSection({ refs, state }: { refs: EvidenceRef[]; state: EvidenceState }): ReactElement {
  const open = useTrace((s) => s.evidenceOpen)
  return (
    <details
      className="evidence"
      open={open}
      onToggle={(e) => {
        const next = e.currentTarget.open
        if (next !== useTrace.getState().evidenceOpen) setState({ evidenceOpen: next })
      }}
    >
      <summary>
        <Glyph name="down" size={14} />
        <span>Evidence</span>
        <span className="summary-count">{refs.length === 0 ? 'no raw record' : plural(refs.length, 'raw record')}</span>
      </summary>
      {refs.length === 0 && <p className="note">This step was computed from other records and has no single raw record of its own.</p>}
      {state.status === 'loading' && <p className="note" aria-busy="true">Reading the raw record…</p>}
      {state.status === 'error' && <p className="ev-warn">{state.message}</p>}
      {state.status === 'ready' && refs.map((r, i) => (state.items[i] ? <EvidenceRecord key={`${r.ref.line}:${r.ref.offset}`} label={r.label} item={state.items[i]} /> : null))}
    </details>
  )
}

// --- Step body ------------------------------------------------------------------------------------------------------

function Fact({ label, children }: { label: string; children: ReactNode }): ReactElement {
  return (
    <div className="fact">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  )
}

function CodeBlock({ label, text }: { label: string; text: string }): ReactElement {
  return (
    <section className="block">
      <h3 className="sec-title">{label}</h3>
      <pre className="code" tabIndex={0}>
        {text}
      </pre>
    </section>
  )
}

function FlagRow({ flag, onGo }: { flag: StepFlag; onGo?: () => void }): ReactElement {
  return (
    <li className="flag">
      <span className={`prov prov-${flag.provenance}`} title={PROVENANCE_HELP[flag.provenance]}>
        {PROVENANCE_LABEL[flag.provenance]}
      </span>
      <span className="flag-label">{flag.label}</span>
      {onGo && (
        <button type="button" className="link-button" onClick={onGo}>
          Go to step
        </button>
      )}
    </li>
  )
}

function Question({ step }: { step: TraceStep }): ReactElement {
  const answer = step.answer
  return (
    <section className="block question" aria-label="Recorded question">
      <p className="question-text">{step.detail ?? step.title}</p>
      {step.choices && step.choices.length > 0 && (
        <ul className="options" aria-label="Options offered. Replay only, not interactive.">
          {step.choices.map((choice) => {
            const chosen = !!answer && answer.includes(choice)
            return (
              <li key={choice} className={chosen ? 'option chosen' : 'option'}>
                <span className="radio" aria-hidden="true" />
                <span>{choice}</span>
                {chosen && <span className="option-tag">Recorded answer</span>}
              </li>
            )
          })}
        </ul>
      )}
      {answer && (
        <dl className="facts">
          <Fact label="Recorded answer">{answer}</Fact>
          {step.responseKind && <Fact label="Response type">{step.responseKind}</Fact>}
        </dl>
      )}
      {!answer && !step.responseKind && <p className="note">No answer to this question is recorded in the log.</p>}
      <p className="banner">
        <Glyph name="info" size={14} />
        Recorded interaction · Replay only
      </p>
    </section>
  )
}

function StepBody({ step, edit, evidence }: { step: TraceStep; edit: ReturnType<typeof editFromEvidence>; evidence: EvidenceState }): ReactElement {
  switch (step.kind) {
    case 'edit':
      return (
        <>
          <section className="block" aria-label="Code diff">
            <h3 className="sec-title">
              Code diff
              {step.lines && (
                <span className="lines">
                  <span className="add">+{step.lines.add}</span> <span className="del">−{step.lines.del}</span>
                </span>
              )}
            </h3>
            {edit ? (
              <>
                {!edit.complete && <p className="note">Some recorded values were shortened, so this diff may be partial.</p>}
                <DiffView diff={edit.diff} lineNumbers={edit.lineNumbers} label="Recorded edit" />
                <p className="note">
                  Rebuilt from the edit arguments in the log. It shows the recorded text
                  {edit.lineNumbers ? '' : ', without file line numbers'}, not the file on disk.
                </p>
              </>
            ) : evidence.status === 'loading' || evidence.status === 'idle' ? (
              <p className="note" aria-busy="true">Reading the recorded edit…</p>
            ) : (
              <p className="note">The recorded arguments could not be turned into a diff. The raw record is under Evidence.</p>
            )}
          </section>
          {step.resultPreview && <CodeBlock label="Result" text={step.resultPreview} />}
        </>
      )
    case 'command':
      return (
        <>
          {step.detail && <CodeBlock label="Command" text={step.detail} />}
          {step.resultPreview && <CodeBlock label="Output (preview)" text={step.resultPreview} />}
        </>
      )
    case 'input':
      return step.op === 'question' ? <Question step={step} /> : step.detail ? <p className="body-text">{step.detail}</p> : <></>
    case 'quiet':
      return <p className="body-text">{step.detail}</p>
    case 'prompt':
    case 'reply':
      return <p className="body-text">{step.detail ?? step.title}</p>
    default:
      return (
        <>
          {step.detail && <p className="body-text">{step.detail}</p>}
          {step.skill?.path && <CodeBlock label="Skill file" text={step.skill.path} />}
          {step.resultPreview && <CodeBlock label="Result (preview)" text={step.resultPreview} />}
        </>
      )
  }
}

function actorOf(step: TraceStep): string | null {
  if (step.agent) return step.agent
  if (step.kind === 'prompt') return 'You'
  if (step.kind === 'quiet' || step.kind === 'other') return null
  if (step.kind === 'input') return step.op === 'question' ? 'Copilot asked' : 'You'
  return 'Copilot'
}

export function Inspector(): ReactElement {
  const derived = useDerived()
  const selected = useTrace((s) => s.selected)
  const pinned = useTrace((s) => s.evidenceStep)
  const playing = useTrace((s) => s.playing)
  const pos = useTrace((s) => s.pos)
  const shown = pinned ?? selected
  const step = shown !== null ? derived.steps[shown] : undefined
  const { refs, state } = useEvidence(step)

  const edit = useMemo(() => {
    if (!step || step.kind !== 'edit' || state.status !== 'ready') return null
    const at = refs.findIndex((r) => r.ref === step.refs.start)
    const item = at >= 0 ? state.items[at] : undefined
    const path = step.primaryPath ?? step.paths[0]
    if (!item || item.error || !path) return null
    return editFromEvidence(item.json, path, item.redactions.truncated > 0)
  }, [step, refs, state])

  if (!step) {
    return (
      <aside className="panel inspector" aria-label="Selected event">
        <div className="panel-head">
          <h2>Selected event</h2>
        </div>
        <p className="empty-note">{derived.steps.length === 0 ? 'Open a session to inspect what Copilot did.' : 'Nothing is selected. Choose a card in the scene or an event on the timeline.'}</p>
      </aside>
    )
  }

  const paused = !playing && isQuestion(step)
  const duration = step.t1 - step.t0
  const actor = actorOf(step)
  const path = step.primaryPath ?? step.paths[0]

  return (
    <aside className="panel inspector" aria-label="Selected event">
      <div className="panel-head">
        <h2>Selected event</h2>
        <span className="panel-meta">{pinned !== null && pinned !== selected ? 'Opened from the dialogue' : `${pos + 1} of ${derived.order.length}`}</span>
      </div>
      <div className="inspector-scroll">
        <header className="insp-head">
          <span className={`kind-badge kind-${step.kind}`} aria-hidden="true">
            <Glyph name={kindGlyph(step.kind)} size={18} />
          </span>
          <div className="insp-titles">
            <h3 className="insp-title">{step.title}</h3>
            <p className="insp-sub">
              {stepLabel(step)} · {formatOffset(step.t0 - derived.t0)}
              {duration > 0 ? ` · ${formatDuration(duration)}` : ''}
            </p>
          </div>
        </header>

        <div className="pills">
          {actor && <span className="pill pill-actor">{actor}</span>}
          {step.status !== 'info' && <span className={`pill pill-${step.status}`}>{STATUS_LABEL[step.status]}</span>}
          {paused && <span className="pill pill-paused">Paused</span>}
          {step.exitCode !== undefined && <span className={step.exitCode === 0 ? 'pill pill-ok' : 'pill pill-failed'}>Exit {step.exitCode}</span>}
        </div>

        {step.errorText && step.exitCode === undefined && <p className="error-note">{step.errorText}</p>}

        <dl className="facts">
          {step.tool && <Fact label="Tool">{step.tool}</Fact>}
          {step.paths.length > 0 && (
            <Fact label={step.paths.length === 1 ? 'File' : 'Files'}>
              {step.paths.slice(0, 4).map((p) => (
                <span className="path" key={p}>
                  {p}
                </span>
              ))}
              {step.paths.length > 4 && <span className="path">and {step.paths.length - 4} more</span>}
            </Fact>
          )}
          {step.skill && <Fact label="Skill">{step.skill.name}{step.skill.source ? ` (${step.skill.source})` : ''}</Fact>}
          {step.turn !== undefined && <Fact label="Turn">{step.turn}</Fact>}
          {isQuestion(step) && duration > 0 && <Fact label="Waited for the user">{formatDuration(duration)}</Fact>}
        </dl>

        {step.flags.length > 0 && (
          <ul className="flags" aria-label="Observations about this step">
            {step.flags.map((flag, i) => (
              <FlagRow key={`${flag.id}:${i}`} flag={flag} onGo={flag.link !== undefined ? () => seekStep(flag.link as number) : undefined} />
            ))}
          </ul>
        )}

        <StepBody step={step} edit={edit} evidence={state} />

        {step.kind === 'edit' && path && (
          <div className="actions">
            <button type="button" className="button" onClick={() => void showInChanges(path)}>
              Open in Final changes
            </button>
          </div>
        )}

        <EvidenceSection refs={refs} state={state} />
      </div>
    </aside>
  )
}
