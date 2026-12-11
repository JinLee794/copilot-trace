// The review feedback of the open pull request as a list: inline threads, discussion comments and review summaries, each
// with the author and state GitHub recorded. It is the keyboard and screen-reader way to every item (the board is a
// picture of the same threads), and it only reads pages GitHub returned: filters, "Load more" and "Load all" act on
// what is loaded, and the list says how much that is. Rows are windowed, so thousands of threads cost one screenful of DOM.
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactElement } from 'react'
import { plural } from '@core/format'
import { basename } from '@core/paths'
import type { PrActorKind, PrNote, PrStream, PrThread } from '@core/pr'
import { DEFAULT_PR_FILTERS, actorKind, countThreads, noteMatches, threadMatches, type PrAuthorFilter, type PrStatusFilter } from '@core/prFeedback'
import { Glyph } from '../components/glyphs'
import { useVirtual } from '../components/hooks'
import { focusNote, focusThread, loadAllFeed, loadFeed, selectStream, setPrFilters, stopLoadAll } from '../prActions'
import { useTrace, type PrFeed } from '../store'
import { ActorBadge, PrPill, ThreadState, When, anchorShort, anchorTag, clip, kindLabelOf, linkedFiles, noteStateWords } from './parts'

const ROW = 72

const STREAMS: ReadonlyArray<{ id: PrStream; label: string; words: string }> = [
  { id: 'threads', label: 'Threads', words: 'Inline review threads' },
  { id: 'discussion', label: 'Discussion', words: 'Discussion comments' },
  { id: 'reviews', label: 'Reviews', words: 'Review summaries' }
]

const NOUN: Record<PrStream, { one: string; many: string }> = {
  threads: { one: 'inline review thread', many: 'inline review threads' },
  discussion: { one: 'discussion comment', many: 'discussion comments' },
  reviews: { one: 'review summary', many: 'review summaries' }
}

interface Entry {
  id: string
  thread: PrThread | null
  note: PrNote | null
}

/** The row last opened in each list, so coming back from a file lands where the person left off. */
const remembered = new Map<string, string>()

function login(actor: { login: string } | null): string {
  return actor ? actor.login : 'Account unavailable'
}

/** What a screen reader says for a row: the full words behind every glyph and colour. */
function rowLabel(entry: Entry): string {
  const { thread, note } = entry
  if (thread) {
    const where = `${thread.anchor.path}, ${anchorShort(thread)}`
    const state = thread.resolved ? 'Resolved' : 'Open'
    return `${login(thread.opener)}, ${kindLabelOf(thread.opener)}. ${state} thread on ${where}. ${plural(thread.commentCount, 'comment')}. ${clip(thread.excerpt, 90)}`
  }
  if (note) {
    const linked = linkedFiles(note)
    return `${login(note.author)}, ${kindLabelOf(note.author)}. ${noteStateWords(note)}. About the pull request, not tied to a file by GitHub.${linked > 0 ? ` Links to ${plural(linked, 'changed file')}.` : ''} ${clip(note.excerpt, 90)}`
  }
  return ''
}

function ThreadRow({ thread }: { thread: PrThread }): ReactElement {
  return (
    <>
      <span className="pr-row-top">
        <ActorBadge actor={thread.opener} />
        <When iso={thread.createdAt} short />
      </span>
      <span className="pr-row-mid">
        <ThreadState thread={thread} />
        <span className="pr-row-where" title={`${thread.anchor.path}, ${anchorShort(thread)}`}>
          <span className="pr-row-file">{basename(thread.anchor.path)}</span>
          <span className="pr-row-line">{anchorTag(thread)}</span>
        </span>
      </span>
      <span className="pr-row-text">{clip(thread.excerpt, 160) || 'No text'}</span>
    </>
  )
}

