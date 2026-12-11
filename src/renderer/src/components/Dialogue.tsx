// The story dialogue box: a paper speech card with a flat puppet cutout of whoever is speaking. The text is a recorded
// message, inert and selectable; the typewriter only reveals it.
import { useEffect, useRef, useState, type KeyboardEvent, type ReactElement } from 'react'
import { cutAtWord, type DialogueLine } from '@core/dialogue'
import { formatOffset } from '@core/format'
import { openDialogueEvidence } from '../dialogue'
import { reducedMotion, useTrace } from '../store'
import { HeadMark } from './glyphs'

/** Characters per second at 1x. Faster playback types faster, so a line can finish before the playhead moves on. */
const TYPE_RATE = 60
/** Lines already shown in full are not typed again when the playhead comes back to them. */
const seen = new WeakSet<DialogueLine>()
/** On the review board the box shares the canvas with the board, so it shows at most about two lines. */
const COMPACT_CHARS = 100

function shownText(line: DialogueLine, compact: boolean): { text: string; truncated: boolean } {
  if (!compact || line.excerpt.length <= COMPACT_CHARS) return { text: line.excerpt, truncated: line.truncated }
  return { text: cutAtWord(line.excerpt.replace(/…$/, ''), COMPACT_CHARS), truncated: true }
}

export function speakerLabel(line: DialogueLine): string {
  return line.speaker === 'copilot' ? 'Copilot said' : line.speaker === 'session' ? 'Another session sent' : 'You asked'
}

function footnote(line: DialogueLine): string {
  if (line.speaker === 'copilot') return `${line.momentText ?? ''}${line.kind === 'intent' ? ' · from report_intent' : ''}`
  if (line.speaker === 'session') return 'Recorded as sent by another agent session, not typed here'
  return line.kind === 'kickoff' ? 'The request that started the session' : 'A later request'
}

function useTypewriter(line: DialogueLine, total: number, reduce: boolean): { count: number; skip: () => void } {
  const speed = useTrace((s) => s.speed)
  const rate = useRef(speed)
  rate.current = speed
  const [count, setCount] = useState(() => (reduce || seen.has(line) ? total : 0))
  useEffect(() => {
    if (reduce || seen.has(line)) {
      seen.add(line)
      setCount(total)
      return
    }
    let shown = 0
    let last = performance.now()
    const id = window.setInterval(() => {
      // Skipped (or shown whole elsewhere): stop here, so the next tick cannot take the line back to partial text.
      if (seen.has(line)) {
        window.clearInterval(id)
        setCount(total)
        return
      }
      const now = performance.now()
      shown = Math.min(total, shown + ((now - last) / 1000) * TYPE_RATE * Math.max(1, rate.current))
      last = now
      setCount(Math.ceil(shown))
      if (shown >= total) {
        seen.add(line)
        window.clearInterval(id)
      }
    }, 40)
    return () => window.clearInterval(id)
  }, [line, reduce, total])
  return {
    count,
    skip: () => {
      seen.add(line)
      setCount(total)
    }
  }
}

/** A flat profile of a head, facing right, on a craft stick. Original artwork. */
function PersonCutout(): ReactElement {
  const head = 'M24 92V77C13 72 8 60 8 46C8 24 22 9 41 9C58 9 68 20 70 33L71 39C73 43 77 48 80 53C81 55 79 57 76 57L74 57C75 59 75 61 73 62C75 64 74 66 72 67C73 71 70 75 64 75C59 75 56 76 54 79L53 92Z'
  return (
    <svg className="dlg-art" viewBox="0 0 100 120" aria-hidden="true" focusable="false">
      <rect x="35" y="86" width="8" height="34" rx="2" fill="#c9a36b" />
      <rect x="35" y="86" width="3" height="34" rx="1.5" fill="#dcbd88" />
      <path d={head} transform="translate(4 5)" fill="rgba(43,34,26,0.28)" />
      <path d={head} fill="#2f2923" stroke="#fffdf8" strokeWidth="5" strokeLinejoin="round" paintOrder="stroke" />
      <path d="M14 40C16 25 27 15 41 14" fill="none" stroke="#4a4038" strokeWidth="2.4" strokeLinecap="round" />
      <g className="dlg-ticks" stroke="#2f2923" strokeWidth="2.6" strokeLinecap="round" fill="none">
        <path d="M86 56l7-3" />
        <path d="M87 63h8" />
        <path d="M86 70l7 3" />
      </g>
    </svg>
  )
}

