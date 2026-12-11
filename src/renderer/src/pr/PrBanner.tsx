// A pull request revision is a pinned pair of GitHub commits, not a local session. This banner says so on every view that
// shows one, names the revision, and holds the explicit actions: ask GitHub whether it moved, re-pin, close.
import type { ReactElement, ReactNode } from 'react'
import { plural } from '@core/format'
import { shortSha } from '@core/pr'
import { totalsDisagree } from '@core/prBrief'
import { checkRevision, closePullRequest, reopenPullRequest, repinPullRequest } from '../prActions'
import { Glyph } from '../components/glyphs'
import { useTrace } from '../store'
import { SourceLink, When } from './parts'
import { usePrOpened } from './usePr'

interface Notice {
  id: string
  tone: 'info' | 'warn'
  alert?: boolean
  text: ReactNode
  action?: ReactNode
}

const STATE_WORDS = { open: 'Open', closed: 'Closed', merged: 'Merged' } as const

export function PrBanner(): ReactElement | null {
  const opened = usePrOpened()
  const check = useTrace((s) => s.pr.check)
  const work = useTrace((s) => s.pr.work)
  const released = useTrace((s) => s.pr.released)
  if (!opened) return null

  const { snapshot } = opened
  const live = check.result
  const busy = work.status !== 'idle'
  // GitHub names the repository the head commit lives in. A different one is a fork: its files are still read through this repository.
  const fork = snapshot.headRepository !== null && snapshot.headRepository.toLowerCase() !== `${snapshot.ref.owner}/${snapshot.ref.repo}`.toLowerCase() ? snapshot.headRepository : null
  const notices: Notice[] = []

  if (released) {
    notices.push({
      id: 'released',
      tone: 'warn',
      alert: true,
      text: 'TRACE no longer holds this revision (it keeps the four most recently opened). Open it again to keep reading its files and discussion.',
      action: (
        <button type="button" className="button" disabled={busy} onClick={() => void reopenPullRequest()}>
          Open again
        </button>
      )
    })
  }
  if (check.error) notices.push({ id: 'check-error', tone: 'warn', alert: true, text: `Could not ask GitHub whether this revision moved. ${check.error.message}` })
  if (work.error && !released) notices.push({ id: 'work-error', tone: 'warn', alert: true, text: `Could not re-pin. ${work.error.message}` })
  if (live?.headMoved) {
    notices.push({
      id: 'head-moved',
      tone: 'warn',
      text: (
        <>
          GitHub has newer commits. You are still reading <code>{shortSha(live.pinnedHeadSha)}</code>; the live head is <code>{shortSha(live.liveHeadSha)}</code>. Review threads written on the newer commits show as &ldquo;Other revision&rdquo;. Re-pin to review
          the newer commits.
        </>
      ),
      action: (
        <button type="button" className="button" disabled={busy} onClick={() => void repinPullRequest()}>
          Re-pin to the new head
        </button>
      )
    })
  } else if (live?.baseMoved) {
    notices.push({
      id: 'base-moved',
      tone: 'info',
      text: (
        <>
          The base branch has moved to <code>{shortSha(live.liveBaseSha)}</code>. This revision still compares against <code>{shortSha(live.pinnedBaseSha)}</code>, so its diff has not changed.
        </>
      )
    })
  }
  if (live && live.state !== snapshot.state) notices.push({ id: 'state', tone: 'info', text: `On GitHub this pull request is now ${live.state}. It was ${snapshot.state} when pinned.` })
  if (live && !live.headMoved && !live.baseMoved && live.state === snapshot.state) notices.push({ id: 'current', tone: 'info', text: 'This revision is still the latest on GitHub.' })
  if (snapshot.listed.truncated) {
    notices.push({
      id: 'partial',
      tone: 'warn',
      text: `Partial file list: GitHub returned ${snapshot.listed.files.toLocaleString('en-US')} of ${snapshot.counts.files.toLocaleString('en-US')} changed files (it lists at most 3,000). Counts of changed files here describe the listed files only.`
    })
  }
  if (totalsDisagree(snapshot.counts, opened.changes.totals, snapshot.listed.truncated)) {
    const { totals } = opened.changes
    const uncounted = opened.changes.files.filter((f) => f.additions === null).length
    notices.push({
      id: 'totals-differ',
      tone: 'info',
      text: `GitHub counts +${snapshot.counts.additions.toLocaleString('en-US')} −${snapshot.counts.deletions.toLocaleString('en-US')} for the whole pull request, but the file list it returned adds up to +${totals.additions.toLocaleString('en-US')} −${totals.deletions.toLocaleString('en-US')}. ${
        uncounted > 0 ? `${plural(uncounted, 'listed file')} came with no line counts, which may account for the difference.` : 'GitHub does not say why they differ.'
      } The figures above are GitHub's totals; the brief and the file list count the files.`
    })
  }

  return (
    <section className="pr-banner" aria-label="Pull request revision" data-state={released ? 'released' : live?.headMoved ? 'moved' : 'pinned'}>
      <div className="pr-banner-row">
        <span className="pr-banner-kind">
          <Glyph name="repo" size={14} />
          <span>GitHub pull request revision</span>
          <span className="pr-banner-not">not a local session</span>
        </span>
        <span className="pr-banner-title" title={snapshot.title}>
          <strong>{snapshot.key}</strong> {snapshot.title}
        </span>
        <span className="pr-banner-facts">
          <span className="pr-banner-chip" data-state={snapshot.state}>
            {snapshot.draft ? 'Draft' : STATE_WORDS[snapshot.state]}
          </span>
          <span title={`Base ${snapshot.baseSha}`}>
            base <code>{shortSha(snapshot.baseSha)}</code>
          </span>
          <span aria-hidden="true">→</span>
          <span title={`Head ${snapshot.headSha}${fork ? ` in ${fork}` : ''}`}>
            head <code>{shortSha(snapshot.headSha)}</code>
            {fork && <> from {fork}</>}
          </span>
          <When iso={snapshot.pinnedAt} prefix="pinned" />
          <span>
            {plural(snapshot.counts.files, 'file')} <span className="add">+{snapshot.counts.additions.toLocaleString('en-US')}</span> <span className="del">−{snapshot.counts.deletions.toLocaleString('en-US')}</span>
          </span>
        </span>
        <span className="pr-banner-actions">
          <SourceLink url={snapshot.url} title="Open this pull request on GitHub">
            GitHub
          </SourceLink>
          <button type="button" className="button" disabled={check.status === 'checking' || busy} onClick={() => void checkRevision()} title="Ask GitHub whether the pull request has newer commits. Nothing on screen changes.">
            {check.status === 'checking' ? 'Checking…' : 'Check for new commits'}
          </button>
          <button type="button" className="button" disabled={busy} onClick={() => void repinPullRequest()} title="Read the pull request again at its current base and head">
            {work.status === 'repinning' ? 'Re-pinning…' : 'Re-pin'}
          </button>
          <button type="button" className="button" disabled={work.status === 'repinning'} onClick={closePullRequest} title="Close this revision and go back to the session">
            Close
          </button>
        </span>
      </div>
      {notices.map((n) => (
        <div key={n.id} className="pr-banner-notice" data-tone={n.tone} role={n.alert ? 'alert' : 'status'}>
          <Glyph name={n.tone === 'warn' ? 'alert' : 'info'} size={14} />
          <span>{n.text}</span>
          {n.action}
        </div>
      ))}
    </section>
  )
}
