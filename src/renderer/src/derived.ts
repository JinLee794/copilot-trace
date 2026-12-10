// Everything the views need that follows from (session, filters, tab, focused file). Computed once per change and
// shared; the scene, timeline and lists never re-derive it.
import { facets, isHousekeeping, visibleIndices, type Facets, type FilterState } from '@core/filters'
import { buildLayout, type SceneLayout } from '@core/layout'
import { pathsMatchBySuffix } from '@core/paths'
import { trackOf as playbackTrack, type Track } from '@core/playback'
import { buildAxis, type TimelineAxis } from '@core/timeline'
import { buildTree, type TreeNode } from '@core/tree'
import type { ParsedSession, TraceStep } from '@core/types'
import { useTrace, type Tab } from './store'

export interface Derived {
  steps: TraceStep[]
  /** Step indices in the order they are shown. */
  order: number[]
  layout: SceneLayout
  axis: TimelineAxis
  track: Track
  tree: TreeNode[]
  facets: Facets
  /** Timestamp the offsets are measured from. */
  t0: number
}

const EMPTY: ParsedSession['steps'] = []

/**
 * Steps shown in the "Final changes" timeline. Without a file: the whole recorded journey (minus quiet stretches and
 * housekeeping), which the review board groups into beats. With a file: the recorded edits and reads of that path, plus
 * the commands whose text looks like a test or build run after it was first touched. Those commands are matched by
 * wording only, so the UI labels them as a heuristic.
 */
export function changesOrder(steps: readonly TraceStep[], focusPath: string | null): number[] {
  const out: number[] = []
  if (focusPath === null) {
    for (let i = 0; i < steps.length; i++) if (steps[i].kind !== 'quiet' && !isHousekeeping(steps[i])) out.push(i)
    return out
  }
  let started = false
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i]
    if (s.kind === 'quiet' || isHousekeeping(s)) continue
    const touches = (s.kind === 'edit' || s.kind === 'read') && s.paths.some((p) => pathsMatchBySuffix(p, focusPath))
    const validation = s.kind === 'command' && s.flags.some((f) => f.id === 'validation')
    if (touches) {
      started = true
      out.push(i)
    } else if (validation && started) out.push(i)
  }
  return out
}

// The facet counts and the file tree do not depend on the filters, so a filter change does not rebuild them.
const facetCache = new WeakMap<object, Facets>()
const treeCache = new WeakMap<object, TreeNode[]>()
const NO_FILES: ParsedSession['files'] = []

export function computeDerived(session: ParsedSession | null, filters: FilterState, tab: Tab, focusPath: string | null): Derived {
  const steps = session?.steps ?? EMPTY
  const files = session?.files ?? NO_FILES
  const order = tab === 'changes' ? changesOrder(steps, focusPath) : visibleIndices(steps, filters)
  let counts = facetCache.get(steps)
  if (!counts) facetCache.set(steps, (counts = facets(steps)))
  let tree = treeCache.get(files)
  if (!tree) treeCache.set(files, (tree = buildTree(files)))
  return {
    steps,
    order,
    layout: buildLayout(steps, order),
    axis: buildAxis(steps, order),
    track: playbackTrack(steps, order),
    tree,
    facets: counts,
    t0: session?.meta.startedAt ?? steps[0]?.t0 ?? 0
  }
}

let memo: { session: ParsedSession | null; filters: FilterState; tab: Tab; focusPath: string | null; value: Derived } | null = null

/** One shared result per (session, filters, tab, focused file): every component that asks gets the same object. */
export function derivedFor(session: ParsedSession | null, filters: FilterState, tab: Tab, changesFile: string | null): Derived {
  const focusPath = tab === 'changes' ? changesFile : null
  if (memo && memo.session === session && memo.filters === filters && memo.tab === tab && memo.focusPath === focusPath) return memo.value
  const value = computeDerived(session, filters, tab, focusPath)
  memo = { session, filters, tab, focusPath, value }
  return value
}

export function useDerived(): Derived {
  const session = useTrace((s) => s.session)
  const filters = useTrace((s) => s.filters)
  const tab = useTrace((s) => s.tab)
  const changesFile = useTrace((s) => s.changes.file)
  return derivedFor(session, filters, tab, changesFile)
}
