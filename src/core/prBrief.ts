// A pull request's change brief. Three layers, never blended:
// - Facts: counted from the file inventory GitHub listed (status, additions, deletions, folders).
// - Derived: import relationships between changed files, read from the architecture map of the pinned head, when one exists.
// - Heuristic: a suggested reading order built from those two. It is a convenience, not a judgement about importance or risk.
import { fileRole, langOf } from './arch/inventory'
import type { CodebaseMap } from './arch/types'
import type { ChangedFile } from './gitTypes'
import { type ChangeKind, changeKind, directoryArea } from './review'

export interface PrAreaBrief {
  key: string
  label: string
  files: number
  additions: number
  deletions: number
  /** Files of the area with no line counts. */
  uncounted: number
}

export interface PrChangeBrief {
  files: number
  kinds: Record<ChangeKind, number>
  /** Sums over the listed files that report line counts. */
  additions: number
  deletions: number
  /** Listed files with no line counts (binary files, or counts GitHub did not report). */
  uncounted: number
  binary: number
  /** Files whose path looks like a test (matched by path only). */
  tests: number
  /** Largest folders first. */
  areas: PrAreaBrief[]
  moreAreas: number
}

export type AreaOf = (path: string) => { key: string; label: string }

export function buildChangeBrief(files: readonly ChangedFile[], options: { areas?: number; areaOf?: AreaOf } = {}): PrChangeBrief {
  const areaOf = options.areaOf ?? directoryArea
  const kinds: Record<ChangeKind, number> = { added: 0, modified: 0, deleted: 0, renamed: 0, other: 0 }
  const areas = new Map<string, PrAreaBrief>()
  let additions = 0
  let deletions = 0
  let uncounted = 0
  let binary = 0
  let tests = 0
  for (const f of files) {
    kinds[changeKind(f.status)] += 1
    const unreported = f.additions === null || f.deletions === null
    if (unreported) uncounted += 1
    additions += f.additions ?? 0
    deletions += f.deletions ?? 0
    if (f.binary) binary += 1
    if (fileRole(f.path, langOf(f.path)) === 'test') tests += 1
    const area = areaOf(f.path)
    let a = areas.get(area.key)
    if (!a) areas.set(area.key, (a = { key: area.key, label: area.label, files: 0, additions: 0, deletions: 0, uncounted: 0 }))
    a.files += 1
    a.additions += f.additions ?? 0
    a.deletions += f.deletions ?? 0
    if (unreported) a.uncounted += 1
  }
  const ordered = [...areas.values()].sort((x, y) => y.files - x.files || x.label.localeCompare(y.label))
  const limit = options.areas ?? 6
  return { files: files.length, kinds, additions, deletions, uncounted, binary, tests, areas: ordered.slice(0, limit), moreAreas: Math.max(0, ordered.length - limit) }
}

interface LineTotals {
  additions: number
  deletions: number
}

/**
 * GitHub reports line totals for the pull request and, separately, per file. They need not agree (a real pull request lists
 * 135 files that add up to +31,572 while GitHub counts +42,438 for it). Only a whole file list can be compared: a partial
 * one is already disclosed as partial. TRACE shows both figures and does not reconcile or explain them.
 */
export function totalsDisagree(github: LineTotals, listed: LineTotals, partial: boolean): boolean {
  return !partial && (github.additions !== listed.additions || github.deletions !== listed.deletions)
}

// --- Relationships (derived) -----------------------------------------------------------------------------------

export interface ChangedGraph {
  /** `changed path -> changed paths it imports`. */
  imports: Map<string, string[]>
  importedBy: Map<string, number>
  edges: number
}

/** Import edges between changed files, from an architecture map of the pinned head. Null when no map is loaded. */
export function changedGraph(files: readonly ChangedFile[], map: CodebaseMap | null): ChangedGraph | null {
  if (!map) return null
  const changed = new Set<string>()
  for (const f of files) if (f.status !== 'D') changed.add(f.path)
  const imports = new Map<string, string[]>()
  const importedBy = new Map<string, number>()
  let edges = 0
  for (const file of map.files) {
    if (!changed.has(file.path)) continue
    const targets = new Set<string>()
    for (const index of file.imports) {
      const target = map.files[index]?.path
      if (target && target !== file.path && changed.has(target)) targets.add(target)
    }
    if (targets.size === 0) continue
    imports.set(file.path, [...targets].sort())
    for (const target of targets) importedBy.set(target, (importedBy.get(target) ?? 0) + 1)
    edges += targets.size
  }
  return { imports, importedBy, edges }
}

