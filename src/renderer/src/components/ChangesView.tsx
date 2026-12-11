// "Final changes": the repository's present state compared with a chosen base, read through the main process's
// read-only Git service, with the recorded steps that touched each file next to it. Nothing here reconstructs the
// states between steps; the comparison is base against head, like a pull request.
import { useEffect, useMemo, useState, type KeyboardEvent, type ReactElement } from 'react'
import { formatOffset, plural } from '@core/format'
import { WORKTREE_HEAD, type ChangedFile, type ChangeStatus, type FileContent, type FileDiff, type RepoInfo } from '@core/gitTypes'
import { basename, dirname, extname, pathsMatchBySuffix } from '@core/paths'
import { diffRowOf, type PrLineMark, type PrMentionRef, type PrPin } from '@core/prFeedback'
import type { FileTouch, TraceStep } from '@core/types'
import { chooseRepository, compareRange, retryChanges, selectChangedFile } from '../actions'
import { gitForPullRequest, native } from '../bridge'
import type { Derived } from '../derived'
import { stepLabel } from '../labels'
import { seekPos, seekStep } from '../playhead'
import { focusMark } from '../prActions'
import { MentionBadge, PinBadge, mentionWords, pinWords } from '../pr/parts'
import { returnToList } from '../pr/PrPanel'
import { FileThreads } from '../pr/ThreadPanel'
import { useLineMarks, useMentionIndex, usePrOpened, usePrPins } from '../pr/usePr'
import { setState, useTrace, type PrReviewState } from '../store'
import { ReviewPanel } from '../review/ReviewPanel'
import type { ReviewModel } from '../review/model'
import { DiffView } from './DiffView'
import { ExtBadge, Glyph, type GlyphName } from './glyphs'
import { useVirtual } from './hooks'

const ROW = 34
const EVIDENCE_LIMIT = 200

const STATUS_WORD: Record<ChangeStatus, string> = {
  A: 'Added',
  M: 'Modified',
  D: 'Deleted',
  R: 'Renamed',
  C: 'Copied',
  T: 'Type changed',
  U: 'Unmerged'
}

/** Demo and test repositories use placeholder names; real object ids are shortened for display. */
const shortSha = (sha: string): string => (/^[0-9a-f]{7,40}$/.test(sha) ? sha.slice(0, 7) : sha)

const GROUPS = [
  { kind: 'branch', label: 'Branches' },
  { kind: 'remote', label: 'Remote branches' },
  { kind: 'tag', label: 'Tags' }
] as const

export function RefOptions({ refs, current }: { refs: RepoInfo['refs']; current: string }): ReactElement {
  const known = refs.some((r) => r.name === current)
  return (
    <>
      {!known && current !== '' && current !== WORKTREE_HEAD && <option value={current}>{current}</option>}
      {GROUPS.map(({ kind, label }) => {
        const list = refs.filter((r) => r.kind === kind)
        if (list.length === 0) return null
        return (
          <optgroup key={kind} label={label}>
            {list.map((r) => (
              <option key={r.name} value={r.name}>
                {r.name}
              </option>
            ))}
          </optgroup>
        )
      })}
    </>
  )
}

function RangePicker({ repo, base, head }: { repo: RepoInfo; base: string; head: string }): ReactElement {
  return (
    <div className="range">
      <label className="range-field">
        <span>Base</span>
        <select value={base} onChange={(e) => void compareRange(repo, e.target.value, head)}>
          {base === '' && (
            <option value="" disabled>
              Choose a base…
            </option>
          )}
          <RefOptions refs={repo.refs} current={base} />
        </select>
      </label>
      <label className="range-field">
        <span>Compare</span>
        <select value={head} onChange={(e) => void compareRange(repo, base, e.target.value)}>
          {(repo.dirty || head === WORKTREE_HEAD) && <option value={WORKTREE_HEAD}>Working tree (uncommitted)</option>}
          <RefOptions refs={repo.refs} current={head} />
        </select>
      </label>
    </div>
  )
}

/** Changed files that some recorded step names. Matched by path suffix, so it is a hint, not proof of attribution. */
function recordedPaths(changed: readonly ChangedFile[], touched: readonly FileTouch[]): Set<string> {
  const byName = new Map<string, string[]>()
  for (const t of touched) {
    const list = byName.get(t.base)
    if (list) list.push(t.path)
    else byName.set(t.base, [t.path])
  }
  const out = new Set<string>()
  for (const f of changed) {
    if (byName.get(basename(f.path))?.some((p) => pathsMatchBySuffix(p, f.path))) out.add(f.path)
  }
  return out
}

