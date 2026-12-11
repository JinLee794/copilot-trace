// The discussion behind a pin: the threads on the open file, and the full text of whichever one is chosen. Everything
// here is GitHub's record. The text is shown as plain characters (never interpreted as markup), authors and states are
// the ones GitHub returned, and nothing here estimates how serious a comment is.
import { useEffect, useMemo, useRef, type ReactElement } from 'react'
import { plural } from '@core/format'
import { shortSha, type PrComment, type PrNote, type PrNoteDetail, type PrThreadDetail } from '@core/pr'
import { DEFAULT_PR_FILTERS } from '@core/prFeedback'
import { basename } from '@core/paths'
import { Glyph } from '../components/glyphs'
import { focusMention, focusThread, loadFeed, loadMoreComments, retryComments, retryDetail, setPrFilters } from '../prActions'
import { useTrace } from '../store'
import { ActorBadge, CopyLink, MentionState, PrPill, SourceLink, ThreadState, When, anchorShort, anchorTag, anchorWords, clip, kindLabelOf, mentionLabel, mentionPlace, mentionTag, noteStateWords } from './parts'
import { useFileMentions, useFileThreads, useMentionReach } from './usePr'

const FILE_THREAD_LIMIT = 40
const FILE_MENTION_LIMIT = 20
const INDENT_LIMIT = 3

/** GitHub's author association, as words. `NONE` carries no information, so it is not shown. */
function associationWords(value: string | null): string | null {
  if (!value || value === 'NONE') return null
  return value.toLowerCase().replace(/_/g, ' ')
}

function minimizedWords(reason: string | null): string {
  return reason ? `GitHub collapsed this comment as ${reason.toLowerCase().replace(/_/g, ' ')}.` : 'GitHub collapsed this comment.'
}

/** How far each reply is nested: a reply sits one level under the comment it answers, up to a limit the layout can hold. */
function depthsOf(comments: readonly PrComment[]): Map<string, number> {
  const depth = new Map<string, number>()
  for (const c of comments) {
    const parent = c.replyToId ? depth.get(c.replyToId) : undefined
    depth.set(c.id, parent === undefined ? 0 : Math.min(INDENT_LIMIT, parent + 1))
  }
  return depth
}

function CommentText({ comment }: { comment: PrComment }): ReactElement {
  const text = <pre className="pr-text">{comment.text || 'No text.'}</pre>
  if (!comment.minimized) return text
  return (
    <details className="pr-minimized">
      <summary>{minimizedWords(comment.minimizedReason)} Show the text.</summary>
      {text}
    </details>
  )
}

function Comment({ comment, depth }: { comment: PrComment; depth: number }): ReactElement {
  const assoc = associationWords(comment.association)
  return (
    <li className="pr-comment" data-depth={depth}>
      <div className="pr-comment-head">
        <ActorBadge actor={comment.author} />
        {assoc && (
          <span className="pr-assoc" title="GitHub's record of this author's relationship to the repository">
            {assoc}
          </span>
        )}
        <When iso={comment.createdAt} />
        {comment.edited && (
          <span className="pr-edited" title={comment.updatedAt ?? undefined}>
            edited
          </span>
        )}
      </div>
      <CommentText comment={comment} />
      {comment.truncated && <p className="note">Only the first part of this comment is shown.</p>}
      <div className="pr-links">
        <SourceLink url={comment.url}>This comment on GitHub</SourceLink>
        {comment.replyToId && <span className="pr-reply-mark">Reply</span>}
      </div>
    </li>
  )
}

