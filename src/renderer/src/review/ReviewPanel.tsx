// The right panel of "Final changes" when no file is open: the readable version of the board. A summary of what changed
// and how the session went about it, then the detail of a picked area or beat, each one step away from its evidence and
// two steps from a diff.
import type { ReactElement } from 'react'
import { formatOffset, plural } from '@core/format'
import { basename, dirname } from '@core/paths'
import { BEAT_INFO, CHANGE_INFO, type Area, type AreaFile, type Beat, type BeatKind, type ChangeKind, type Review } from '@core/review'
import type { TraceStep } from '@core/types'
import { ProvPill } from '../arch/model'
import { selectChangedFile } from '../actions'
import { Glyph } from '../components/glyphs'
import type { Derived } from '../derived'
import { stepLabel } from '../labels'
import { seekStep } from '../playhead'
import { setState, useTrace } from '../store'
import { pickBeat, pickReview, useCurrentBeat, type ReviewModel } from './model'
import { BEAT_GLYPH } from './ReviewBoard'
import { PrAreaDetail, PrBody } from '../pr/PrPanel'

const KIND_ORDER: ChangeKind[] = ['added', 'modified', 'deleted', 'renamed', 'other']
const BEAT_ORDER: BeatKind[] = ['explore', 'edit', 'check', 'run', 'ask', 'skill', 'delegate', 'error']
const STEP_LIMIT = 60

function FileRow({ file }: { file: AreaFile }): ReactElement {
  const dir = dirname(file.path)
  const kind = file.kind ?? (file.edits > 0 ? 'touched-edit' : 'touched-read')
  const word = file.kind ? CHANGE_INFO[file.kind].short : file.edits > 0 ? 'EDIT' : 'READ'
  const body = (
    <>
      <span className="rp-kind" data-kind={kind}>
        {word}
      </span>
      <span className="rp-file-name">
        {dir !== '.' && <span className="cf-dir">{dir}/</span>}
        {basename(file.path)}
      </span>
      <span className="rp-file-rec">
        {file.reads + file.edits > 0 ? `${file.edits}e ${file.reads}r` : 'not named'}
        {file.failures > 0 && <span className="rp-fail"> · {file.failures} failed</span>}
      </span>
    </>
  )
  if (!file.change) {
    return (
      <li className="rp-file" title={`${file.path}: touched in the session, not in the comparison`}>
        {body}
      </li>
    )
  }
  return (
    <li>
      <button type="button" className="rp-file" onClick={() => selectChangedFile(file.path)} title={`Open the diff of ${file.path}`}>
        {body}
      </button>
    </li>
  )
}

function BeatRow({ review, index, current }: { review: Review; index: number; current: number }): ReactElement {
  const beat = review.beats[index]
  return (
    <li>
      <button type="button" className="rp-beat" data-kind={beat.kind} aria-current={index === current ? 'step' : undefined} onClick={() => pickBeat(review, index)}>
        <Glyph name={BEAT_GLYPH[beat.kind]} size={13} />
        <span className="rp-beat-title">
          {BEAT_INFO[beat.kind].label}: {beat.title}
        </span>
        <span className="rp-beat-n">{beat.steps.length}</span>
      </button>
    </li>
  )
}

function Verification({ review }: { review: Review }): ReactElement {
  const v = review.verification
  if (v.lastEdit < 0) {
    return <p className="note">No recorded edit, so there is nothing to check a later run against.</p>
  }
  if (v.after < 0) {
    return (
      <div className="callout callout-amber" role="note">
        <Glyph name="alert" size={16} />
        <div>
          <p className="callout-title">No recorded check after the last edit</p>
          <p>
            No command that looks like a test, build or lint ran after the last recorded edit. <span className="tag">Heuristic</span> Matched by command wording; checks may have run elsewhere.
          </p>
        </div>
      </div>
    )
  }
  const failed = v.afterStatus === 'failed'
  return (
    <div className={`callout ${failed ? 'callout-amber' : 'callout-plain'}`} role="note">
      <Glyph name={failed ? 'alert' : 'check'} size={16} />
      <div>
        <p className="callout-title">{failed ? 'The check after the last edit failed' : 'A check ran after the last edit'}</p>
        <p>
          Recorded as {v.afterStatus ?? 'unknown'}. <span className="tag">Heuristic</span> A passing run is not coverage: it does not show which files it exercised.
        </p>
        <button type="button" className="link-button" onClick={() => seekStep(v.after)}>
          Go to that step
        </button>
      </div>
    </div>
  )
}