interface ChangedListProps {
  files: ChangedFile[]
  selected: string | null
  recorded: ReadonlySet<string>
  /** Review thread pins by path: pull request revisions only. */
  pins?: ReadonlyMap<string, PrPin>
  /** Discussion mentions by path: pull request revisions only. Not threads, so they are drawn as a different chip. */
  mentions?: ReadonlyMap<string, readonly PrMentionRef[]>
}

function ChangedList({ files, selected, recorded, pins, mentions }: ChangedListProps): ReactElement {
  const virtual = useVirtual(files.length, ROW)
  const { reveal } = virtual
  const at = useMemo(() => files.findIndex((f) => f.path === selected), [files, selected])

  useEffect(() => {
    if (at >= 0) reveal(at)
  }, [at, reveal])

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.altKey || e.ctrlKey || e.metaKey) return
    const last = files.length - 1
    let next: number
    switch (e.key) {
      case 'ArrowDown':
        next = Math.min(last, at + 1)
        break
      case 'ArrowUp':
        next = Math.max(0, at < 0 ? 0 : at - 1)
        break
      case 'PageDown':
        next = Math.min(last, Math.max(0, at) + 8)
        break
      case 'PageUp':
        next = Math.max(0, at - 8)
        break
      case 'Home':
        next = 0
        break
      case 'End':
        next = last
        break
      default:
        return
    }
    e.preventDefault()
    if (next !== at) selectChangedFile(files[next].path)
  }

  const rows = []
  for (let i = virtual.start; i < virtual.end; i++) {
    const f = files[i]
    if (!f) break
    const dir = dirname(f.path)
    const delta = f.binary || f.additions === null ? null : { add: f.additions, del: f.deletions ?? 0 }
    const noCounts = f.binary ? 'binary' : 'no line counts'
    const word = f.untracked ? 'New, not tracked yet' : STATUS_WORD[f.status]
    const pin = pins?.get(f.path)
    const links = mentions?.get(f.path)
    rows.push(
      <div
        key={f.path}
        id={`cf-${i}`}
        className="cf-row"
        role="option"
        aria-selected={i === at}
        aria-label={`${word}: ${f.path}${delta ? `, ${delta.add} added, ${delta.del} removed` : `, ${noCounts}`}${pin ? `. ${pinWords(pin)}` : ''}${links ? `. ${mentionWords(links)}` : ''}`}
        data-status={f.status}
        data-current={i === at ? '' : undefined}
        style={{ top: i * ROW }}
        title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
        onClick={() => selectChangedFile(f.path)}
      >
        <span className="cf-status" aria-hidden="true">
          {f.untracked ? 'U' : f.status}
        </span>
        <ExtBadge ext={extname(f.path)} />
        <span className="cf-path" aria-hidden="true">
          {dir !== '.' && <span className="cf-dir">{dir}/</span>}
          <span className="cf-name">{basename(f.path)}</span>
        </span>
        {recorded.has(f.path) && (
          <span className="cf-recorded" aria-hidden="true" title="A recorded step names this file">
            <Glyph name="dot" size={10} />
          </span>
        )}
        {pin && <PinBadge pin={pin} />}
        {links && <MentionBadge refs={links} />}
        <span className="cf-delta" aria-hidden="true">
          {delta ? (
            <>
              <span className="add">+{delta.add}</span>
              <span className="del">−{delta.del}</span>
            </>
          ) : (
            <span className="cf-binary">{noCounts === 'binary' ? 'binary' : 'no counts'}</span>
          )}
        </span>
      </div>
    )
  }

  return (
    <div
      className="cf-list"
      ref={virtual.ref}
      onScroll={virtual.onScroll}
      role="listbox"
      aria-label="Changed files"
      aria-activedescendant={at >= 0 ? `cf-${at}` : undefined}
      tabIndex={0}
      onKeyDown={onKeyDown}
    >
      <div className="virtual-spacer" style={{ height: virtual.total }}>
        {rows}
      </div>
    </div>
  )
}

function Skeleton(): ReactElement {
  return (
    <div className="skeleton" aria-hidden="true">
      {[78, 64, 88, 52, 70, 60].map((w, i) => (
        <span key={i} style={{ width: `${w}%` }} />
      ))}
    </div>
  )
}