/** What the thread's anchor means against the pinned revision, with the way to the original revision when GitHub gave one. */
function AnchorNote({ detail, headSha }: { detail: PrThreadDetail; headSha: string }): ReactElement {
  const { anchor } = detail.thread
  if (anchor.state === 'current') {
    return (
      <p className="pr-anchor-note">
        Pinned to {anchor.side === 'LEFT' ? 'the base side of the diff' : `the pinned head (${shortSha(headSha)})`}, line {anchor.line}.
      </p>
    )
  }
  if (anchor.state === 'file') return <p className="pr-anchor-note">About the whole file. GitHub gave no line for it, so it is pinned to the file only.</p>
  const wrote = anchor.originalCommitSha ? ` Written on ${anchor.originalLine !== null ? `line ${anchor.originalLine} at ` : ''}commit ${shortSha(anchor.originalCommitSha)}.` : ''
  return (
    <div className="pr-anchor-note" data-stale="">
      <p>
        {anchor.state === 'outdated'
          ? 'GitHub marks this thread outdated: the code it was written on has changed. It has no line on the pinned revision, so it is not pinned to one.'
          : `GitHub anchors this thread to ${anchor.commitSha ? `commit ${shortSha(anchor.commitSha)}` : 'another commit'}, not to the pinned head (${shortSha(headSha)}), so no line on the pinned revision is shown.`}
        {wrote}
      </p>
      <p className="pr-links">
        {anchor.originalUrl ? <SourceLink url={anchor.originalUrl}>View the original revision</SourceLink> : <span className="pr-hint">GitHub gave no link to the original revision.</span>}
        {anchor.originalUrl && <CopyLink url={anchor.originalUrl} label="Copy original link" />}
      </p>
    </div>
  )
}

function ThreadBody({ detail, headSha }: { detail: PrThreadDetail; headSha: string }): ReactElement {
  const { thread, comments } = detail
  const depth = useMemo(() => depthsOf(comments), [comments])
  return (
    <>
      <div className="pr-detail-state">
        <ThreadState thread={thread} />
        {thread.resolved && thread.resolvedBy && (
          <span className="pr-resolved-by">
            Resolved by <ActorBadge actor={thread.resolvedBy} />
          </span>
        )}
      </div>
      <p className="pr-where-line" title={thread.anchor.path}>
        <Glyph name="file" size={12} />
        <span className="pr-where-path">{thread.anchor.path}</span>
        <span className="pr-where-at">{anchorWords(thread)}</span>
      </p>
      <AnchorNote detail={detail} headSha={headSha} />
      <ol className="pr-comments" aria-label={`${plural(detail.totalComments, 'comment')} in this thread, oldest first`}>
        {comments.map((c) => (
          <Comment key={c.id} comment={c} depth={depth.get(c.id) ?? 0} />
        ))}
      </ol>
      {detail.truncated && (
        <p className="note">
          Showing {comments.length} of {detail.totalComments} comments. Read the rest on GitHub.
        </p>
      )}
      <div className="pr-links">
        <SourceLink url={thread.url}>Thread on GitHub</SourceLink>
        <CopyLink url={thread.url} label="Copy thread link" />
      </div>
    </>
  )
}

/**
 * The links in a comment that TRACE matched to a changed file. Each one opens that file with this comment under it. A link
 * is where the comment pointed when it was written: not a thread, and not a line on the pinned revision.
 */
function NoteLinks({ note }: { note: PrNote }): ReactElement | null {
  const here = useTrace((s) => s.pr.focus?.path ?? null)
  if (note.mentions.length === 0) return null
  return (
    <section className="pr-note-links" aria-label="Links to changed files">
      <div className="pr-threads-head">
        <h4 className="sec-title">Links to changed files</h4>
        <PrPill value="derived" />
      </div>
      <ul className="pr-file-threads">
        {note.mentions.map((m) => (
          <li key={m.url}>
            <button
              type="button"
              className="pr-file-thread"
              aria-current={here === m.path ? 'true' : undefined}
              aria-label={`${here === m.path ? 'Shown now: ' : 'Open '}${m.path}. Points to ${mentionPlace(m)}. Resolution unknown.`}
              onClick={() => focusMention(note, m)}
            >
              <span className="pr-file-thread-top">
                <span className="pr-where-path">{m.path}</span>
                <span className="pr-row-line">{mentionTag(m)}</span>
              </span>
              {m.previousPath && <span className="pr-row-text">The link names {m.previousPath}, the name this file had before a rename.</span>}
            </button>
            <span className="pr-links">
              <SourceLink url={m.url}>The link as written</SourceLink>
              <CopyLink url={m.url} label="Copy the link" />
            </span>
          </li>
        ))}
      </ul>
      {note.mentionsOmitted > 0 && <p className="note">{plural(note.mentionsOmitted, 'more link')} to changed files {note.mentionsOmitted === 1 ? 'is' : 'are'} not listed. Read them in the comment.</p>}
      <p className="pr-hint">
        TRACE matched each link&apos;s file by its path, or by the SHA-256 of its path in a diff link. It did not read the commit or check the line, and GitHub does not say whether the comment&apos;s point was addressed.
      </p>
    </section>
  )
}

