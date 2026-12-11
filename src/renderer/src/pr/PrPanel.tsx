// What the right panel shows for a pull request when no file is open: a brief of what changed, and the review feedback.
// The brief keeps three layers apart and labels each one. Counts come from GitHub's file list (a record), import links
// come from the architecture map of the pinned head (derived), and the reading route is a suggestion built from both
// (a heuristic). Nothing here scores risk or impact, and nothing guesses what the author or an agent meant to do.
import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { plural } from '@core/format'
import { basename, dirname } from '@core/paths'
import { PR_LIMITS, shortSha, type PrOpened } from '@core/pr'
import { ROUTE_GROUPS, buildChangeBrief, buildReadingRoute, buildRelationships, routeRule, totalsDisagree, type PrRouteGroup } from '@core/prBrief'
import { CHANGE_INFO, type Area, type ChangeKind } from '@core/review'
import { selectChangedFile } from '../actions'
import { Glyph } from '../components/glyphs'
import { openMap, retryMap } from '../mapActions'
import { clearFocus, setPrView, showPrDialog } from '../prActions'
import { pickReview, type ReviewModel } from '../review/model'
import { useTrace } from '../store'
import { FeedbackList } from './FeedbackList'
import { MentionBadge, PinBadge, PrPill, mentionWords, pinWords } from './parts'
import { FocusedDetail } from './ThreadPanel'
import { useMentionIndex, usePrPins } from './usePr'

const KIND_ORDER: ChangeKind[] = ['added', 'modified', 'deleted', 'renamed', 'other']
const ROUTE_FIRST = 25
const ROUTE_MORE = 50
const AREA_FIRST = 100
const AREA_MORE = 100

let returning = false

/** The next time the pull request panel appears it takes keyboard focus, as after leaving a file to come back to the list. */
export function returnToList(): void {
  returning = true
}

function Delta({ add, del }: { add: number; del: number }): ReactElement {
  return (
    <span className="review-delta">
      <span className="add">+{add.toLocaleString('en-US')}</span> <span className="del">−{del.toLocaleString('en-US')}</span>
    </span>
  )
}

/** Line counts of a group of files. Files GitHub gave no counts for are named, never added up as +0 −0. */
function GroupDelta({ files, uncounted, add, del }: { files: number; uncounted: number; add: number; del: number }): ReactElement {
  if (uncounted >= files) return <>no line counts</>
  return (
    <>
      <Delta add={add} del={del} />
      {uncounted > 0 && ` and ${uncounted} without counts`}
    </>
  )
}

function FileButton({ path, note }: { path: string; note?: string }): ReactElement {
  const dir = dirname(path)
  return (
    <button type="button" className="rp-file" onClick={() => selectChangedFile(path)} title={`Open the diff of ${path}`}>
      <span className="rp-file-name">
        {dir !== '.' && <span className="cf-dir">{dir}/</span>}
        {basename(path)}
      </span>
      {note && <span className="rp-file-rec">{note}</span>}
    </button>
  )
}

// --- What changed (GitHub record) ----------------------------------------------------------------------------------------