function Summary({ review, demo }: { review: Review; demo: boolean }): ReactElement {
  const set = useTrace((s) => s.changes.set)
  const current = useCurrentBeat(review)
  const totals = set ? set.files.reduce((t, f) => ({ add: t.add + (f.additions ?? 0), del: t.del + (f.deletions ?? 0) }), { add: 0, del: 0 }) : null
  const kinds = KIND_ORDER.map((k) => ({ k, n: review.areas.reduce((s, a) => s + a.counts[k], 0) })).filter((x) => x.n > 0)
  return (
    <>
      {demo && <p className="note rp-demo">Fictional demo session and repository. Nothing here describes real work.</p>}
      <h3 className="sec-title">What changed</h3>
      {set ? (
        <>
          <p className="rp-lead">
            {plural(set.files.length, 'file')} in {plural(review.areas.filter((a) => a.changed > 0).length, 'area')}
            {totals && (
              <span className="review-delta">
                {' '}
                <span className="add">+{totals.add}</span> <span className="del">−{totals.del}</span>
              </span>
            )}
          </p>
          <ul className="rp-kinds">
            {kinds.map(({ k, n }) => (
              <li key={k}>
                <span className="rp-kind" data-kind={k}>
                  {CHANGE_INFO[k].short}
                </span>
                {n} {CHANGE_INFO[k].label.toLowerCase()}
              </li>
            ))}
          </ul>
          <p className="note">
            From Git, base against head. {plural(review.named.length, 'changed file')} named by a recorded step, {review.unnamed.length} not.
            {review.unnamed.length > 0 ? ' Those may have changed outside this session.' : ''} A name in the log is an association, not proof the session made that change.
          </p>
          {review.editedNotChanged.length > 0 && (
            <p className="note">
              {plural(review.editedNotChanged.length, 'file')} edited in the session but not in this comparison: {review.editedNotChanged.slice(0, 3).map(basename).join(', ')}
              {review.editedNotChanged.length > 3 ? '…' : ''}. Reverted, outside the repository, or outside the compared range.
            </p>
          )}
        </>
      ) : (
        <p className="note">No comparison yet. Pick a repository and range on the left to see the net changes.</p>
      )}

      <h3 className="sec-title">How the session went</h3>
      <p className="rp-lead">
        {plural(review.chapters.length, 'request')}, {plural(review.beats.length, 'beat')}
      </p>
      <ul className="rp-tally" aria-label="Beats by kind">
        {BEAT_ORDER.filter((k) => review.counts[k] > 0).map((k) => (
          <li key={k} data-kind={k} title={BEAT_INFO[k].blurb}>
            <Glyph name={BEAT_GLYPH[k]} size={12} />
            {review.counts[k]} {BEAT_INFO[k].label.toLowerCase()}
          </li>
        ))}
      </ul>
      <p className="note">
        {plural(review.questions, 'question')} to the user, {plural(review.failures, 'failed step')}, {plural(review.retries, 'retry', 'retries')}. Beats group consecutive recorded steps; quiet gaps between them are skipped, not explained.
      </p>
      <ol className="rp-chapters">
        {review.chapters.map((c) => (
          <li key={c.index}>
            <button type="button" className="rp-chapter" onClick={() => c.beats.length > 0 && pickBeat(review, c.beats[0])} aria-current={c.beats.includes(current) ? 'step' : undefined}>
              <span className="journey-num">{c.index + 1}</span>
              <span className="rp-chapter-title">{c.title}</span>
              <span className="rp-beat-n">{c.beats.length}</span>
            </button>
          </li>
        ))}
      </ol>

      <h3 className="sec-title">Verification</h3>
      <Verification review={review} />

      <h3 className="sec-title">Areas</h3>
      <ul className="rp-areas">
        {review.areas.map((a) => (
          <li key={a.key}>
            <button type="button" className="rp-area" onClick={() => pickReview({ kind: 'area', key: a.key })}>
              <span className="rp-area-name">{a.label}</span>
              <span className="rp-area-n">
                {a.changed > 0 ? `${a.changed} changed` : 'touched only'}
                {a.failures > 0 && <span className="rp-fail"> · {a.failures} failed</span>}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </>
  )
}

function AreaDetail({ review, area }: { review: Review; area: Area }): ReactElement {
  const current = useCurrentBeat(review)
  return (
    <>
      <p className="rp-lead">
        {plural(area.changed, 'changed file')}
        {area.changed > 0 && (
          <span className="review-delta">
            {' '}
            <span className="add">+{area.added}</span> <span className="del">−{area.removed}</span>
          </span>
        )}
      </p>
      <p className="note">
        Recorded here: {plural(area.edits, 'edit')}, {plural(area.reads, 'read')}
        {area.failures > 0 ? `, ${plural(area.failures, 'failure')}` : ''}.
      </p>
      <h3 className="sec-title">Files</h3>
      <ul className="rp-files">
        {area.files.map((f) => (
          <FileRow key={f.path} file={f} />
        ))}
      </ul>
      <h3 className="sec-title">Beats that named it</h3>
      {area.beats.length === 0 ? (
        <p className="empty-note">No recorded step names a file here. These changes may have been made outside this session.</p>
      ) : (
        <ol className="rp-beats">
          {area.beats.map((b) => (
            <BeatRow key={b} review={review} index={b} current={current} />
          ))}
        </ol>
      )}
    </>
  )
}

function StepRow({ step, index, t0, current }: { step: TraceStep; index: number; t0: number; current: boolean }): ReactElement {
  const failed = step.status === 'failed'
  return (
    <li>
      <button type="button" className="evidence-row" data-tone={failed ? 'fail' : step.kind === 'edit' ? 'edit' : step.kind === 'read' ? 'read' : 'ok'} aria-current={current ? 'step' : undefined} onClick={() => seekStep(index)}>
        <span className="evidence-mark">
          <Glyph name={failed ? 'close' : step.kind === 'edit' ? 'pencil' : step.kind === 'read' ? 'eye' : 'check'} size={14} title={failed ? 'Failed' : stepLabel(step)} />
        </span>
        <span className="evidence-main">
          <span className="evidence-title">{step.title}</span>
          <span className="evidence-sub">
            {stepLabel(step)}
            {step.lines ? ` · +${step.lines.add} −${step.lines.del}` : ''}
          </span>
        </span>
        <span className="evidence-time">{formatOffset(step.t0 - t0)}</span>
      </button>
    </li>
  )
}

function BeatDetail({ review, beat, index, derived }: { review: Review; beat: Beat; index: number; derived: Derived }): ReactElement {
  const selected = useTrace((s) => s.selected)
  const set = useTrace((s) => s.changes.set)
  const changedPaths = new Set(set?.files.map((f) => f.path) ?? [])
  const areaFiles = new Map<string, AreaFile>()
  for (const a of review.areas) for (const f of a.files) if (f.beats.includes(index)) areaFiles.set(f.path, f)
  const shown = beat.steps.slice(0, STEP_LIMIT)
  return (
    <>
      <p className="rp-lead">
        {BEAT_INFO[beat.kind].label} · chapter {beat.chapter + 1} · <ProvPill value={beat.provenance} />
      </p>
      <p className="note">{BEAT_INFO[beat.kind].blurb}</p>
      <div className="rp-nav">
        <button type="button" className="button" disabled={index === 0} onClick={() => pickBeat(review, index - 1)}>
          <Glyph name="left" size={13} /> Previous
        </button>
        <button type="button" className="button" disabled={index >= review.beats.length - 1} onClick={() => pickBeat(review, index + 1)}>
          Next <Glyph name="right" size={13} />
        </button>
        <button
          type="button"
          className="button"
          onClick={() => {
            seekStep(beat.steps[0])
            setState({ tab: 'process' })
          }}
        >
          Open in Process
        </button>
      </div>
      <h3 className="sec-title">Recorded steps</h3>
      <ul className="evidence-list" aria-label="Recorded steps of this beat">
        {shown.map((s) => (
          <StepRow key={s} step={derived.steps[s]} index={s} t0={derived.t0} current={s === selected} />
        ))}
      </ul>
      {beat.steps.length > shown.length && <p className="note">Showing the first {shown.length} of {beat.steps.length} steps.</p>}
      {areaFiles.size > 0 && (
        <>
          <h3 className="sec-title">Files it named</h3>
          <ul className="rp-files">
            {[...areaFiles.values()].map((f) => (
              <FileRow key={f.path} file={f} />
            ))}
          </ul>
          <p className="note">{[...areaFiles.keys()].filter((p) => changedPaths.has(p)).length > 0 ? 'Changed files open their diff. ' : ''}Matched by recorded path.</p>
        </>
      )}
    </>
  )
}

/** Shown in place of the file review whenever no changed file is open. */
export function ReviewPanel({ model, derived }: { model: ReviewModel; derived: Derived }): ReactElement {
  const pick = useTrace((s) => s.reviewPick)
  const demo = useTrace((s) => s.session?.source.kind === 'demo')
  const pr = useTrace((s) => s.pr.opened)
  const { review } = model
  const area = pick?.kind === 'area' ? review.areas.find((a) => a.key === pick.key) : undefined
  // A pull request has no recorded steps, so there are no beats to pick.
  const beat = !pr && pick?.kind === 'beat' ? review.beats[pick.index] : undefined
  const title = area ? area.label : beat ? beat.title : pr ? `Pull request #${pr.snapshot.ref.number}` : 'Review'
  return (
    <section className="panel review review-panel" aria-label={pr ? 'Pull request review' : 'Review summary'}>
      <div className="panel-head rp-head">
        {(area || beat) && (
          <button type="button" className="icon-button" aria-label={pr ? 'Back to the pull request' : 'Back to the summary'} onClick={() => pickReview(null)}>
            <Glyph name="left" size={14} />
          </button>
        )}
        <h2 title={title}>{title}</h2>
      </div>
      <div className={pr && !area ? 'rp-body rp-body-pr' : 'rp-body'}>
        {pr ? (
          area ? (
            <PrAreaDetail area={area} />
          ) : (
            <PrBody model={model} />
          )
        ) : area ? (
          <AreaDetail review={review} area={area} />
        ) : beat && pick?.kind === 'beat' ? (
          <BeatDetail review={review} beat={beat} index={pick.index} derived={derived} />
        ) : (
          <Summary review={review} demo={demo} />
        )}
      </div>
    </section>
  )
}