function NoteRow({ note }: { note: PrNote }): ReactElement {
  const linked = linkedFiles(note)
  return (
    <>
      <span className="pr-row-top">
        <ActorBadge actor={note.author} />
        <When iso={note.createdAt} short />
      </span>
      <span className="pr-row-mid">
        <span className="pr-state-set">
          <span className="pr-state" data-state="note">
            <Glyph name={note.kind === 'review' ? 'flag' : 'bubble'} size={12} />
            {noteStateWords(note)}
          </span>
        </span>
        <span className="pr-row-where">
          {linked > 0 ? (
            <span className="pr-row-line pr-row-links" title="GitHub does not tie this comment to a file. It links to changed files; TRACE matched each link by its path.">
              <Glyph name="link" size={11} />
              <span className="pr-row-links-text">links to {plural(linked, 'changed file')}</span>
            </span>
          ) : (
            <span className="pr-row-line">about the pull request</span>
          )}
        </span>
      </span>
      <span className="pr-row-text">{clip(note.excerpt, 160) || 'No text'}</span>
    </>
  )
}

interface RowsProps {
  entries: readonly Entry[]
  stream: PrStream
  memory: string
  openedId: string | null
  busy: boolean
  /** Put keyboard focus on the list when it appears, as after coming back from an opened item. */
  takeFocus: boolean
}

function Rows({ entries, stream, memory, openedId, busy, takeFocus }: RowsProps): ReactElement {
  const [cursor, setCursor] = useState(() => {
    const at = entries.findIndex((e) => e.id === (openedId ?? remembered.get(memory)))
    return at < 0 ? 0 : at
  })
  const active = Math.min(cursor, entries.length - 1)
  const virtual = useVirtual(entries.length, ROW)
  const { reveal, ref: scroller } = virtual
  const list = useRef<HTMLDivElement | null>(null)
  const attach = useCallback(
    (el: HTMLDivElement | null): void => {
      list.current = el
      scroller(el)
    },
    [scroller]
  )
  const first = useRef(true)
  useEffect(() => {
    reveal(active, first.current)
    first.current = false
  }, [active, reveal])
  useEffect(() => {
    if (takeFocus) list.current?.focus({ preventScroll: true })
  }, [takeFocus])

  const open = (entry: Entry): void => {
    remembered.set(memory, entry.id)
    if (entry.thread) focusThread(entry.thread)
    else if (entry.note) focusNote(entry.note)
  }

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.altKey || e.ctrlKey || e.metaKey) return
    const last = entries.length - 1
    let next = active
    switch (e.key) {
      case 'ArrowDown':
        next = Math.min(last, active + 1)
        break
      case 'ArrowUp':
        next = Math.max(0, active - 1)
        break
      case 'PageDown':
        next = Math.min(last, active + 6)
        break
      case 'PageUp':
        next = Math.max(0, active - 6)
        break
      case 'Home':
        next = 0
        break
      case 'End':
        next = last
        break
      case 'Enter':
      case ' ': {
        const entry = entries[active]
        if (entry) open(entry)
        e.preventDefault()
        return
      }
      default:
        return
    }
    e.preventDefault()
    setCursor(next)
  }

  const rows: ReactElement[] = []
  for (let i = virtual.start; i < virtual.end; i++) {
    const entry = entries[i]
    if (!entry) break
    const isOpened = entry.id === openedId
    rows.push(
      <div
        key={entry.id}
        id={`pr-row-${i}`}
        className="pr-row"
        role="option"
        aria-selected={isOpened}
        aria-label={rowLabel(entry)}
        data-current={isOpened ? '' : undefined}
        data-active={i === active ? '' : undefined}
        data-kind={entry.thread ? 'thread' : 'note'}
        style={{ top: i * ROW }}
        onClick={() => {
          setCursor(i)
          open(entry)
        }}
      >
        {entry.thread ? <ThreadRow thread={entry.thread} /> : entry.note ? <NoteRow note={entry.note} /> : null}
      </div>
    )
  }
  return (
    <div
      className="pr-list"
      ref={attach}
      onScroll={virtual.onScroll}
      role="listbox"
      tabIndex={0}
      aria-label={`${STREAMS.find((s) => s.id === stream)?.words ?? 'Review feedback'}, ${plural(entries.length, 'item')} shown. Arrow keys move, Enter opens.`}
      aria-activedescendant={`pr-row-${active}`}
      aria-busy={busy}
      onKeyDown={onKeyDown}
    >
      <div className="virtual-spacer" style={{ height: virtual.total }}>
        {rows}
      </div>
    </div>
  )
}