const NO_PATHS: ReadonlySet<string> = new Set()

export function ChangesLeft(): ReactElement {
  const changes = useTrace((s) => s.changes)
  const query = useTrace((s) => s.changesQuery)
  const handle = useTrace((s) => s.handle)
  const touched = useTrace((s) => s.session?.files)
  const opened = usePrOpened()
  const pins = usePrPins()
  const mentions = useMentionIndex()
  const { status, repo, set } = changes
  // A pull request revision is not a local repository: there is no range to choose and nothing to pick again.
  const canChoose = native !== null && handle !== null && !opened

  const shown = useMemo(() => {
    if (!set) return []
    const q = query.trim().toLowerCase()
    if (!q) return set.files
    return set.files.filter((f) => f.path.toLowerCase().includes(q) || (f.oldPath?.toLowerCase().includes(q) ?? false))
  }, [set, query])
  const recorded = useMemo(() => (opened ? NO_PATHS : recordedPaths(set?.files ?? [], touched ?? [])), [opened, set, touched])

  let body: ReactElement
  if (status === 'idle' || (status === 'loading' && !set)) {
    body = (
      <>
        <Skeleton />
        <p className="sr-only" role="status">
          Reading the repository.
        </p>
      </>
    )
  } else if (status === 'no-repo') {
    body = (
      <div className="state-note">
        <h3>No repository to compare</h3>
        <p>
          {native
            ? 'This session did not record a working folder inside a Git repository that still exists on this computer.'
            : 'Comparing changes reads a local Git repository, which needs the desktop app.'}
        </p>
        {canChoose && (
          <button type="button" className="button" onClick={() => void chooseRepository()}>
            Choose repository…
          </button>
        )}
      </div>
    )
  } else if (status === 'error') {
    body = (
      <div className="state-note">
        <h3>The comparison could not be read</h3>
        <p role="alert">{changes.error ?? 'Something went wrong while reading the repository.'}</p>
        <div className="state-actions">
          <button type="button" className="button" onClick={() => void retryChanges()}>
            Try again
          </button>
          {canChoose && (
            <button type="button" className="button" onClick={() => void chooseRepository()}>
              Choose repository…
            </button>
          )}
        </div>
      </div>
    )
  } else if (!set) {
    body = (
      <div className="state-note">
        <h3>Choose a base to compare against</h3>
        <p>No default branch was found in this repository. Pick one above and the changed files appear here.</p>
      </div>
    )
  } else if (shown.length === 0) {
    body = (
      <p className="empty-note">
        {set.files.length === 0
          ? opened
            ? 'GitHub lists no changed files for this pull request.'
            : 'There are no differences between the base and the compared state.'
          : `No changed file matches “${query.trim()}”.`}
      </p>
    )
  } else {
    body = <ChangedList files={shown} selected={changes.file} recorded={recorded} pins={opened ? pins.byPath : undefined} mentions={opened ? mentions : undefined} />
  }

  return (
    <section className="panel changes-left" aria-label="Changed files">
      <div className="panel-head">
        <h2>Changed files</h2>
        {set && (
          <span className="panel-meta">
            {plural(set.totals.files, 'file')} <span className="add">+{set.totals.additions}</span> <span className="del">−{set.totals.deletions}</span>
          </span>
        )}
      </div>
      <div className="changes-body" aria-busy={status === 'loading'}>
        {repo && !opened && <RangePicker repo={repo} base={changes.base} head={changes.head} />}
        {status === 'ready' && changes.error && (
          <p className="error-note" role="alert">
            {changes.error}
          </p>
        )}
        {!opened && set?.truncated && <p className="note">The list was capped at {set.files.length} files. Use the search field to narrow it.</p>}
        {opened && opened.snapshot.listed.truncated && (
          <p className="note" role="note">
            A partial list: GitHub reports {plural(opened.snapshot.counts.files, 'changed file')} but lists {opened.snapshot.listed.files}. Use the search field to narrow it.
          </p>
        )}
        {body}
        {set && opened && (
          <p className="note changes-foot">
            A pinned pull request revision, not this session: base <code>{shortSha(opened.snapshot.baseSha)}</code> to head <code>{shortSha(opened.snapshot.headSha)}</code>
            {opened.snapshot.mergeBaseSha && opened.snapshot.mergeBaseSha !== opened.snapshot.baseSha ? <>, merge base <code>{shortSha(opened.snapshot.mergeBaseSha)}</code></> : null}. Files and counts are what GitHub listed.
            {pins.byPath.size > 0 && ' A pin marks a file with review threads loaded from GitHub.'}
            {mentions.size > 0 && ' A link chip marks a file that a discussion comment links to. It is not a thread.'}
          </p>
        )}
        {set && !opened && (
          <p className="note changes-foot">
            Compared with the merge base <code>{shortSha(set.mergeBaseSha)}</code>, as a pull request would be.
            {changes.head === WORKTREE_HEAD ? ' Includes uncommitted and untracked files.' : ''} This is the repository as it is now. It does not reconstruct the states between steps.
            {recorded.size > 0 && (
              <>
                {' '}
                <span className="cf-recorded" aria-hidden="true">
                  <Glyph name="dot" size={10} />
                </span>{' '}
                marks files that a recorded step names.
              </>
            )}
          </p>
        )}
        {canChoose && repo && (
          <button type="button" className="link-button" onClick={() => void chooseRepository()}>
            Use a different repository…
          </button>
        )}
      </div>
    </section>
  )
}

