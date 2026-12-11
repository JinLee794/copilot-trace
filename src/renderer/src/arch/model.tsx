// Shared pieces of the Architecture tab: the overlay of session activity, what a selection highlights, and a few
// small components the left panel, the stage and the inspector all use.
import { useMemo, type ReactElement } from 'react'
import { buildOverlay, type Overlay } from '@core/arch/overlay'
import { reach, type ReachDirection } from '@core/arch/scene'
import type { CodebaseMap, EdgeKind, Evidence, Provenance } from '@core/arch/types'
import { WORKTREE_HEAD, type RepoInfo } from '@core/gitTypes'
import { PROVENANCE_LABEL } from '../labels'
import type { ChangesState, MapPick } from '../store'
import { useTrace } from '../store'

/**
 * The "Final changes" comparison describes the map only when it is for the same repository and its head is what the map
 * read: otherwise a changed path would be pinned on a snapshot it was not taken from.
 */
export function changesDescribe(changes: ChangesState, repo: RepoInfo | null, source: string): boolean {
  if (!changes.set || !repo || changes.repo?.token !== repo.token) return false
  const head = source === WORKTREE_HEAD ? (repo.dirty ? WORKTREE_HEAD : repo.headRef) : source
  return changes.head === head
}

/**
 * What a session did and what its final changes touched, joined to the map's parts. Null until a map exists.
 * With a pull request open the session's recorded files are left out: the map describes the pull request head, and a
 * path some other session read would be pinned on a snapshot it was never read from.
 */
export function useOverlay(): Overlay | null {
  const map = useTrace((s) => s.archMap.map)
  const repo = useTrace((s) => s.archMap.repo)
  const source = useTrace((s) => s.archMap.source)
  const sessionFiles = useTrace((s) => s.session?.files)
  const prMode = useTrace((s) => s.pr.opened !== null)
  const changes = useTrace((s) => s.changes)
  const files = prMode ? undefined : sessionFiles
  const changed = changesDescribe(changes, repo, source) ? changes.set?.files : undefined
  return useMemo(() => (map ? buildOverlay(map, files ?? [], changed ?? []) : null), [map, files, changed])
}

/** Findings per part: warnings, and all of them. */
export function findingCounts(map: CodebaseMap): Array<{ warn: number; all: number }> {
  const out = map.nodes.map(() => ({ warn: 0, all: 0 }))
  for (const f of map.findings) {
    for (const n of new Set(f.nodes)) {
      const slot = out[n]
      if (!slot) continue
      slot.all++
      if (f.level === 'warn') slot.warn++
    }
  }
  return out
}

export interface Focus {
  nodes: ReadonlySet<number>
  edges: ReadonlySet<number>
}

const TRACE_KINDS: ReadonlySet<EdgeKind> = new Set<EdgeKind>(['import', 'ipc', 'http', 'expose', 'socket', 'data', 'builds', 'runs', 'deploys', 'needs'])

function neighbours(map: CodebaseMap, node: number): Focus {
  const nodes = new Set<number>([node])
  const edges = new Set<number>()
  map.edges.forEach((e, i) => {
    if (e.from === node || e.to === node) {
      edges.add(i)
      nodes.add(e.from)
      nodes.add(e.to)
    }
  })
  return { nodes, edges }
}

/** The parts and connections a selection draws attention to; everything else is dimmed. Null means nothing is singled out. */
export function focusFor(map: CodebaseMap, pick: MapPick | null, trace: { node: number; direction: ReachDirection } | null, hover: number | null): Focus | null {
  if (trace && map.nodes[trace.node]) {
    const r = reach(map, trace.node, trace.direction, TRACE_KINDS)
    return { nodes: r.nodes, edges: r.edges }
  }
  if (pick) {
    switch (pick.kind) {
      case 'node':
        return map.nodes[pick.index] ? neighbours(map, pick.index) : null
      case 'edge': {
        const e = map.edges[pick.index]
        return e ? { nodes: new Set([e.from, e.to]), edges: new Set([pick.index]) } : null
      }
      case 'finding': {
        const f = map.findings[pick.index]
        if (!f) return null
        const nodes = new Set(f.nodes)
        for (const i of f.edges) {
          const e = map.edges[i]
          if (e) {
            nodes.add(e.from)
            nodes.add(e.to)
          }
        }
        return { nodes, edges: new Set(f.edges) }
      }
      case 'entry': {
        const n = map.entries[pick.index]?.node ?? -1
        return n >= 0 ? neighbours(map, n) : null
      }
      case 'interface': {
        const i = map.interfaces[pick.index]
        if (!i) return null
        const nodes = new Set([...i.providerNodes, ...i.consumerNodes].filter((n) => n >= 0))
        const edges = new Set<number>()
        map.edges.forEach((e, k) => {
          if (nodes.has(e.from) && nodes.has(e.to) && e.labels.includes(i.name)) edges.add(k)
        })
        return { nodes, edges }
      }
      // A district is a block of a folded map: whoever draws one turns this pick into a `node` pick on that map first.
      case 'district':
        return null
    }
  }
  return hover !== null && map.nodes[hover] ? neighbours(map, hover) : null
}

/** The part a selection is about, for centring the view on it. -1 when it is about no single part. */
export function pickedNode(map: CodebaseMap, pick: MapPick | null): number {
  if (!pick) return -1
  switch (pick.kind) {
    case 'node':
      return pick.index
    case 'edge':
      return map.edges[pick.index]?.from ?? -1
    case 'finding':
      return map.findings[pick.index]?.nodes[0] ?? -1
    case 'entry':
      return map.entries[pick.index]?.node ?? -1
    case 'interface': {
      const i = map.interfaces[pick.index]
      return i?.providerNodes[0] ?? i?.consumerNodes[0] ?? -1
    }
    case 'district':
      return -1
  }
}

const MAP_PROVENANCE_HELP: Record<Provenance, string> = {
  recorded: 'Read directly from the session log.',
  derived: 'Read from the repository by a fixed rule, such as an import that resolves to a file.',
  heuristic: 'A reading of what the facts probably mean, such as which tier a folder belongs to. It can be wrong.'
}

export function ProvPill({ value }: { value: Provenance }): ReactElement {
  return (
    <span className={`prov prov-${value}`} title={MAP_PROVENANCE_HELP[value]}>
      {PROVENANCE_LABEL[value]}
    </span>
  )
}

export function EvidenceList({ items, empty }: { items: readonly Evidence[]; empty?: string }): ReactElement {
  if (items.length === 0) return <p className="empty-note">{empty ?? 'No lines were kept for this.'}</p>
  return (
    <ul className="map-evidence">
      {items.map((e, i) => (
        <li key={`${e.path}:${e.line}:${i}`}>
          <code className="map-ev-where" title={e.path}>
            {e.path}
            {e.line > 0 ? `:${e.line}` : ''}
          </code>
          {e.role && <span className="map-ev-role">{e.role}</span>}
          {e.text && <code className="map-ev-text">{e.text}</code>}
        </li>
      ))}
    </ul>
  )
}