function WhatChanged({ opened, model }: { opened: PrOpened; model: ReviewModel }): ReactElement {
  const { snapshot, changes } = opened
  const brief = useMemo(() => buildChangeBrief(changes.files, { areaOf: model.areaOf }), [changes.files, model.areaOf])
  const areaCount = brief.areas.length + brief.moreAreas
  const kinds = KIND_ORDER.filter((k) => brief.kinds[k] > 0)
  const disagree = totalsDisagree(snapshot.counts, changes.totals, snapshot.listed.truncated)
  return (
    <section className="pr-section" aria-labelledby="pr-what-title">
      <h3 className="sec-title pr-section-title" id="pr-what-title">
        What changed <PrPill value="github" />
      </h3>
      {brief.files === 0 ? (
        <p className="empty-note">GitHub lists no changed files for this pull request.</p>
      ) : (
        <>
          <p className="rp-lead">
            {plural(brief.files, 'file')} in {plural(areaCount, 'area')} <GroupDelta files={brief.files} uncounted={brief.uncounted} add={brief.additions} del={brief.deletions} />
          </p>
          <ul className="rp-kinds">
            {kinds.map((k) => (
              <li key={k}>
                <span className="rp-kind" data-kind={k}>
                  {CHANGE_INFO[k].short}
                </span>
                {brief.kinds[k]} {CHANGE_INFO[k].label.toLowerCase()}
              </li>
            ))}
          </ul>
        </>
      )}
      {snapshot.listed.truncated && (
        <div className="callout callout-amber" role="note">
          <Glyph name="alert" size={16} />
          <div>
            <p className="callout-title">A partial list of files</p>
            <p>
              GitHub reports {snapshot.counts.files.toLocaleString('en-US')} changed files but lists at most {PR_LIMITS.maxFiles.toLocaleString('en-US')}. This brief, the board and the route cover the {snapshot.listed.files.toLocaleString('en-US')} it listed. GitHub
              counts +{snapshot.counts.additions.toLocaleString('en-US')} −{snapshot.counts.deletions.toLocaleString('en-US')} for the whole pull request.
            </p>
          </div>
        </div>
      )}
      <p className="note">
        Counted from GitHub&apos;s file list, base {shortSha(snapshot.baseSha)} to head {shortSha(snapshot.headSha)}.
        {disagree ? ` GitHub's own total for the whole pull request is +${snapshot.counts.additions.toLocaleString('en-US')} −${snapshot.counts.deletions.toLocaleString('en-US')}, which is not what these files add up to.` : ''}
        {brief.tests > 0 ? ` ${plural(brief.tests, 'file')} ${brief.tests === 1 ? 'sits' : 'sit'} in test folders or ${brief.tests === 1 ? 'has a' : 'have'} test-like ${brief.tests === 1 ? 'name' : 'names'}, matched by path only.` : ''}
        {brief.uncounted > 0 ? ` ${plural(brief.uncounted, 'file')} ${brief.uncounted === 1 ? 'has' : 'have'} no line counts from GitHub (binary, empty, or past GitHub's diff limits), so the totals leave them out.` : ''}
      </p>
      {brief.areas.length > 0 && (
        <>
          <p className="pr-subtitle">Largest areas</p>
          <ul className="rp-areas">
            {brief.areas.map((a) => (
              <li key={a.key}>
                <button type="button" className="rp-area" onClick={() => pickReview({ kind: 'area', key: a.key })} title={`Show the files of ${a.label} on the board`}>
                  <span className="rp-area-name">{a.label}</span>
                  <span className="rp-area-n">
                    {plural(a.files, 'file')} <GroupDelta files={a.files} uncounted={a.uncounted} add={a.additions} del={a.deletions} />
                  </span>
                </button>
              </li>
            ))}
          </ul>
          {brief.moreAreas > 0 && <p className="note">{plural(brief.moreAreas, 'smaller area')} on the board.</p>}
        </>
      )}
    </section>
  )
}

// --- How the changed files relate (derived) ------------------------------------------------------------------------------