/* ---------------------------------------------------------------- review panel */

type ReviewView = 'diff' | 'base' | 'head'

type Loaded =
  | { key: string; status: 'loading' }
  | { key: string; status: 'error'; message: string }
  | { key: string; status: 'diff'; diff: FileDiff }
  | { key: string; status: 'content'; content: FileContent }

const MEMO_LIMIT = 24
const memo = new Map<string, Loaded>()

function remember(key: string, value: Loaded): void {
  memo.delete(key)
  memo.set(key, value)
  if (memo.size > MEMO_LIMIT) {
    const oldest = memo.keys().next()
    if (!oldest.done) memo.delete(oldest.value)
  }
}

/** Fetches a diff or a file's text from the Git service, ignoring answers that arrive after the selection moved on. */
function useFileData(handle: string | null, compareId: string | null, path: string | null, view: ReviewView): Loaded | null {
  const key = compareId && path ? `${compareId}|${view}|${path}` : null
  const [loaded, setLoaded] = useState<Loaded | null>(null)

  useEffect(() => {
    if (!key || !compareId || !path) return
    const hit = memo.get(key)
    if (hit) {
      setLoaded(hit)
      return
    }
    const git = gitForPullRequest(handle, compareId)
    if (!git) {
      setLoaded({ key, status: 'error', message: 'Reading a repository needs the desktop app.' })
      return
    }
    let cancelled = false
    setLoaded({ key, status: 'loading' })
    const finish = (next: Loaded): void => {
      if (next.status === 'diff' || next.status === 'content') remember(key, next)
      if (!cancelled) setLoaded(next)
    }
    const fail = (e: unknown): void => finish({ key, status: 'error', message: e instanceof Error ? e.message : 'The repository could not be read.' })
    if (view === 'diff') {
      git.fileDiff(compareId, path).then((r) => finish(r.ok ? { key, status: 'diff', diff: r.value } : { key, status: 'error', message: r.error.message }), fail)
    } else {
      git.fileContent(compareId, path, view).then((r) => finish(r.ok ? { key, status: 'content', content: r.value } : { key, status: 'error', message: r.error.message }), fail)
    }
    return () => {
      cancelled = true
    }
  }, [key, compareId, path, view, handle])

  if (!key) return null
  return loaded && loaded.key === key ? loaded : { key, status: 'loading' }
}

/** A file's text on one side of the comparison, as inert lines. */
function ContentView({ content, side }: { content: FileContent; side: 'base' | 'head' }): ReactElement {
  const lines = useMemo(() => {
    const all = content.text.split('\n')
    if (all.length > 1 && all[all.length - 1] === '') all.pop()
    return all
  }, [content])
  const virtual = useVirtual(lines.length, 20, 12)

  if (!content.exists) {
    return <p className="diff-note">{side === 'base' ? 'This file does not exist on the base side. It was added.' : 'This file does not exist on the compared side. It was deleted.'}</p>
  }
  if (content.binary) return <p className="diff-note">Binary file. No text to show.</p>

  const rows = []
  for (let i = virtual.start; i < virtual.end; i++) {
    rows.push(
      <div key={i} className="diff-row diff-context" style={{ top: i * 20 }}>
        <span className="diff-no" aria-hidden="true">
          {i + 1}
        </span>
        <span className="diff-text">{lines[i]}</span>
      </div>
    )
  }
  return (
    <div className="diff diff-fill">
      <div className="diff-scroll" ref={virtual.ref} onScroll={virtual.onScroll} role="region" aria-label={`File text on the ${side} side`} tabIndex={0}>
        <div className="diff-spacer" style={{ height: virtual.total }}>
          {rows}
        </div>
      </div>
      {content.truncated && <p className="diff-note">Large file. Only the first part is shown.</p>}
    </div>
  )
}

