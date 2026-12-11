// Small pieces every pull request view shares: who wrote a record, what state a thread is in, and where the record lives
// on GitHub. Author kind and thread state are always shown as a glyph plus words, never as colour alone.
import { useState, type ReactElement, type ReactNode } from 'react'
import { formatDateTime, plural } from '@core/format'
import { shortSha, type PrActor, type PrActorKind, type PrFileMention, type PrNote, type PrThread } from '@core/pr'
import { actorKind, safeUrl, type PrLineMark, type PrMentionRef, type PrPin } from '@core/prFeedback'
import { copyText } from '../components/clipboard'
import { Glyph, type GlyphName } from '../components/glyphs'

export type PrProvenance = 'github' | 'derived' | 'heuristic'

const PROV_LABEL: Record<PrProvenance, string> = { github: 'GitHub record', derived: 'Derived', heuristic: 'Heuristic' }

const PROV_HELP: Record<PrProvenance, string> = {
  github: 'A value GitHub returned for the pinned revision: what changed, who wrote it and when.',
  derived: 'Computed from GitHub records by a fixed rule. The rule is shown beside it.',
  heuristic: 'A guess from file names and imports. It can be wrong, and it is a suggestion, not a finding.'
}

/** Reuses the session provenance pills. A pull request's facts come from GitHub, so the first one says so. */
export function PrPill({ value }: { value: PrProvenance }): ReactElement {
  const tone = value === 'github' ? 'recorded' : value
  return (
    <span className={`prov prov-${tone}`} title={PROV_HELP[value]}>
      {PROV_LABEL[value]}
    </span>
  )
}

export const KIND_LABEL: Record<PrActorKind, string> = { copilot: 'Copilot', bot: 'Bot', human: 'Human', unknown: 'Unknown author' }

export const KIND_GLYPH: Record<PrActorKind, GlyphName> = { copilot: 'spark', bot: 'cube', human: 'bubble', unknown: 'question' }

export function kindLabelOf(actor: PrActor | null): string {
  return KIND_LABEL[actorKind(actor)]
}

/** The author of a record: login exactly as GitHub gave it, with the kind GitHub's account record supports. */
export function ActorBadge({ actor }: { actor: PrActor | null }): ReactElement {
  const kind = actorKind(actor)
  const title = actor ? `GitHub account type: ${actor.type || 'unknown'}` : 'GitHub returned no account for this record (it may have been deleted).'
  return (
    <span className="pr-actor" data-kind={kind} title={title}>
      <Glyph name={KIND_GLYPH[kind]} size={12} />
      <span className="pr-actor-name">{actor ? actor.login : 'Account unavailable'}</span>
      <span className="pr-kind">{KIND_LABEL[kind]}</span>
    </span>
  )
}

export function formatWhen(iso: string | null, short = false): string {
  if (!iso) return '—'
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return '—'
  return short ? new Date(ms).toLocaleDateString([], { dateStyle: 'medium' }) : formatDateTime(ms)
}

/** A GitHub timestamp, as a date and time (or a date alone when `short`). The machine-readable value stays on the element. */
export function When({ iso, prefix, short }: { iso: string | null; prefix?: string; short?: boolean }): ReactElement | null {
  if (!iso) return null
  return (
    <time className="pr-when" dateTime={iso} title={short ? formatWhen(iso) : undefined}>
      {prefix ? `${prefix} ` : ''}
      {formatWhen(iso, short)}
    </time>
  )
}

/** Where a thread's anchor stands against the pinned revision, in words. */
export function anchorWords(thread: PrThread): string {
  const a = thread.anchor
  switch (a.state) {
    case 'current':
      return `${a.side === 'LEFT' ? 'Base side, ' : ''}line ${a.line}`
    case 'outdated':
      return 'Outdated: the code it was written on has changed'
    case 'other-revision':
      return 'Written on a different revision than the pinned one'
    default:
      return 'About the file'
  }
}

/** The few characters a list row has for a thread's position: a line number, or the reason there is none. */
export function anchorTag(thread: PrThread): string {
  const a = thread.anchor
  switch (a.state) {
    case 'current':
      return `${a.side === 'LEFT' ? 'base ' : ''}line ${a.line}`
    case 'outdated':
    case 'other-revision':
      return a.originalLine !== null ? `was line ${a.originalLine}` : a.state === 'outdated' ? 'no current line' : 'other revision'
    default:
      return 'whole file'
  }
}

/** Where a thread sits, in a few words for a list row. An outdated thread names the line it was written on, never a current one. */
export function anchorShort(thread: PrThread): string {
  const a = thread.anchor
  switch (a.state) {
    case 'current':
      return `${a.side === 'LEFT' ? 'base side, ' : ''}line ${a.line}`
    case 'outdated':
      return a.originalLine !== null ? `outdated, written on line ${a.originalLine}` : 'outdated'
    case 'other-revision':
      return 'written on another revision'
    default:
      return 'whole file'
  }
}