function NoteBody({ detail }: { detail: PrNoteDetail }): ReactElement {
  const { note } = detail
  const assoc = associationWords(note.association)
  return (
    <>
      <div className="pr-detail-state">
        <span className="pr-state" data-state="note">
          <Glyph name={note.kind === 'review' ? 'flag' : 'bubble'} size={12} />
          {noteStateWords(note)}
        </span>
        {assoc && <span className="pr-assoc">{assoc}</span>}
      </div>
      <p className="pr-anchor-note">
        This is about the pull request as a whole. GitHub does not tie it to a file or a line, and TRACE does not guess one from its wording.
        {note.mentions.length > 0 && ' Links in it that TRACE can verify as changed files are listed below.'}
      </p>
      <div className="pr-comment-head">
        <ActorBadge actor={note.author} />
        <When iso={note.createdAt} />
        {note.edited && (
          <span className="pr-edited" title={note.updatedAt ?? undefined}>
            edited
          </span>
        )}
      </div>
      {note.minimized && <p className="pr-hint">GitHub collapsed this comment.</p>}
      <pre className="pr-text">{detail.text || 'No text.'}</pre>
      {detail.truncated && <p className="note">Only the first part of this comment is shown. Read the rest on GitHub.</p>}
      {note.commitSha && <p className="pr-hint">Written against commit {shortSha(note.commitSha)}.</p>}
      <NoteLinks note={note} />
      <div className="pr-links">
        <SourceLink url={note.url}>Open on GitHub</SourceLink>
        <CopyLink url={note.url} />
      </div>
    </>
  )
}

/**
 * The full discussion of the item that was opened from a list, a pin or a thread button: header, anchor, every comment.
 * Focus moves to its heading when a different item opens, so the keyboard lands on what was just chosen.
 */
export function FocusedDetail({ onBack }: { onBack?: () => void }): ReactElement | null {
  const focus = useTrace((s) => s.pr.focus)
  const detail = useTrace((s) => s.pr.detail)
  const opened = useTrace((s) => s.pr.opened)
  const threads = useTrace((s) => s.pr.threads.items)
  const discussion = useTrace((s) => s.pr.discussion.items)
  const reviews = useTrace((s) => s.pr.reviews.items)
  const heading = useRef<HTMLHeadingElement | null>(null)
  const section = useRef<HTMLElement | null>(null)
  const id = focus?.id ?? null
  useEffect(() => {
    if (!id) return
    // Choosing among the threads or mentions of one file keeps focus on that list, and only brings what opened into view;
    // every other way in lands on the discussion.
    const active = document.activeElement
    if (active instanceof HTMLElement && active.closest('.pr-file-threads')) {
      section.current?.scrollIntoView({ block: 'nearest' })
      return
    }
    heading.current?.focus({ preventScroll: true })
  }, [id])

  if (!focus || !opened) return null
  const title = focus.stream === 'threads' ? 'Review thread' : focus.stream === 'reviews' ? 'Review summary' : 'Discussion comment'
  const settled = detail.id === focus.id
  const loading = !settled || detail.status === 'loading' || detail.status === 'idle'
  const failed = settled && detail.status === 'error'
  const value = settled && detail.status === 'ready' ? detail.value : null
  const listedNote = focus.stream === 'threads' ? null : (focus.stream === 'reviews' ? reviews : discussion).find((n) => n.id === focus.id)
  const listedThread = focus.stream === 'threads' ? threads.find((t) => t.id === focus.id) : null
  const listedText = listedThread?.excerpt ?? listedNote?.excerpt ?? ''

  return (
    <section className="pr-detail" aria-label={title} aria-busy={loading} ref={section}>
      <div className="pr-detail-head">
        {onBack && (
          <button type="button" className="link-button review-back" onClick={onBack}>
            <Glyph name="left" size={13} /> Back to the list
          </button>
        )}
        <h3 className="sec-title pr-detail-title" tabIndex={-1} ref={heading}>
          {title}
        </h3>
        <PrPill value="github" />
      </div>
      {loading && (
        <>
          <div className="skeleton pr-skeleton" aria-hidden="true">
            <span />
            <span />
            <span />
          </div>
          <p className="sr-only" role="status">
            Reading the discussion from GitHub
          </p>
        </>
      )}
      {failed && (
        <div className="error-note" role="alert">
          {detail.error?.message ?? 'The discussion could not be read.'}
          {listedText && <p className="pr-hint">From the list: {clip(listedText, 200)}</p>}
          <div className="state-actions">
            <button type="button" className="button" onClick={retryDetail}>
              Try again
            </button>
          </div>
        </div>
      )}
      {value?.kind === 'thread' && <ThreadBody detail={value} headSha={opened.snapshot.headSha} />}
      {value?.kind === 'note' && <NoteBody detail={value} />}
      <p className="pr-hint">GitHub&apos;s record, shown as plain text. A comment is its author&apos;s claim or question, not a confirmed defect.</p>
    </section>
  )
}