interface Touch {
  edits: number
  failedEdits: number
  reads: number
  /** Index of the last recorded edit that did not fail, or -1. */
  lastEdit: number
  firstRead: number
  /** First command after that edit whose wording looks like validation, or -1. A guess from wording. */
  validationAfter: number
}

function summarize(steps: readonly TraceStep[], path: string): Touch {
  const out: Touch = { edits: 0, failedEdits: 0, reads: 0, lastEdit: -1, firstRead: -1, validationAfter: -1 }
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i]
    if (s.kind !== 'edit' && s.kind !== 'read') continue
    if (!s.paths.some((p) => pathsMatchBySuffix(p, path))) continue
    if (s.kind === 'edit') {
      out.edits++
      if (s.status === 'failed') out.failedEdits++
      else out.lastEdit = i
    } else {
      out.reads++
      if (out.firstRead < 0) out.firstRead = i
    }
  }
  if (out.lastEdit >= 0) {
    for (let i = out.lastEdit + 1; i < steps.length; i++) {
      const s = steps[i]
      if (s.kind === 'command' && s.flags.some((f) => f.id === 'validation')) {
        out.validationAfter = i
        break
      }
    }
  }
  return out
}

function evidenceGlyph(step: TraceStep): { name: GlyphName; tone: string; word: string } {
  if (step.status === 'failed') return { name: 'close', tone: 'fail', word: 'Failed' }
  if (step.status === 'unfinished') return { name: 'clock', tone: 'wait', word: 'No result recorded' }
  if (step.kind === 'edit') return { name: 'pencil', tone: 'edit', word: 'Edit' }
  if (step.kind === 'read') return { name: 'eye', tone: 'read', word: 'Read' }
  return { name: 'check', tone: 'ok', word: 'Succeeded' }
}

function LinkedEvidence({ derived, path }: { derived: Derived; path: string }): ReactElement {
  const pos = useTrace((s) => s.pos)
  const total = derived.order.length
  const shown = Math.min(total, EVIDENCE_LIMIT)
  const rows = []
  for (let p = 0; p < shown; p++) {
    const step = derived.steps[derived.order[p]]
    const mark = evidenceGlyph(step)
    const guess = step.kind === 'command' && step.flags.some((f) => f.id === 'validation')
    rows.push(
      <li key={step.id}>
        <button type="button" className="evidence-row" data-tone={mark.tone} aria-current={p === pos ? 'step' : undefined} onClick={() => seekPos(p)}>
          <span className="evidence-mark">
            <Glyph name={mark.name} size={14} title={mark.word} />
          </span>
          <span className="evidence-main">
            <span className="evidence-title">{step.title}</span>
            <span className="evidence-sub">
              {stepLabel(step)}
              {step.lines ? ` · +${step.lines.add} −${step.lines.del}` : ''}
              {guess ? ' · looks like validation (a guess from wording)' : ''}
            </span>
          </span>
          <span className="evidence-time">{formatOffset(step.t0 - derived.t0)}</span>
        </button>
      </li>
    )
  }
  return (
    <>
      <h3 className="sec-title">Linked evidence</h3>
      {total === 0 ? (
        <p className="empty-note">No recorded step names {basename(path)}.</p>
      ) : (
        <ul className="evidence-list" aria-label={`Recorded steps for ${basename(path)}`}>
          {rows}
        </ul>
      )}
      {total > shown && <p className="note">Showing the first {shown} of {total} recorded steps.</p>}
    </>
  )
}

/** A pull request's file: the diff with its review threads pinned to lines, and every thread on the file under it. */
type PrLine = NonNullable<PrReviewState['line']>