const REVIEW_STATE: Record<string, string> = {
  APPROVED: 'Approved',
  CHANGES_REQUESTED: 'Changes requested',
  COMMENTED: 'Commented',
  DISMISSED: 'Dismissed',
  PENDING: 'Pending'
}

/** What a pull-request-level record is, in words: a discussion comment, or a review with the state GitHub recorded for it. */
export function noteStateWords(note: PrNote): string {
  if (note.kind === 'discussion') return 'Discussion comment'
  return `Review${note.state ? `, ${REVIEW_STATE[note.state] ?? note.state.toLowerCase().replace(/_/g, ' ')}` : ''}`
}

/** One line of a longer text: runs of whitespace collapse to a space, and a long text ends in an ellipsis. */
export function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

/** Open or resolved, plus whether the anchor still applies. */
export function ThreadState({ thread }: { thread: PrThread }): ReactElement {
  const stale = thread.anchor.state === 'outdated' || thread.anchor.state === 'other-revision'
  return (
    <span className="pr-state-set">
      <span className="pr-state" data-state={thread.resolved ? 'resolved' : 'open'}>
        <Glyph name={thread.resolved ? 'check' : 'dot'} size={12} />
        {thread.resolved ? 'Resolved' : 'Open'}
      </span>
      {stale && (
        <span className="pr-state" data-state="outdated" title={anchorWords(thread)}>
          <Glyph name="clock" size={12} />
          {thread.anchor.state === 'outdated' ? 'Outdated' : 'Other revision'}
        </span>
      )}
    </span>
  )
}

// --- Pins ---------------------------------------------------------------------------------------------------------------

export type PinKind = PrActorKind | 'mixed'

interface Counted {
  copilot: number
  bot: number
  human: number
  unknown: number
}

/** The author kind a pin is tinted by: the single kind present, else `mixed`. Colour is never the only cue; shapes differ too. */
export function pinKind(c: Counted): PinKind {
  const kinds = (['copilot', 'bot', 'human', 'unknown'] as const).filter((k) => c[k] > 0)
  return kinds.length === 1 ? kinds[0] : 'mixed'
}

function authorWords(c: Counted): string {
  const parts: string[] = []
  if (c.copilot) parts.push(`${c.copilot} Copilot`)
  if (c.bot) parts.push(`${c.bot} other ${c.bot === 1 ? 'bot' : 'bots'}`)
  if (c.human) parts.push(`${c.human} human`)
  if (c.unknown) parts.push(`${c.unknown} unknown author`)
  return parts.join(', ')
}

const pinGlyph = (kind: PinKind): GlyphName => (kind === 'mixed' ? 'bubble' : KIND_GLYPH[kind])

/** Plain words for a file's pin. It counts the threads that are loaded, which can be fewer than GitHub holds. */
export function pinWords(pin: PrPin): string {
  const stale = pin.stale > 0 ? `, ${pin.stale} without a line on this revision` : ''
  return `${plural(pin.total, 'review thread')} (${authorWords(pin)}): ${pin.open} open, ${pin.resolved} resolved${stale}`
}

/** A file's thread count, tinted by who wrote them and whether any are still open. Decorative: the row names the same facts. */
export function PinBadge({ pin }: { pin: PrPin }): ReactElement {
  const kind = pinKind(pin)
  return (
    <span className="pr-pin" data-kind={kind} data-state={pin.open > 0 ? 'open' : 'resolved'} data-stale={pin.stale === pin.total ? '' : undefined} title={pinWords(pin)} aria-hidden="true">
      <Glyph name={pinGlyph(kind)} size={11} />
      <span>{pin.total}</span>
    </span>
  )
}

export function markWords(mark: PrLineMark): string {
  const where = `line ${mark.line}${mark.side === 'LEFT' ? ' on the base side' : ''}`
  return `${plural(mark.threads.length, 'review thread')} on ${where} (${authorWords(mark)}): ${mark.open} open, ${mark.resolved} resolved. Open the discussion.`
}

/** The pin in a diff's gutter. It is a button so the discussion is reachable from the keyboard as well. */
export function LineMarkButton({ mark, selected, onOpen }: { mark: PrLineMark; selected: boolean; onOpen: (mark: PrLineMark) => void }): ReactElement {
  const kind = pinKind(mark)
  const words = markWords(mark)
  return (
    <button type="button" className="pr-pin diff-pin" data-kind={kind} data-state={mark.open > 0 ? 'open' : 'resolved'} aria-label={words} title={words} aria-current={selected ? 'true' : undefined} onClick={() => onOpen(mark)}>
      <Glyph name={pinGlyph(kind)} size={11} />
      {mark.threads.length > 1 && <span>{mark.threads.length}</span>}
    </button>
  )
}