function Relationships({ opened, model }: { opened: PrOpened; model: ReviewModel }): ReactElement {
  const status = useTrace((s) => s.archMap.status)
  const error = useTrace((s) => s.archMap.error)
  const { snapshot, changes } = opened
  const rel = useMemo(() => buildRelationships(changes.files, model.map), [changes.files, model.map])
  let body: ReactElement
  if (rel.basis === 'imports') {
    body = (
      <>
        <p className="rp-lead">
          {plural(rel.edges, 'import link')} join {plural(rel.linked, 'changed file')} to each other
        </p>
        {rel.top.length > 0 ? (
          <>
            <p className="pr-subtitle">Changed files that other changed files import most</p>
            <ul className="rp-files">
              {rel.top.map((t) => (
                <li key={t.path}>
                  <FileButton path={t.path} note={`imported by ${t.importedBy}`} />
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p className="note">No changed file imports another changed file.</p>
        )}
        <p className="note">
          Read from TRACE&apos;s analysis of the pinned head. Imports that are built at run time or generated are not seen.{' '}
          <button type="button" className="link-button" onClick={() => void openMap()}>
            Open the Architecture tab
          </button>
        </p>
      </>
    )
  } else if (!snapshot.architecture.available) {
    body = (
      <div className="callout callout-plain" role="note">
        <Glyph name="info" size={16} />
        <div>
          <p className="callout-title">Import links need a local clone</p>
          <p>{snapshot.architecture.note}</p>
          <button type="button" className="link-button" onClick={showPrDialog}>
            Choose a local clone…
          </button>
        </div>
      </div>
    )
  } else if (status === 'locating' || status === 'loading' || status === 'idle') {
    body = (
      <p className="note" role="status">
        Reading the architecture of the pinned head to find import links…
      </p>
    )
  } else if (status === 'error') {
    body = (
      <div className="error-note" role="alert">
        {error ?? 'The architecture could not be read.'}
        <div className="state-actions">
          <button type="button" className="button" onClick={() => void retryMap()}>
            Try again
          </button>
        </div>
      </div>
    )
  } else {
    body = <p className="note">No architecture map is loaded for this revision, so no import links are shown.</p>
  }
  return (
    <section className="pr-section" aria-labelledby="pr-rel-title">
      <h3 className="sec-title pr-section-title" id="pr-rel-title">
        How the changed files relate <PrPill value="derived" />
      </h3>
      {body}
    </section>
  )
}

// --- Suggested reading route (heuristic) ---------------------------------------------------------------------------------

function ReadingRoute({ opened, model }: { opened: PrOpened; model: ReviewModel }): ReactElement {
  const [limit, setLimit] = useState(ROUTE_FIRST)
  const files = opened.changes.files
  const route = useMemo(() => buildReadingRoute(files, model.map, model.areaOf), [files, model.map, model.areaOf])
  const shown = route.stops.slice(0, limit)
  const groups: { group: PrRouteGroup; start: number; stops: typeof shown }[] = []
  shown.forEach((stop, i) => {
    const last = groups[groups.length - 1]
    if (last && last.group === stop.group) last.stops.push(stop)
    else groups.push({ group: stop.group, start: i + 1, stops: [stop] })
  })
  const totals = useMemo(() => {
    const out: Record<PrRouteGroup, number> = { code: 0, test: 0, other: 0, removed: 0 }
    for (const s of route.stops) out[s.group] += 1
    return out
  }, [route])
  return (
    <section className="pr-section" aria-labelledby="pr-route-title">
      <h3 className="sec-title pr-section-title" id="pr-route-title">
        Suggested reading route <PrPill value="heuristic" />
      </h3>
      {route.stops.length === 0 ? (
        <p className="empty-note">There are no changed files to order.</p>
      ) : (
        <>
          <p className="note">
            {routeRule(route.basis)} It is an order to read in, not a ranking of importance or risk.
          </p>
          {groups.map((g) => (
            <div key={`${g.group}:${g.start}`} className="pr-route-group">
              <p className="pr-subtitle">
                {ROUTE_GROUPS[g.group]} <span className="count">{totals[g.group]}</span>
              </p>
              <ol className="rp-files pr-route" start={g.start}>
                {g.stops.map((s) => (
                  <li key={s.path}>
                    <FileButton path={s.path} note={route.basis === 'imports' && (s.imports > 0 || s.importedBy > 0) ? `imports ${s.imports} · imported by ${s.importedBy}` : undefined} />
                  </li>
                ))}
              </ol>
            </div>
          ))}
          {route.stops.length > shown.length && (
            <div className="state-actions">
              <button type="button" className="button" onClick={() => setLimit(limit + ROUTE_MORE)}>
                Show {Math.min(ROUTE_MORE, route.stops.length - shown.length)} more of {route.stops.length - shown.length} left
              </button>
            </div>
          )}
        </>
      )}
    </section>
  )
}

// --- The author's description --------------------------------------------------------------------------------------------

function Description({ opened }: { opened: PrOpened }): ReactElement {
  const { snapshot } = opened
  const text = snapshot.description.text.trim()
  return (
    <details className="pr-description">
      <summary>
        Description by {snapshot.author ? snapshot.author.login : 'an account GitHub no longer shows'} <span className="tag">Author&apos;s words</span>
      </summary>
      {text ? <pre className="pr-text">{text}</pre> : <p className="note">The pull request has no description.</p>}
      {snapshot.description.truncated && <p className="note">Only the first part of the description is shown. Read the rest on GitHub.</p>}
      <p className="pr-hint">Written by the author. TRACE has not checked it against the changes.</p>
    </details>
  )
}

function Brief({ opened, model }: { opened: PrOpened; model: ReviewModel }): ReactElement {
  return (
    <>
      <WhatChanged opened={opened} model={model} />
      <Relationships opened={opened} model={model} />
      <ReadingRoute opened={opened} model={model} />
      <Description opened={opened} />
    </>
  )
}

// --- The panel ---------------------------------------------------------------------------------------------------------------

/** The pull request's brief and feedback. A comment that is not tied to a file opens here, in place of the list. */
export function PrBody({ model }: { model: ReviewModel }): ReactElement | null {
  const opened = useTrace((s) => s.pr.opened)
  const view = useTrace((s) => s.pr.view)
  const focus = useTrace((s) => s.pr.focus)
  const [takeFocus, setTakeFocus] = useState(false)
  const root = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!returning) return
    returning = false
    setTakeFocus(true)
  }, [])

  useEffect(() => {
    if (!takeFocus) return
    if (view === 'brief') root.current?.focus({ preventScroll: true })
    setTakeFocus(false)
  }, [takeFocus, view])

  if (!opened) return null
  const { feedback } = opened.snapshot
  const total = feedback.threads + feedback.discussion + feedback.reviews

  if (focus && focus.path === null) {
    return (
      <div className="pr-body" ref={root} tabIndex={-1}>
        <FocusedDetail
          onBack={() => {
            setTakeFocus(true)
            clearFocus()
          }}
        />
      </div>
    )
  }

  return (
    <div className="pr-body" ref={root} tabIndex={-1}>
      <div className="segmented pr-views" role="group" aria-label="Pull request views">
        <button type="button" aria-pressed={view === 'brief'} onClick={() => setPrView('brief')}>
          Change brief
        </button>
        <button
          type="button"
          aria-pressed={view === 'feedback'}
          aria-label={`Review feedback, ${total} on GitHub: ${plural(feedback.threads, 'inline thread')}, ${plural(feedback.discussion, 'discussion comment')}, ${plural(feedback.reviews, 'review summary', 'review summaries')}`}
          onClick={() => setPrView('feedback')}
        >
          Review feedback <span className="count">{total}</span>
        </button>
      </div>
      {view === 'brief' ? <Brief opened={opened} model={model} /> : <FeedbackList takeFocus={takeFocus} />}
    </div>
  )
}