interface Tally {
  all: number
  copilot: number
  bot: number
  human: number
}

function tallyKinds(kinds: readonly PrActorKind[]): Tally {
  const out: Tally = { all: kinds.length, copilot: 0, bot: 0, human: 0 }
  for (const k of kinds) if (k === 'copilot' || k === 'bot' || k === 'human') out[k] += 1
  return out
}

function Filters({ stream, threads, notes }: { stream: PrStream; threads: readonly PrThread[]; notes: readonly PrNote[] }): ReactElement {
  const filters = useTrace((s) => s.pr.filters)
  const onThreads = stream === 'threads'
  const authors = useMemo(() => tallyKinds(onThreads ? threads.map((t) => actorKind(t.opener)) : notes.map((n) => actorKind(n.author))), [onThreads, threads, notes])
  const states = useMemo(() => countThreads(threads), [threads])
  return (
    <div className="pr-filters">
      <div className="range">
        <label className="range-field">
          <span>Author</span>
          <select value={filters.author} onChange={(e) => setPrFilters({ author: e.target.value as PrAuthorFilter })}>
            <option value="all">All authors ({authors.all})</option>
            <option value="copilot">Copilot ({authors.copilot})</option>
            <option value="bot">Other bots ({authors.bot})</option>
            <option value="human">Humans ({authors.human})</option>
          </select>
        </label>
        <label className="range-field">
          <span>State</span>
          <select value={onThreads ? filters.status : 'all'} disabled={!onThreads} onChange={(e) => setPrFilters({ status: e.target.value as PrStatusFilter })}>
            <option value="all">All states{onThreads ? ` (${states.all})` : ''}</option>
            <option value="open">Open{onThreads ? ` (${states.open})` : ''}</option>
            <option value="resolved">Resolved{onThreads ? ` (${states.resolved})` : ''}</option>
            <option value="outdated">No current line{onThreads ? ` (${states.outdated})` : ''}</option>
          </select>
        </label>
      </div>
      <p className="pr-hint">
        {onThreads ? 'Counts are of the threads loaded. Filters also apply to the pins on files, the board and the diff.' : 'Open and resolved apply to inline threads only. Author filters also apply to the pins on files and the board, and to the link chips on files.'}
      </p>
    </div>
  )
}

function Skeleton(): ReactElement {
  return (
    <div className="skeleton pr-skeleton" aria-hidden="true">
      <span />
      <span />
      <span />
    </div>
  )
}