/**
 * Comments on the pull request that link to this file. They are mentions, not threads: the comment is its author's claim,
 * GitHub does not say whether its point was addressed, and TRACE did not read the commit a link names or check its line. A
 * link is found only in a comment that is loaded, so this says how much of the discussion that is.
 */
function FileMentions({ path }: { path: string }): ReactElement | null {
  const { shown, hidden } = useFileMentions(path)
  const reach = useMentionReach()
  const focus = useTrace((s) => s.pr.focus)
  const open = focus && focus.stream !== 'threads' && focus.path === path ? focus.id : null

  const listed = useMemo(() => {
    if (shown.length <= FILE_MENTION_LIMIT) return shown
    const head = shown.slice(0, FILE_MENTION_LIMIT)
    const chosen = open ? shown.find((r) => r.note.id === open) : undefined
    return chosen && !head.includes(chosen) ? [...head, chosen] : head
  }, [shown, open])

  if (shown.length === 0 && hidden === 0 && !reach.failed && !reach.more && !reach.busy) return null

  return (
    <div className="pr-mentions">
      <div className="pr-threads-head">
        <h3 className="sec-title">Mentioned in the discussion</h3>
        <PrPill value="derived" />
      </div>
      {shown.length > 0 && (
        <p className="pr-hint">
          Comments on the pull request that link to this file. They are not review threads: GitHub does not say whether their point was addressed, and TRACE did not read the commit or check the line.
        </p>
      )}
      {listed.length > 0 && (
        <ul className="pr-file-threads" aria-label={`Discussion mentions of ${basename(path)}`}>
          {listed.map((r) => (
            <li key={`${r.note.id} ${r.mention.url}`}>
              <button type="button" className="pr-file-thread" aria-current={r.note.id === open ? 'true' : undefined} aria-label={mentionLabel(r)} onClick={() => focusMention(r.note, r.mention)}>
                <span className="pr-file-thread-top">
                  <ActorBadge actor={r.note.author} />
                  <MentionState note={r.note} />
                  <span className="pr-row-line">{mentionTag(r.mention)}</span>
                </span>
                <span className="pr-row-text">{clip(r.note.excerpt, 140) || 'No text'}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {shown.length > listed.length && <p className="note">Showing {listed.length} of {shown.length} mentions of this file.</p>}
      {hidden > 0 && (
        <p className="note">
          The author filter hides {plural(hidden, 'mention')} of this file.{' '}
          <button type="button" className="link-button" onClick={() => setPrFilters(DEFAULT_PR_FILTERS)}>
            Show all
          </button>
        </p>
      )}
      {reach.failed ? (
        <div className="error-note" role="alert">
          The discussion could not be read in full, so links to this file may be missing.
          <div className="state-actions">
            <button type="button" className="button" onClick={retryComments}>
              Try again
            </button>
          </div>
        </div>
      ) : reach.busy ? (
        <p className="pr-hint" role="status">
          Reading the discussion for links to this file.
        </p>
      ) : reach.more ? (
        <p className="note">
          {reach.loaded} of {plural(reach.total, 'comment and review summary', 'comments and review summaries')} loaded, so links to this file in the rest are not shown.{' '}
          <button type="button" className="link-button" onClick={loadMoreComments}>
            Load more
          </button>
        </p>
      ) : null}
    </div>
  )
}

/** The threads GitHub anchors to this file, and the discussion of the one chosen. Shown under the file's diff. */
export function FileThreads({ path }: { path: string }): ReactElement {
  const { shown, hidden, loaded } = useFileThreads(path)
  const feed = useTrace((s) => s.pr.threads)
  const focus = useTrace((s) => s.pr.focus)
  const complete = feed.status === 'ready' && feed.next === null
  const open = focus && focus.stream === 'threads' ? focus.id : null

  const listed = useMemo(() => {
    if (shown.length <= FILE_THREAD_LIMIT) return shown
    const head = shown.slice(0, FILE_THREAD_LIMIT)
    const chosen = open ? shown.find((t) => t.id === open) : undefined
    return chosen && !head.includes(chosen) ? [...head, chosen] : head
  }, [shown, open])

  let empty: ReactElement | null = null
  if (loaded === 0) {
    if (feed.status === 'loading' || feed.status === 'idle') {
      empty = (
        <div className="skeleton pr-skeleton" aria-hidden="true">
          <span />
          <span />
        </div>
      )
    } else if (feed.status === 'error') {
      empty = (
        <div className="error-note" role="alert">
          {feed.error?.message ?? 'The review threads could not be read.'}
          <div className="state-actions">
            <button type="button" className="button" onClick={() => void loadFeed('threads', feed.items.length > 0 && feed.next !== null)}>
              Try again
            </button>
          </div>
        </div>
      )
    } else if (complete) {
      empty = <p className="empty-note">No review thread on GitHub is anchored to {basename(path)}.</p>
    } else {
      empty = (
        <div className="empty-note">
          <p>
            None of the {plural(feed.items.length, 'thread')} loaded so far is on {basename(path)}. GitHub lists {feed.total}.
          </p>
          <div className="state-actions">
            <button type="button" className="button" disabled={feed.status !== 'ready'} onClick={() => void loadFeed('threads', true)}>
              Load more threads
            </button>
          </div>
        </div>
      )
    }
  }

  return (
    <div className="review-evidence pr-threads">
      <div className="pr-threads-head">
        <h3 className="sec-title">Review feedback on this file</h3>
        <PrPill value="github" />
      </div>
      {empty}
      {listed.length > 0 && (
        <ul className="pr-file-threads" aria-label={`Review threads on ${basename(path)}`}>
          {listed.map((t) => (
            <li key={t.id}>
              <button
                type="button"
                className="pr-file-thread"
                aria-current={t.id === open ? 'true' : undefined}
                aria-label={`${t.opener ? t.opener.login : 'Account unavailable'}, ${kindLabelOf(t.opener)}. ${t.resolved ? 'Resolved' : 'Open'} thread, ${anchorShort(t)}. ${plural(t.commentCount, 'comment')}. ${clip(t.excerpt, 90)}`}
                onClick={() => focusThread(t)}
              >
                <span className="pr-file-thread-top">
                  <ActorBadge actor={t.opener} />
                  <ThreadState thread={t} />
                  <span className="pr-row-line">{anchorTag(t)}</span>
                </span>
                <span className="pr-row-text">{clip(t.excerpt, 140) || 'No text'}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {shown.length > listed.length && <p className="note">Showing {listed.length} of {shown.length} threads on this file.</p>}
      {hidden > 0 && (
        <p className="note">
          The filters hide {hidden} of {plural(loaded, 'loaded thread')} on this file.{' '}
          <button type="button" className="link-button" onClick={() => setPrFilters(DEFAULT_PR_FILTERS)}>
            Show all
          </button>
        </p>
      )}
      {loaded > 0 && !complete && feed.status === 'ready' && (
        <p className="note">
          {plural(feed.items.length, 'thread')} of {feed.total} loaded, so threads on this file may be missing.{' '}
          <button type="button" className="link-button" onClick={() => void loadFeed('threads', true)}>
            Load more
          </button>
        </p>
      )}
      {loaded > 0 && listed.length > 0 && !open && <p className="pr-hint">Choose a thread to read it here, or a pin in the diff.</p>}
      <FileMentions path={path} />
      {focus && focus.path === path && <FocusedDetail />}
    </div>
  )
}
