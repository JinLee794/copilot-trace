// Puts what a Copilot session did, and what the final changes touched, onto the parts of the map. The two inputs are
// facts from elsewhere in the app (the session's file list and the Git comparison); this file only joins them to the
// analyzer's files, so the join is the only thing a reader has to trust here.
import { basename, pathsMatchBySuffix, toPosix } from '../paths'
import type { CodebaseMap } from './types'

export interface TouchInput {
  /** The path as the session recorded it, usually absolute. */
  path: string
  reads: number
  edits: number
  failures: number
}

export interface ChangeInput {
  /** Repository-relative path. */
  path: string
  status: string
  additions: number | null
  deletions: number | null
}

export interface Activity {
  reads: number
  edits: number
  failures: number
  /** Distinct files of this part that the session touched. */
  touchedFiles: number
  /** Files of this part in the final changes. */
  changedFiles: number
  added: number
  removed: number
}

export interface FileActivity {
  reads: number
  edits: number
  failures: number
  change: ChangeInput | null
}

export interface Overlay {
  /** One entry per node of the map, in order. */
  nodes: Activity[]
  /** Activity per file, keyed by index into `CodebaseMap.files`. Files of infrastructure nodes are keyed by `-(node + 1)`. */
  files: Map<number, FileActivity>
  /** Touched files that are not in the analyzed repository (another folder, or a file the analysis does not read). */
  unmatchedTouches: number
  /** Changed files that belong to no part: configuration, documents, assets. */
  unmappedChanges: ChangeInput[]
  touchedTotal: number
  changedTotal: number
}

const empty = (): Activity => ({ reads: 0, edits: 0, failures: 0, touchedFiles: 0, changedFiles: 0, added: 0, removed: 0 })

export function buildOverlay(map: CodebaseMap, touches: readonly TouchInput[], changes: readonly ChangeInput[]): Overlay {
  const nodes = map.nodes.map(empty)
  const files = new Map<number, FileActivity>()
  const byBase = new Map<string, number[]>()
  map.files.forEach((f, i) => {
    const key = basename(f.path)
    const list = byBase.get(key)
    if (list) list.push(i)
    else byBase.set(key, [i])
  })
  const byPath = new Map(map.files.map((f, i) => [f.path, i]))
  // Infrastructure nodes stand for the file that declares them, so activity on that file lands on the node.
  const infraByPath = new Map<string, number>()
  map.nodes.forEach((n, i) => {
    if (n.kind === 'infra' && n.dir) infraByPath.set(toPosix(n.dir), i)
  })

  const entry = (key: number): FileActivity => {
    let e = files.get(key)
    if (!e) files.set(key, (e = { reads: 0, edits: 0, failures: 0, change: null }))
    return e
  }

  let unmatchedTouches = 0
  let touchedTotal = 0

  // The session records absolute paths. For files of this repository the folder in front of the repository's own path is
  // the same every time, so the most common one is the repository's root. That tells its files from same-named files of
  // another folder the session also touched (`index.ts`, `main.py`, `package.json`).
  const votes = new Map<string, number>()
  for (const t of touches) {
    if (t.reads + t.edits + t.failures === 0) continue
    const full = toPosix(t.path)
    for (const i of byBase.get(basename(t.path)) ?? []) {
      const rel = map.files[i].path
      if (!rel.includes('/') || full.length <= rel.length || !full.endsWith('/' + rel)) continue
      const prefix = full.slice(0, full.length - rel.length)
      votes.set(prefix, (votes.get(prefix) ?? 0) + 1)
    }
  }
  const root = [...votes].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? null
  const inRepo = (touched: string, own: string): boolean => {
    const full = toPosix(touched)
    return full === own || root === null || full === root + own
  }

  for (const t of touches) {
    if (t.reads + t.edits + t.failures === 0) continue
    touchedTotal++
    let best = -1
    for (const i of byBase.get(basename(t.path)) ?? []) {
      if (pathsMatchBySuffix(t.path, map.files[i].path) && inRepo(t.path, map.files[i].path) && (best < 0 || map.files[i].path.length > map.files[best].path.length)) best = i
    }
    let node = -1
    let key = 0
    if (best >= 0) {
      node = map.files[best].node
      key = best
    } else {
      for (const [path, index] of infraByPath) {
        if (pathsMatchBySuffix(t.path, path) && inRepo(t.path, path)) {
          node = index
          key = -(index + 1)
          break
        }
      }
    }
    if (node < 0) {
      unmatchedTouches++
      continue
    }
    const e = entry(key)
    e.reads += t.reads
    e.edits += t.edits
    e.failures += t.failures
    const a = nodes[node]
    a.reads += t.reads
    a.edits += t.edits
    a.failures += t.failures
    a.touchedFiles++
  }

  const unmappedChanges: ChangeInput[] = []
  for (const c of changes) {
    const path = toPosix(c.path)
    const index = byPath.get(path)
    let node = -1
    let key = 0
    if (index !== undefined) {
      node = map.files[index].node
      key = index
    } else {
      const infra = infraByPath.get(path)
      if (infra !== undefined) {
        node = infra
        key = -(infra + 1)
      }
    }
    if (node < 0) {
      unmappedChanges.push(c)
      continue
    }
    entry(key).change = c
    const a = nodes[node]
    a.changedFiles++
    a.added += c.additions ?? 0
    a.removed += c.deletions ?? 0
  }
  return { nodes, files, unmatchedTouches, unmappedChanges, touchedTotal, changedTotal: changes.length }
}

/** Nodes the session edited or the final changes touched, for the "This session" lens. */
export function activeNodes(overlay: Overlay): { touched: Set<number>; edited: Set<number>; failed: Set<number>; changed: Set<number> } {
  const out = { touched: new Set<number>(), edited: new Set<number>(), failed: new Set<number>(), changed: new Set<number>() }
  overlay.nodes.forEach((a, i) => {
    if (a.touchedFiles > 0) out.touched.add(i)
    if (a.edits > 0) out.edited.add(i)
    if (a.failures > 0) out.failed.add(i)
    if (a.changedFiles > 0) out.changed.add(i)
  })
  return out
}
