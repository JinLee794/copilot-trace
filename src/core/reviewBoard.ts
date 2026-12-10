// Where the review board puts things. The board is a paper diorama of the compared repository: one island per area
// (a part of the architecture map when a map of the same revision exists, a folder otherwise), with the changed and
// session-touched files standing on it as cutouts. Islands of parts nobody touched are drawn as muted context.
//
// Island height is the same for every island. Nothing on the board encodes severity, risk or importance by height or
// size beyond the number of files that are shown.
import { layoutScene, sceneOptionsFor, TILTS, type Box, type Pt } from './arch/scene'
import type { CodebaseMap } from './arch/types'
import { directoryArea, type Area, type AreaFile, type AreaOf } from './review'

export const ISLAND_HEIGHT = 12
export const CARD = { w: 16, h: 22, gap: 6, inset: 10 }
const FALLBACK_DEPTH = 64
const ROW_WIDTH = 860
const ISLAND_GAP = 46
const ROW_STEP = 130
/** Every file of every area is never drawn: a board of a 2,000-file change would be noise. */
export const MAX_ISLANDS = 48
const MAX_CARDS = 16

export interface Slot {
  file: AreaFile
  /** World position of the card's front-left foot on the island's top face. */
  x: number
  z: number
}

export interface Island {
  key: string
  label: string
  /** The review area, or null for a muted context part of the map. */
  area: Area | null
  /** Index into `CodebaseMap.nodes`, or -1. */
  node: number
  x: number
  z: number
  w: number
  d: number
  slots: Slot[]
  /** Files of the area that are not drawn as cutouts. */
  more: number
}

export interface Board {
  /** `map`: placed by the architecture map's layout. `folders`: placed in reading order by first recorded touch. */
  source: 'map' | 'folders'
  islands: Island[]
  /** Island index by area key. */
  byKey: Map<string, number>
  /** Areas that were not placed because of `MAX_ISLANDS`. */
  hidden: number
  kx: number
  ky: number
  bounds: Box
}

export const areaKeyOfNode = (node: number): string => `node:${node}`

/** Groups files by the map part that owns them; files no part owns (configuration, documents) fall back to their folder. */
export function mapAreaOf(map: CodebaseMap): AreaOf {
  const byPath = new Map<string, number>()
  for (const f of map.files) if (f.node >= 0) byPath.set(f.path, f.node)
  return (path) => {
    const node = byPath.get(path)
    const n = node === undefined ? undefined : map.nodes[node]
    return n && node !== undefined ? { key: areaKeyOfNode(node), label: n.name } : directoryArea(path)
  }
}

export function project(kx: number, ky: number, x: number, y: number, z: number): Pt {
  return { x: Math.round((x + z * kx) * 10) / 10, y: Math.round(-(y + z * ky) * 10) / 10 }
}

function fillSlots(files: readonly AreaFile[], x: number, z: number, w: number, d: number): { slots: Slot[]; more: number } {
  const cols = Math.max(1, Math.floor((w - CARD.inset * 2 + CARD.gap) / (CARD.w + CARD.gap)))
  const rows = Math.max(1, Math.floor((d - CARD.inset) / 26))
  const cap = Math.min(MAX_CARDS, cols * rows)
  const slots: Slot[] = []
  const shown = files.slice(0, files.length > cap ? cap - 1 : cap)
  shown.forEach((file, i) => {
    const row = Math.floor(i / cols)
    const col = i % cols
    // Back rows first, so cards painted later stand in front.
    slots.push({ file, x: x + CARD.inset + col * (CARD.w + CARD.gap), z: z + d - CARD.inset - 6 - row * 26 })
  })
  return { slots, more: files.length - shown.length }
}

function fallbackWidth(area: Area): number {
  const cols = Math.min(8, Math.max(2, Math.ceil(Math.min(area.files.length, MAX_CARDS) / 2)))
  return Math.max(96, CARD.inset * 2 + cols * CARD.w + (cols - 1) * CARD.gap)
}

/** Lays areas out in rows, back to front, in the order given (the review orders them by first recorded touch). */
function rowLayout(areas: readonly Area[], startZ: number, startX: number): Array<{ area: Area; x: number; z: number; w: number; d: number }> {
  const out: Array<{ area: Area; x: number; z: number; w: number; d: number }> = []
  let x = startX
  let z = startZ
  for (const area of areas) {
    const w = fallbackWidth(area)
    if (x > startX && x + w > startX + ROW_WIDTH) {
      x = startX
      z -= ROW_STEP
    }
    out.push({ area, x, z, w, d: FALLBACK_DEPTH })
    x += w + ISLAND_GAP
  }
  return out
}