/** The Copilot head from the replay, as a die-cut puppet on the same kind of stick. */
function CopilotCutout(): ReactElement {
  return (
    <span className="dlg-art dlg-art-copilot" aria-hidden="true">
      <svg viewBox="0 0 100 120" focusable="false">
        <rect x="46" y="70" width="8" height="50" rx="2" fill="#c9a36b" />
        <rect x="46" y="70" width="3" height="50" rx="1.5" fill="#dcbd88" />
        <circle cx="54" cy="46" r="36" fill="rgba(43,34,26,0.28)" />
        <circle cx="50" cy="42" r="36" fill="#fffdf8" />
      </svg>
      <span className="dlg-art-face">
        <HeadMark size={58} />
      </span>
    </span>
  )
}

/** Announces each new line once, politely. Always mounted, so screen readers notice the change. */
export function DialogueAnnouncer({ line }: { line: DialogueLine | null }): ReactElement {
  return (
    <p className="sr-only" aria-live="polite" aria-atomic="true">
      {line ? `${speakerLabel(line)}: ${line.excerpt}` : ''}
    </p>
  )
}

export function DialogueBox({ line, t0, place }: { line: DialogueLine; t0: number; place: 'stage' | 'board' }): ReactElement {
  const motion = useTrace((s) => s.motion)
  const shown = shownText(line, place === 'board')
  const { count, skip } = useTypewriter(line, shown.text.length, reducedMotion(motion))
  const [open, setOpen] = useState(false)
  const typing = count < shown.text.length
  const label = speakerLabel(line)
  const when = formatOffset(line.t - t0)
  const onKey = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.target !== e.currentTarget || !typing || (e.key !== 'Enter' && e.key !== ' ')) return
    e.preventDefault()
    skip()
  }

  return (
    <div className="dlg" data-speaker={line.speaker} data-place={place} data-typing={typing || undefined} data-open={open || undefined}>
      <div className="dlg-speaker">{line.speaker === 'user' ? <PersonCutout /> : <CopilotCutout />}</div>
      <span className="dlg-tail" aria-hidden="true" />
      <div
        className="dlg-box"
        role="group"
        aria-label={`${label} at ${when}`}
        tabIndex={0}
        title={typing ? 'Click, or press Enter or Space, to show the whole line' : undefined}
        onClick={skip}
        onKeyDown={onKey}
      >
        <button
          type="button"
          className="dlg-tag"
          title="Open the recorded message in the inspector"
          onClick={(e) => {
            e.stopPropagation()
            openDialogueEvidence(line.step)
          }}
        >
          <span>{label}</span>
          <span className="dlg-when">{when}</span>
        </button>
        {open ? (
          <div className="dlg-full" tabIndex={0} aria-label="The whole recorded message">
            {line.text}
          </div>
        ) : (
          <p className="dlg-text">
            {shown.text.slice(0, count)}
            <span className="dlg-ghost" aria-hidden="true">
              {shown.text.slice(count)}
            </span>
          </p>
        )}
        <div className="dlg-foot">
          <span className="dlg-prov" data-prov={line.speaker === 'copilot' ? 'heuristic' : 'recorded'}>
            {line.speaker === 'copilot' ? 'Heuristic moment' : 'Recorded'}
          </span>
          <span className="dlg-why">{footnote(line)}</span>
          {shown.truncated && (
            <button
              type="button"
              className="dlg-more"
              aria-expanded={open}
              onClick={(e) => {
                e.stopPropagation()
                skip()
                setOpen(!open)
              }}
            >
              {open ? 'Show less' : 'Show all'}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
