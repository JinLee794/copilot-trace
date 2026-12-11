// Pull request views read the same store slice. These hooks derive what they share (which loaded threads are visible
// under the filters, and where each lands) once per change rather than once per component.
import { useMemo } from 'react'
import type { PrNote, PrOpened, PrThread } from '@core/pr'
import { DEFAULT_PR_FILTERS, buildPathIndex, lineMarksFor, mentionsByPath, pinsByPath, threadMatches, type PrFilters, type PrLineMark, type PrMentionRef, type PrPin } from '@core/prFeedback'
import { useTrace, type PrFeed } from '../store'

const EMPTY_INDEX: ReadonlyMap<string, string> = new Map()
const NO_PINS: ReadonlyMap<string, PrPin> = new Map()
const NO_MARKS: ReadonlyMap<string, PrLineMark> = new Map()
const NO_THREADS: readonly PrThread[] = []
const NO_MENTIONS: ReadonlyMap<string, readonly PrMentionRef[]> = new Map()
const NO_REFS: readonly PrMentionRef[] = []

export const usePrOpened = (): PrOpened | null => useTrace((s) => s.pr.opened)

/** True while a pull request revision (not a local session) is what Final changes and Architecture show. */
export const usePrMode = (): boolean => useTrace((s) => s.pr.opened !== null)

export function usePathIndex(): ReadonlyMap<string, string> {
  const opened = usePrOpened()
  return useMemo(() => (opened ? buildPathIndex(opened.changes.files) : EMPTY_INDEX), [opened])
}

/** Loaded threads that pass the author and status filters. Everything that draws a pin uses this list. */
export function useVisibleThreads(): readonly PrThread[] {
  const items = useTrace((s) => s.pr.threads.items)
  const filters = useTrace((s) => s.pr.filters)
  return useMemo(() => (items.length === 0 ? NO_THREADS : visibleThreads(items, filters)), [items, filters])
}

export function visibleThreads(items: readonly PrThread[], filters: PrFilters): PrThread[] {
  return items.filter((t) => threadMatches(t, filters))
}

/** Pins per inventory path, and how many visible threads sit on a path the listed files do not contain. */
export function usePrPins(): { byPath: ReadonlyMap<string, PrPin>; unplaced: number } {
  const threads = useVisibleThreads()
  const index = usePathIndex()
  return useMemo(() => (threads.length === 0 ? { byPath: NO_PINS, unplaced: 0 } : pinsByPath(threads, index)), [threads, index])
}

/** Gutter pins for one file: visible threads with a line on the pinned revision, keyed by side and line. */
export function useLineMarks(path: string | null): ReadonlyMap<string, PrLineMark> {
  const threads = useVisibleThreads()
  const index = usePathIndex()
  return useMemo(() => (path && threads.length > 0 ? lineMarksFor(path, threads, index) : NO_MARKS), [path, threads, index])
}

/**
 * Verified links from the loaded discussion comments and review summaries to a changed file, grouped by that file. These
 * are mentions, not threads: they have no open or resolved state, so they never feed a pin, a gutter mark or the board.
 */
export function useMentionIndex(): ReadonlyMap<string, readonly PrMentionRef[]> {
  const discussion = useTrace((s) => s.pr.discussion.items)
  const reviews = useTrace((s) => s.pr.reviews.items)
  const filters = useTrace((s) => s.pr.filters)
  return useMemo(() => (discussion.length + reviews.length === 0 ? NO_MENTIONS : mentionsByPath([...discussion, ...reviews], filters)), [discussion, reviews, filters])
}

/** The mentions of one file that pass the author filter, and how many that filter hides. */
export function useFileMentions(path: string | null): { shown: readonly PrMentionRef[]; hidden: number } {
  const discussion = useTrace((s) => s.pr.discussion.items)
  const reviews = useTrace((s) => s.pr.reviews.items)
  const filters = useTrace((s) => s.pr.filters)
  return useMemo(() => {
    if (!path || discussion.length + reviews.length === 0) return { shown: NO_REFS, hidden: 0 }
    const notes = [...discussion, ...reviews]
    const shown = mentionsByPath(notes, filters).get(path) ?? NO_REFS
    const all = filters.author === 'all' ? shown : (mentionsByPath(notes, DEFAULT_PR_FILTERS).get(path) ?? NO_REFS)
    return { shown, hidden: all.length - shown.length }
  }, [discussion, reviews, filters, path])
}

/** How much of the discussion is loaded. A link is found only in a comment that is loaded, so no mention is not no link. */
export function useMentionReach(): { failed: boolean; busy: boolean; more: boolean; loaded: number; total: number } {
  const counts = useTrace((s) => s.pr.opened?.snapshot.feedback)
  const discussion = useTrace((s) => s.pr.discussion)
  const reviews = useTrace((s) => s.pr.reviews)
  return useMemo(() => {
    const pending = (feed: PrFeed<PrNote>, count: number): boolean => feed.status === 'loading' || (feed.status === 'idle' && count > 0)
    return {
      failed: discussion.status === 'error' || reviews.status === 'error',
      busy: pending(discussion, counts?.discussion ?? 0) || pending(reviews, counts?.reviews ?? 0),
      more: discussion.next !== null || reviews.next !== null,
      loaded: discussion.items.length + discussion.omitted + reviews.items.length + reviews.omitted,
      total: (counts?.discussion ?? 0) + (counts?.reviews ?? 0)
    }
  }, [counts, discussion, reviews])
}

const RANK: Record<PrThread['anchor']['state'], number> = { current: 0, file: 1, 'other-revision': 2, outdated: 3 }

/** Where a thread sits in its file, for ordering: lines on the pinned revision first, then whole-file, then stale ones. */
export function compareThreads(a: PrThread, b: PrThread): number {
  const ra = RANK[a.anchor.state]
  const rb = RANK[b.anchor.state]
  if (ra !== rb) return ra - rb
  const la = a.anchor.line ?? a.anchor.originalLine ?? 0
  const lb = b.anchor.line ?? b.anchor.originalLine ?? 0
  if (la !== lb) return la - lb
  return (a.createdAt ?? '').localeCompare(b.createdAt ?? '') || a.id.localeCompare(b.id)
}

/** Loaded threads on one file, ordered, with how many the filters hide. */
export function useFileThreads(path: string | null): { shown: readonly PrThread[]; hidden: number; loaded: number } {
  const all = useTrace((s) => s.pr.threads.items)
  const filters = useTrace((s) => s.pr.filters)
  const index = usePathIndex()
  return useMemo(() => {
    if (!path || all.length === 0) return { shown: NO_THREADS, hidden: 0, loaded: 0 }
    const onFile = all.filter((t) => index.get(t.anchor.path) === path)
    const shown = onFile.filter((t) => threadMatches(t, filters)).sort(compareThreads)
    return { shown, hidden: onFile.length - shown.length, loaded: onFile.length }
  }, [all, filters, index, path])
}