function PrFileReview({ file, loaded, view, onView, marks, line }: { file: ChangedFile; loaded: Loaded | null; view: ReviewView; onView: (view: ReviewView) => void; marks: ReadonlyMap<string, PrLineMark>; line: PrLine | null }): ReactElement {
  const diff = loaded?.status === 'diff' ? loaded.diff : null
  const row = useMemo(() => (diff && line ? diffRowOf(diff, line.side, line.line) : undefined), [diff, line])
  const dir = dirname(file.path)
  const delta = file.additions === null ? null : { add: file.additions, del: file.deletions ?? 0 }

  let main: ReactElement | null = null
  if (loaded) {
    if (loaded.status === 'loading') main = <p className="empty-note" role="status">Reading this file…</p>
    else if (loaded.status === 'error') main = <p className="error-note" role="alert">{loaded.message}</p>
    else if (loaded.status === 'diff') {
      main = (
        <DiffView
          diff={loaded.diff}
          fill
          label={`Changes to ${file.path}`}
          marks={marks}
          onMark={(mark) => focusMark(mark.threads)}
          focusRow={row}
          focusNonce={line?.n}
          focusLine={line ? { side: line.side, line: line.line } : null}
        />
      )
    } else main = <ContentView content={loaded.content} side={view === 'base' ? 'base' : 'head'} />
  }

  return (
    <section className="panel review pr-file" aria-label="File review">
      <div className="review-head">
        <button
          type="button"
          className="link-button review-back"
          onClick={() => {
            returnToList()
            selectChangedFile(null)
          }}
        >
          <Glyph name="left" size={13} /> Back to the pull request
        </button>
        <p className="review-path" title={file.path}>
          {dir !== '.' && <span className="cf-dir">{dir}/</span>}
          <strong>{basename(file.path)}</strong>
        </p>
        <p className="review-stats">
          <span className="cf-status" data-status={file.status} aria-hidden="true">
            {file.status}
          </span>
          <span>{STATUS_WORD[file.status]}</span>
          {delta ? (
            <span className="review-delta">
              <span className="add">+{delta.add}</span> <span className="del">−{delta.del}</span>
            </span>
          ) : (
            <span className="review-from">no line counts from GitHub</span>
          )}
          {file.oldPath && <span className="review-from">from {file.oldPath}</span>}
        </p>
        <div className="segmented" role="group" aria-label="Show">
          <button type="button" aria-pressed={view === 'diff'} onClick={() => onView('diff')}>
            Changes
          </button>
          <button type="button" aria-pressed={view === 'base'} onClick={() => onView('base')}>
            Base
          </button>
          <button type="button" aria-pressed={view === 'head'} onClick={() => onView('head')}>
            Head
          </button>
        </div>
      </div>

      <div className="review-view">{main}</div>
      {line && diff && !diff.binary && row === undefined && (
        <p className="pr-line-note" role="status">
          {line.side === 'LEFT' ? 'Base' : 'Head'} line {line.line} is not in the diff TRACE loaded, so it cannot be shown here. {diff.truncated ? 'The diff was cut short. ' : ''}The thread below has the discussion.
        </p>
      )}
      <FileThreads path={file.path} />
    </section>
  )
}