/** The three kinds of feedback, the filters, and the windowed list of the one that is chosen. */
export function FeedbackList({ takeFocus = false }: { takeFocus?: boolean }): ReactElement | null {
  const opened = useTrace((s) => s.pr.opened)
  const stream = useTrace((s) => s.pr.stream)
  const filters = useTrace((s) => s.pr.filters)
  const loadAll = useTrace((s) => s.pr.loadAll)
  const threads = useTrace((s) => s.pr.threads)
  const discussion = useTrace((s) => s.pr.discussion)
  const reviews = useTrace((s) => s.pr.reviews)
  const focus = useTrace((s) => s.pr.focus)

  const notes = stream === 'reviews' ? reviews : discussion
  const feed: PrFeed<PrThread> | PrFeed<PrNote> = stream === 'threads' ? threads : notes

  const entries = useMemo<Entry[]>(() => {
    if (stream === 'threads') return threads.items.filter((t) => threadMatches(t, filters)).map((t) => ({ id: t.id, thread: t, note: null }))
    return notes.items.filter((n) => noteMatches(n, filters)).map((n) => ({ id: n.id, thread: null, note: n }))
  }, [stream, threads.items, notes.items, filters])

  if (!opened) return null
  const counts = opened.snapshot.feedback
  const noun = NOUN[stream]
  const loaded = feed.items.length
  const filtered = loaded > 0 && entries.length === 0
  const hiding = filters.author !== 'all' || (stream === 'threads' && filters.status !== 'all')
  const memory = `${opened.snapshot.id}:${stream}`
  const openedId = focus && focus.stream === stream ? focus.id : null
  const retry = (): void => void loadFeed(stream, loaded > 0 && feed.next !== null)

  return (
    <div className="pr-feedback">
      <div className="segmented pr-streams" role="group" aria-label="Kind of feedback">
        {STREAMS.map((s) => (
          <button key={s.id} type="button" aria-pressed={stream === s.id} aria-label={`${s.words}, ${counts[s.id]} on GitHub`} onClick={() => selectStream(s.id)}>
            {s.label} <span className="count">{counts[s.id]}</span>
          </button>
        ))}
      </div>
      <p className="pr-prov">
        <PrPill value="github" />
        <span>Authors, states and times are GitHub&apos;s records. A comment is its author&apos;s claim or question, not a confirmed defect.</span>
      </p>
      <Filters stream={stream} threads={threads.items} notes={notes.items} />

      {feed.status === 'error' && feed.error && (
        <div className="error-note" role="alert">
          {feed.error.message}
          <div className="state-actions">
            <button type="button" className="button" onClick={retry}>
              Try again
            </button>
          </div>
        </div>
      )}

      {feed.status === 'loading' && loaded === 0 && <Skeleton />}

      {feed.status === 'ready' && loaded === 0 && (
        <p className="empty-note" role="status">
          {feed.next !== null
            ? 'Nothing in the pages read so far. Load more to keep looking.'
            : feed.total === 0
              ? `This pull request has no ${noun.many} on GitHub.${stream === 'threads' ? ' No file carries a pin.' : ''}`
              : `GitHub lists ${plural(feed.total, noun.one, noun.many)}, but none is shown${feed.omitted > 0 ? `: ${plural(feed.omitted, 'empty review wrapper')} that only carry inline comments ${feed.omitted === 1 ? 'is' : 'are'} left out` : ''}.`}
        </p>
      )}

      {filtered && (
        <div className="empty-note" role="status">
          <p>{`No loaded ${noun.many} match these filters.`}</p>
          <div className="state-actions">
            <button type="button" className="button" onClick={() => setPrFilters(DEFAULT_PR_FILTERS)}>
              Clear filters
            </button>
          </div>
        </div>
      )}

      {entries.length > 0 && (
        <Rows key={`${memory}:${filters.author}:${filters.status}`} entries={entries} stream={stream} memory={memory} openedId={openedId} busy={feed.status === 'loading'} takeFocus={takeFocus} />
      )}

      {loaded > 0 && (
        <p className="pr-count" role="status">
          {hiding ? `Showing ${entries.length} of ${plural(loaded, noun.one, noun.many)} loaded` : `${plural(loaded, noun.one, noun.many)} loaded`}
          {feed.total > loaded ? ` · ${feed.total} on GitHub` : ''}
          {stream === 'reviews' && feed.omitted > 0 ? ` · ${feed.omitted} empty ${feed.omitted === 1 ? 'wrapper' : 'wrappers'} left out` : ''}
        </p>
      )}
      {feed.next !== null && (
        <div className="pr-more">
          {stream === 'threads' && <p className="pr-hint">Pins on files and the board count only the threads loaded so far.</p>}
          <div className="session-actions">
            <button type="button" className="button" disabled={feed.status === 'loading'} onClick={() => void loadFeed(stream, true)}>
              Load more
            </button>
            {loadAll === stream ? (
              <button type="button" className="button" onClick={stopLoadAll}>
                Stop loading
              </button>
            ) : (
              <button type="button" className="button" disabled={feed.status === 'loading'} onClick={() => void loadAllFeed(stream)}>
                Load all remaining
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
