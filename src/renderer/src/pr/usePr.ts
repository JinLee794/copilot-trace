// Pull request views read the same store slice. These hooks derive what they share (which loaded threads are visible
// under the filters, and where each lands) once per change rather than once per component.
import { useMemo } from 'react'
import type { PrOpened, PrThread } from '@core/pr'
import { buildPathIndex, lineMarksFor, pinsByPath, threadMatches, type PrFilters, type PrLineMark, type PrPin } from '@core/prFeedback'
import { useTrace } from '../store'

const EMPTY_INDEX: ReadonlyMap<string, string> = new Map()
const NO_PINS: ReadonlyMap<string, PrPin> = new Map()
const NO_MARKS: ReadonlyMap<string, PrLineMark> = new Map()
const NO_THREADS: readonly PrThread[] = []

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