/** One board area of the pull request: its changed files, with the review threads loaded for each. */
export function PrAreaDetail({ area }: { area: Area }): ReactElement {
  const pins = usePrPins().byPath
  const mentions = useMentionIndex()
  const [limit, setLimit] = useState(AREA_FIRST)
  const shown = area.files.slice(0, limit)
  const uncounted = area.files.filter((f) => f.change && (f.change.additions === null || f.change.deletions === null)).length
  return (
    <>
      <p className="rp-lead">
        {plural(area.changed, 'changed file')}
        {area.changed > 0 && (
          <>
            {' '}
            <GroupDelta files={area.changed} uncounted={uncounted} add={area.added} del={area.removed} />
          </>
        )}
      </p>
      <p className="note">
        <PrPill value="github" /> Counted from GitHub&apos;s file list. The area is a folder, or the part of the architecture map the file sits in.
      </p>
      <h3 className="sec-title">Files</h3>
      <ul className="rp-files" aria-label={`Changed files in ${area.label}`}>
        {shown.map((f) => {
          const pin = pins.get(f.path)
          const links = mentions.get(f.path)
          const change = f.change
          const delta = change && !change.binary && change.additions !== null ? { add: change.additions, del: change.deletions ?? 0 } : null
          return (
            <li key={f.path}>
              <button
                type="button"
                className="rp-file"
                onClick={() => selectChangedFile(f.path)}
                title={`Open the diff of ${f.path}`}
                aria-label={`${f.path}${pin ? `. ${pinWords(pin)}` : ''}${links ? `. ${mentionWords(links)}` : ''}`}
              >
                <span className="rp-kind" data-kind={f.kind ?? 'other'}>
                  {f.kind ? CHANGE_INFO[f.kind].short : '?'}
                </span>
                <span className="rp-file-name">
                  {dirname(f.path) !== '.' && <span className="cf-dir">{dirname(f.path)}/</span>}
                  {basename(f.path)}
                </span>
                <span className="rp-file-rec">
                  {pin && <PinBadge pin={pin} />}
                  {links && <MentionBadge refs={links} />}
                  {delta ? <Delta add={delta.add} del={delta.del} /> : 'no line counts'}
                </span>
              </button>
            </li>
          )
        })}
      </ul>
      {area.files.length > shown.length && (
        <div className="state-actions">
          <button type="button" className="button" onClick={() => setLimit(limit + AREA_MORE)}>
            Show {Math.min(AREA_MORE, area.files.length - shown.length)} more of {area.files.length - shown.length} left
          </button>
        </div>
      )}
    </>
  )
}