function boundsOf(islands: readonly Island[], kx: number, ky: number): Box {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const i of islands) {
    for (const [x, y, z] of [
      [i.x, 0, i.z],
      [i.x + i.w, 0, i.z],
      [i.x, ISLAND_HEIGHT + CARD.h + 18, i.z + i.d],
      [i.x + i.w, ISLAND_HEIGHT + CARD.h + 18, i.z + i.d]
    ] as const) {
      const p = project(kx, ky, x, y, z)
      minX = Math.min(minX, p.x)
      maxX = Math.max(maxX, p.x)
      minY = Math.min(minY, p.y)
      maxY = Math.max(maxY, p.y + 28)
    }
  }
  if (!Number.isFinite(minX)) return { x: 0, y: 0, w: 400, h: 240 }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY }
}

/**
 * Places the review's areas. With a map, parts keep the positions the Architecture tab gives them (so both views look
 * like the same place) and areas that are not parts (folders, files outside the repository) stand in a row in front.
 */
export function layoutBoard(areas: readonly Area[], map: CodebaseMap | null): Board {
  const { kx, ky } = TILTS.oblique
  const placed = areas.slice(0, MAX_ISLANDS)
  const hidden = areas.length - placed.length
  const islands: Island[] = []
  const add = (area: Area | null, key: string, label: string, node: number, x: number, z: number, w: number, d: number): void => {
    const { slots, more } = area ? fillSlots(area.files, x, z, w, d) : { slots: [], more: 0 }
    islands.push({ key, label, area, node, x, z, w, d, slots, more })
  }

  if (map) {
    const scene = layoutScene(map, sceneOptionsFor('overview', 'oblique', true))
    const byKey = new Map(placed.map((a) => [a.key, a]))
    const loose: Area[] = []
    for (const a of placed) {
      const node = a.key.startsWith('node:') ? Number(a.key.slice(5)) : -1
      if (node < 0 || (scene.blockOfNode[node] ?? -1) < 0) loose.push(a)
    }
    let minZ = Infinity
    let minX = Infinity
    for (const bi of scene.order) {
      const b = scene.blocks[bi]
      const key = areaKeyOfNode(b.node)
      const area = byKey.get(key) ?? null
      add(area, key, map.nodes[b.node]?.name ?? '', b.node, b.x, b.z, b.w, b.d)
      minZ = Math.min(minZ, b.z)
      minX = Math.min(minX, b.x)
    }
    if (!Number.isFinite(minZ)) minZ = 0
    if (!Number.isFinite(minX)) minX = 0
    for (const r of rowLayout(loose, minZ - ROW_STEP - 36, minX)) add(r.area, r.area.key, r.area.label, -1, r.x, r.z, r.w, r.d)
    return finish('map', islands, hidden, kx, ky)
  }

  for (const r of rowLayout(placed, 0, 0)) add(r.area, r.area.key, r.area.label, -1, r.x, r.z, r.w, r.d)
  return finish('folders', islands, hidden, kx, ky)
}

function finish(source: Board['source'], islands: Island[], hidden: number, kx: number, ky: number): Board {
  // Paint far to near, then left to right, like the map.
  islands.sort((a, b) => b.z - a.z || a.x - b.x)
  const byKey = new Map<string, number>()
  islands.forEach((i, n) => byKey.set(i.key, n))
  return { source, islands, byKey, hidden, kx, ky, bounds: boundsOf(islands, kx, ky) }
}

/** Centre of an island's top face, in screen space. */
export function islandTop(board: Board, island: Island, lift = 0): Pt {
  return project(board.kx, board.ky, island.x + island.w / 2, ISLAND_HEIGHT + lift, island.z + island.d / 2)
}

/**
 * The areas a chapter's beats visit, in recorded order, with repeats in a row collapsed. Drawn as a path over the
 * islands; it shows order, not cause, and a long chapter is capped rather than drawn as spaghetti.
 */
export function chapterRoute(beatAreas: ReadonlyArray<readonly string[]>, limit = 24): string[] {
  const out: string[] = []
  for (const areas of beatAreas) {
    for (const key of areas) {
      if (out[out.length - 1] === key) continue
      out.push(key)
      if (out.length >= limit) return out
    }
  }
  return out
}