export function ChangesRight({ derived, review }: { derived: Derived; review: ReviewModel | null }): ReactElement {
  const changes = useTrace((s) => s.changes)
  const handle = useTrace((s) => s.handle)
  const opened = usePrOpened()
  const line = useTrace((s) => s.pr.line)
  const [view, setView] = useState<ReviewView>('diff')
  const { set } = changes
  const file = set?.files.find((f) => f.path === changes.file) ?? null
  const marks = useLineMarks(opened && file ? file.path : null)
  const loaded = useFileData(handle, set?.compareId ?? null, file?.path ?? null, view)
  // A pull request revision has no recorded steps; the open session's steps say nothing about it.
  const touch = useMemo(() => (file && !opened ? summarize(derived.steps, file.path) : null), [derived.steps, file, opened])
  const fileLine = line && file && line.path === file.path ? line : null
  const stamp = fileLine?.n ?? 0

  // Choosing a thread or a pin shows its line, so the diff returns even if the base or head text was showing.
  useEffect(() => {
    if (stamp > 0) setView('diff')
  }, [stamp])

  const unselected = (): ReactElement =>
    review ? (
      <ReviewPanel model={review} derived={derived} />
    ) : (
      <section className="panel review" aria-label="File review">
        <div className="panel-head">
          <h2>File review</h2>
        </div>
        <p className="empty-note">
          {changes.status === 'ready' && set && set.files.length > 0 ? 'Select a changed file to see its diff and the recorded steps that touched it.' : 'The diff and its recorded evidence appear here once a comparison is ready.'}
        </p>
      </section>
    )
  if (!file) return unselected()
  if (opened) return <PrFileReview file={file} loaded={loaded} view={view} onView={setView} marks={marks} line={fileLine} />
  if (!touch) return unselected()

  const openSource = (): void => {
    const target = touch.lastEdit >= 0 ? touch.lastEdit : touch.firstRead
    if (target < 0) return
    seekStep(target)
    setState({ tab: 'process' })
  }
  const showValidation = (): void => {
    seekStep(touch.validationAfter)
    setState({ tab: 'process' })
  }
  const dir = dirname(file.path)
  const delta = file.binary || file.additions === null ? null : { add: file.additions, del: file.deletions ?? 0 }

  let main: ReactElement | null = null
  if (loaded) {
    if (loaded.status === 'loading') main = <p className="empty-note" role="status">Reading from Git…</p>
    else if (loaded.status === 'error') main = <p className="error-note" role="alert">{loaded.message}</p>
    else if (loaded.status === 'diff') main = <DiffView diff={loaded.diff} fill label={`Changes to ${file.path}`} />
    else main = <ContentView content={loaded.content} side={view === 'base' ? 'base' : 'head'} />
  }

  const recordedCount = touch.edits + touch.reads
  return (
    <section className="panel review" aria-label="File review">
      <div className="review-head">
        {review && (
          <button type="button" className="link-button review-back" onClick={() => selectChangedFile(null)}>
            <Glyph name="left" size={13} /> Back to review
          </button>
        )}
        <p className="review-path" title={file.path}>
          {dir !== '.' && <span className="cf-dir">{dir}/</span>}
          <strong>{basename(file.path)}</strong>
        </p>
        <p className="review-stats">
          <span className="cf-status" data-status={file.status} aria-hidden="true">
            {file.untracked ? 'U' : file.status}
          </span>
          <span>{file.untracked ? 'New, not tracked yet' : STATUS_WORD[file.status]}</span>
          {delta && (
            <span className="review-delta">
              <span className="add">+{delta.add}</span> <span className="del">−{delta.del}</span>
            </span>
          )}
          {file.oldPath && <span className="review-from">from {file.oldPath}</span>}
        </p>
        <div className="segmented" role="group" aria-label="Show">
          <button type="button" aria-pressed={view === 'diff'} onClick={() => setView('diff')}>
            Changes
          </button>
          <button type="button" aria-pressed={view === 'base'} onClick={() => setView('base')}>
            Base
          </button>
          <button type="button" aria-pressed={view === 'head'} onClick={() => setView('head')}>
            Head
          </button>
        </div>
      </div>

      <div className="review-view">{main}</div>

      <div className="review-evidence">
        <LinkedEvidence derived={derived} path={file.path} />

        {recordedCount === 0 ? (
          <p className="note">No recorded step names this file. It may have changed outside this session, or the log may not record it.</p>
        ) : (
          <p className="note">
            Recorded in this session: {plural(touch.edits, 'edit')}
            {touch.failedEdits > 0 ? ` (${touch.failedEdits} failed)` : ''}, {plural(touch.reads, 'read')}. Matched to this file by recorded path.
          </p>
        )}

        {touch.edits > 0 && touch.lastEdit < 0 && <p className="note">Every recorded edit to this file failed, so this log does not show how it changed.</p>}

        {touch.lastEdit >= 0 && touch.validationAfter < 0 && (
          <div className="callout callout-amber" role="note">
            <Glyph name="alert" size={16} />
            <div>
              <p className="callout-title">No later validation recorded</p>
              <p>
                Within this imported session, no command that looks like a test, build or lint ran after the last recorded edit to this file. <span className="tag">Heuristic</span> Matched by command wording. Other sessions or
                CI may have checked it.
              </p>
            </div>
          </div>
        )}
        {touch.validationAfter >= 0 && (
          <p className="note">
            A later command that looks like validation was recorded. It is not known whether it exercised this file.{' '}
            <button type="button" className="link-button" onClick={showValidation}>
              Show that command
            </button>
          </p>
        )}

        <div className="actions">
          <button type="button" className="button" onClick={openSource} disabled={touch.lastEdit < 0 && touch.firstRead < 0}>
            {touch.lastEdit >= 0 ? 'Open last recorded edit' : 'Open first recorded read'}
          </button>
        </div>
      </div>
    </section>
  )
}