export interface PrRelationships {
  /** `imports`: read from the architecture map of the pinned head. `none`: no map is loaded for this revision. */
  basis: 'imports' | 'none'
  edges: number
  /** Changed files with at least one import edge to or from another changed file. */
  linked: number
  /** Changed files most imported by other changed files. */
  top: { path: string; importedBy: number }[]
}

export function buildRelationships(files: readonly ChangedFile[], map: CodebaseMap | null, top = 5): PrRelationships {
  const graph = changedGraph(files, map)
  if (!graph) return { basis: 'none', edges: 0, linked: 0, top: [] }
  const linked = new Set<string>([...graph.imports.keys(), ...graph.importedBy.keys()])
  const ranked = [...graph.importedBy.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, top)
  return { basis: 'imports', edges: graph.edges, linked: linked.size, top: ranked.map(([path, importedBy]) => ({ path, importedBy })) }
}

// --- Reading route (heuristic) ---------------------------------------------------------------------------------

export type PrRouteGroup = 'code' | 'test' | 'other' | 'removed'

export const ROUTE_GROUPS: Record<PrRouteGroup, string> = { code: 'Code', test: 'Tests', other: 'Docs and configuration', removed: 'Deleted files' }

const GROUP_ORDER: Record<PrRouteGroup, number> = { code: 0, test: 1, other: 2, removed: 3 }

export interface PrRouteStop {
  path: string
  group: PrRouteGroup
  /** Changed files this one imports / that import it. Zero unless a map is loaded. */
  imports: number
  importedBy: number
  /** 0 for files that import no other changed file; otherwise one more than the deepest changed file they import. */
  depth: number
}

export interface PrReadingRoute {
  basis: 'imports' | 'paths'
  stops: PrRouteStop[]
}

/** Longest import chain below each changed file. Cycles are cut where they close, so the result is stable. */
function importDepths(graph: ChangedGraph): Map<string, number> {
  const depth = new Map<string, number>()
  const state = new Map<string, 1 | 2>()
  const frame = (path: string) => ({ path, deps: graph.imports.get(path) ?? [], i: 0, max: -1 })
  const starts = [...graph.imports.keys(), ...graph.importedBy.keys()].sort()
  for (const start of starts) {
    if (state.has(start)) continue
    state.set(start, 1)
    const stack = [frame(start)]
    while (stack.length > 0) {
      const top = stack[stack.length - 1]
      if (top.i < top.deps.length) {
        const dep = top.deps[top.i++]
        const seen = state.get(dep)
        if (seen === undefined) {
          state.set(dep, 1)
          stack.push(frame(dep))
        } else if (seen === 2) {
          top.max = Math.max(top.max, depth.get(dep) ?? 0)
        }
      } else {
        stack.pop()
        const value = top.max + 1
        depth.set(top.path, value)
        state.set(top.path, 2)
        const parent = stack[stack.length - 1]
        if (parent) parent.max = Math.max(parent.max, value)
      }
    }
  }
  return depth
}

export function buildReadingRoute(files: readonly ChangedFile[], map: CodebaseMap | null, areaOf: AreaOf = directoryArea): PrReadingRoute {
  const graph = changedGraph(files, map)
  const depths = graph ? importDepths(graph) : new Map<string, number>()
  const stops: PrRouteStop[] = files.map((f) => {
    const role = fileRole(f.path, langOf(f.path))
    const group: PrRouteGroup = f.status === 'D' ? 'removed' : role === 'source' ? 'code' : role === 'test' ? 'test' : 'other'
    return {
      path: f.path,
      group,
      imports: graph?.imports.get(f.path)?.length ?? 0,
      importedBy: graph?.importedBy.get(f.path) ?? 0,
      depth: depths.get(f.path) ?? 0
    }
  })
  const areaKey = new Map<string, string>()
  const keyOf = (path: string) => {
    let key = areaKey.get(path)
    if (key === undefined) areaKey.set(path, (key = areaOf(path).key))
    return key
  }
  stops.sort((a, b) => GROUP_ORDER[a.group] - GROUP_ORDER[b.group] || a.depth - b.depth || keyOf(a.path).localeCompare(keyOf(b.path)) || a.path.localeCompare(b.path))
  return { basis: graph ? 'imports' : 'paths', stops }
}

/** The rule the route was built with, in words the UI shows next to it. */
export function routeRule(basis: PrReadingRoute['basis']): string {
  return basis === 'imports'
    ? 'Code first, files that import no other changed file before the files that import them, then tests, docs and configuration, then deleted files.'
    : 'Code first, grouped by folder, then tests, docs and configuration, then deleted files. Load the architecture map for import order.'
}
