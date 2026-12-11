// Operations of the Architecture tab: finding the repository, analyzing it, and the lens, tilt and selection controls.
// Components call these; they never talk to the bridge directly.
import type { Lens, ReachDirection, TiltName } from '@core/arch/scene'
import { findDistricts } from '@core/arch/districts'
import { WORKTREE_HEAD, type RepoInfo } from '@core/gitTypes'
import { forgetRepositoryLookup, loadChanges, locateRepository } from './actions'
import { gitFor, gitForPullRequest } from './bridge'
import { playhead, togglePlay } from './playhead'
import { emptyMap, getState, setState, type MapList, type MapPick, type MapState } from './store'

let seq = 0

/** Drops any architecture read that is still running, so it cannot overwrite what is shown now. */
export function cancelMapRead(): void {
  seq++
}

const patch = (change: Partial<MapState>): void => setState({ archMap: { ...getState().archMap, ...change } })

/** Opens the Architecture tab. The repository is the one "Final changes" uses, so both tabs describe the same code. */
export async function openMap(): Promise<void> {
  if (playhead.playing) togglePlay()
  setState({ tab: 'map' })
  void loadChanges()
  const { archMap, handle } = getState()
  // An opened pull request decides its own map (it is read as soon as the revision is pinned).
  if (archMap.status !== 'idle' || getState().pr.opened) return
  const lookup = locateRepository()
  if (!lookup) {
    patch({ status: 'no-repo' })
    return
  }
  patch({ status: 'locating' })
  const found = await lookup
  if (getState().handle !== handle || getState().archMap.status !== 'locating') return
  if (!found.ok) patch({ status: 'error', error: found.error.message })
  else if (!found.value) patch({ status: 'no-repo' })
  else await analyzeMap(found.value, WORKTREE_HEAD)
}

/** Reads `source` (a ref name, or the working tree) of `repo` and shows its map. A part that stays selected keeps its selection. */
export async function analyzeMap(repo: RepoInfo, source: string): Promise<void> {
  const { handle, archMap } = getState()
  const git = gitForPullRequest(handle, repo.token)
  if (!git) return
  const mine = ++seq
  const sameRepo = archMap.repo?.token === repo.token
  const keepId = archMap.pick?.kind === 'node' ? (archMap.map?.nodes[archMap.pick.index]?.id ?? null) : null
  const keepDistrict = archMap.pick?.kind === 'district' && archMap.map ? (findDistricts(archMap.map)[archMap.pick.index]?.id ?? null) : null
  patch({ status: 'loading', repo, source, error: null, ...(sameRepo ? {} : { map: null, pick: null, reach: null, open: [] }) })
  const result = await git.analyzeCodebase(repo.token, source)
  if (mine !== seq || getState().handle !== handle) return
  if (!result.ok) {
    patch({ status: 'error', error: result.error.message })
    return
  }
  const map = result.value
  const index = keepId === null ? -1 : map.nodes.findIndex((n) => n.id === keepId)
  const district = keepDistrict === null ? -1 : findDistricts(map).findIndex((d) => d.id === keepDistrict)
  const pick: MapPick | null = index >= 0 ? { kind: 'node', index } : district >= 0 ? { kind: 'district', index: district } : null
  patch({ status: 'ready', map, shown: source, error: null, pick, reach: null })
  setState({ announce: `Architecture map ready: ${map.nodes.length} parts and ${map.edges.length} connections` })
}

/** Reads the same source again, or starts over when no repository was found. */
export function retryMap(): Promise<void> {
  const { repo, source } = getState().archMap
  if (repo) return analyzeMap(repo, source || WORKTREE_HEAD)
  if (getState().pr.opened) return Promise.resolve()
  forgetRepositoryLookup()
  setState({ archMap: emptyMap() })
  return openMap()
}

/** Lets the person choose another repository folder (the main process shows the dialog; the page never sees the path). */
export async function chooseMapRepository(): Promise<void> {
  const { handle } = getState()
  if (getState().pr.opened) return
  const git = gitFor(handle)
  if (!git) return
  const picked = await git.pickRepo(handle)
  if (getState().handle !== handle || getState().pr.opened) return
  if (!picked.ok) patch({ error: picked.error.message, status: getState().archMap.map ? 'ready' : 'error' })
  else if (picked.value) await analyzeMap(picked.value, WORKTREE_HEAD)
}

export function setMapSource(source: string): void {
  const { repo } = getState().archMap
  if (repo && !getState().pr.opened) void analyzeMap(repo, source)
}

export const setLens = (lens: Lens): void => patch({ lens })
export const setTilt = (tilt: TiltName): void => patch({ tilt })
export const toggleQuality = (): void => patch({ showQuality: !getState().archMap.showQuality })
export const pickMap = (pick: MapPick | null): void => patch({ pick })
export const setMapList = (list: MapList): void => patch({ list })
export const setMapQuery = (query: string): void => patch({ query })

/** Turns the folding of parts into districts on or off; `null` goes back to deciding by how crowded the map is. */
export const setGroup = (group: boolean | null): void => patch({ group, open: [] })

/** Shows a district as its parts (`open`), or folds it back into one block. */
export function setDistrictOpen(id: string, open: boolean): void {
  const current = getState().archMap.open
  if (open === current.includes(id)) return
  patch({ open: open ? [...current, id] : current.filter((d) => d !== id) })
}

export const foldAllDistricts = (): void => patch({ open: [] })

/** Traces what a part reaches (`down`), what reaches it (`up`), or both; `null` clears the trace. */
export function setReach(node: number | null, direction: ReachDirection = 'down'): void {
  patch({ reach: node === null ? null : { node, direction } })
}