// --- Mentions -----------------------------------------------------------------------------------------------------------
// A discussion comment or review summary can link to a changed file with a GitHub source link. TRACE shows such a link as
// a mention: where the comment pointed, as it was written. A mention is not a review thread. It has no open or resolved
// state and no line on the pinned revision, so it never feeds a pin, a gutter mark or the board, and nothing here says the
// comment is right: TRACE matched the link's file by a fixed rule and did not read the commit or check the line.

const lineWords = (m: PrFileMention): string => (m.line === null ? '' : m.endLine !== null ? `lines ${m.line}–${m.endLine}` : `line ${m.line}`)

const sideWords = (m: PrFileMention): string => (m.side === 'RIGHT' ? 'right side' : m.side === 'LEFT' ? 'left side' : '')

/** What the link points at, in words: the commit it names (TRACE did not read it), the side of that commit's diff, the line. */
export function mentionPlace(m: PrFileMention): string {
  const detail = [sideWords(m), lineWords(m)].filter(Boolean).join(', ')
  return `${m.kind === 'blob' ? 'the file' : 'the diff'} at commit ${shortSha(m.commitSha)}${detail ? `, ${detail}` : ''}`
}

/** The few characters a list row has for where a mention points. */
export function mentionTag(m: PrFileMention): string {
  return [shortSha(m.commitSha), sideWords(m), lineWords(m)].filter(Boolean).join(' · ')
}

export const mentionKind = (note: PrNote): string => (note.kind === 'review' ? 'Review summary mention' : 'Discussion mention')

/** How many changed files a comment links to (two links to one file count once). */
export const linkedFiles = (note: PrNote): number => new Set(note.mentions.map((m) => m.path)).size

/** The full words behind a mention row: who wrote it, that its resolution is unknown, and where the link points. */
export function mentionLabel({ note, mention }: PrMentionRef): string {
  const who = note.author ? note.author.login : 'Account unavailable'
  return `${who}, ${kindLabelOf(note.author)}. ${mentionKind(note)}, resolution unknown. Points to ${mentionPlace(mention)}. ${clip(note.excerpt, 90)}`
}

/** What the links sit in: discussion comments, review summaries, or (when both link to the file) the plain word. */
function mentionNoun(refs: readonly PrMentionRef[]): string {
  const kinds = new Set(refs.map((r) => r.note.kind))
  if (kinds.size > 1) return 'mention'
  return kinds.has('review') ? 'review summary mention' : 'discussion mention'
}

/** Plain words for a file's mention chip. It counts links in the comments that are loaded. */
export function mentionWords(refs: readonly PrMentionRef[]): string {
  const counts: Counted = { copilot: 0, bot: 0, human: 0, unknown: 0 }
  for (const r of refs) counts[actorKind(r.note.author)] += 1
  return `${plural(refs.length, mentionNoun(refs))} (${authorWords(counts)}), resolution unknown`
}

/** How many comments link to a file. A dotted outline and a link glyph tell it from a thread pin. Decorative: the row names the same facts. */
export function MentionBadge({ refs }: { refs: readonly PrMentionRef[] }): ReactElement {
  return (
    <span className="pr-pin pr-mention-pin" data-kind="mention" title={mentionWords(refs)} aria-hidden="true">
      <Glyph name="link" size={11} />
      <span>{refs.length}</span>
    </span>
  )
}

/** What a mention is, and that nothing records whether the point it makes was addressed. */
export function MentionState({ note }: { note: PrNote }): ReactElement {
  return (
    <span className="pr-state-set">
      <span className="pr-state" data-state="mention">
        <Glyph name="link" size={12} />
        {mentionKind(note)}
      </span>
      <span className="pr-state" data-state="unknown" title="GitHub does not record whether a comment that links to a file was addressed.">
        <Glyph name="question" size={12} />
        Resolution unknown
      </span>
    </span>
  )
}

// --- Links --------------------------------------------------------------------------------------------------------------

/** A link to a record on GitHub. Nothing renders unless the URL is a plain https link. */
export function SourceLink({ url, children, title }: { url: string | null; children: ReactNode; title?: string }): ReactElement | null {
  const href = safeUrl(url)
  if (!href) return null
  return (
    <a className="link-button pr-link" href={href} target="_blank" rel="noopener noreferrer" title={title ?? href}>
      {children}
      <Glyph name="external" size={12} />
    </a>
  )
}

/** The canvas can block pop-ups, so the address is always copyable too. */
export function CopyLink({ url, label = 'Copy link' }: { url: string | null; label?: string }): ReactElement | null {
  const [state, setState] = useState<'idle' | 'done' | 'failed'>('idle')
  const href = safeUrl(url)
  if (!href) return null
  return (
    <button
      type="button"
      className="link-button pr-link"
      onClick={() => {
        void copyText(href).then((ok) => setState(ok ? 'done' : 'failed'))
      }}
    >
      <Glyph name={state === 'done' ? 'check' : 'copy'} size={12} />
      {state === 'done' ? 'Copied' : state === 'failed' ? 'Copy failed' : label}
    </button>
  )
}
