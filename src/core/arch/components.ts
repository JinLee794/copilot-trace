// Groups source files into components: the boxes of the map. A component is a directory (or a package) that is big
// enough to matter. Big directories are split by their children, small neighbours are folded together, and the total is
// capped so the picture stays readable. The grouping follows the folder layout the authors chose; it does not claim
// that a folder is an architectural unit, only that it is the most honest unit available without running anything.
import { LIMITS } from './types'

export interface GroupInput {
  /** Repository-relative path. */
  path: string
  loc: number
}

export interface Group {
  /** Unique within the result: the directory, plus `#files` when the group is only the files directly in it. */
  key: string
  dir: string
  name: string
  /** Indices into the input array. */
  files: number[]
  loc: number
  /** True when the group holds only the files directly inside `dir` while child directories became their own groups. */
  rootOnly: boolean
  /** Directory of the package (manifest) that owns the group. */
  pkg: string
}

export interface GroupOptions {
  repoName: string
  /** Directories that hold a package manifest (`''` is the repository root). */
  packageDirs: readonly string[]
  /** Package name by directory, when the manifest names one. */
  packageNames: ReadonlyMap<string, string>
  maxComponents?: number
}

interface Dir {
  path: string
  files: number[]
  children: Map<string, Dir>
  loc: number
}

/** Folders that only organise: they never name a component by themselves. */
const GENERIC = new Set(['src', 'source', 'sources', 'packages', 'apps', 'projects', 'modules', 'internal'])

const segmentsOf = (dir: string): string[] => (dir === '' ? [] : dir.split('/'))

/** Below this many components the picture is not crowded, so small folders keep their own block. */
const CROWDED = 12

function newDir(path: string): Dir {
  return { path, files: [], children: new Map(), loc: 0 }
}

function insert(root: Dir, relSegments: readonly string[], index: number, loc: number): void {
  let dir = root
  dir.loc += loc
  for (const segment of relSegments) {
    let next = dir.children.get(segment)
    if (!next) {
      next = newDir(dir.path === '' ? segment : `${dir.path}/${segment}`)
      dir.children.set(segment, next)
    }
    dir = next
    dir.loc += loc
  }
  dir.files.push(index)
}

function allFiles(dir: Dir, out: number[] = []): number[] {
  for (const index of dir.files) out.push(index)
  for (const child of dir.children.values()) allFiles(child, out)
  return out
}

/** The folders of `dir` below its package that carry a name: organising folders such as `src` are left out. */
function meaningful(dir: string, pkg: string): string[] {
  const rel = pkg === '' ? dir : dir.slice(pkg.length + 1)
  return segmentsOf(rel).filter((s) => !GENERIC.has(s.toLowerCase()))
}

/** How many meaningful folders deep a directory is: `src/renderer` is depth 1, `src/renderer/src/scene` is depth 2. */
const depthOf = (dir: string, pkg: string): number => meaningful(dir, pkg).length

function commonPrefix(a: string, b: string): string {
  const x = segmentsOf(a)
  const y = segmentsOf(b)
  const out: string[] = []
  for (let i = 0; i < Math.min(x.length, y.length) && x[i] === y[i]; i++) out.push(x[i])
  return out.join('/')
}

function prefixLength(a: string, b: string): number {
  return segmentsOf(commonPrefix(a, b)).length
}

function pickPackage(path: string, dirs: readonly string[]): string {
  let best = ''
  for (const dir of dirs) {
    if (dir.length > best.length && path.startsWith(dir + '/')) best = dir
  }
  return best
}

function nameFor(dir: string, pkg: string, options: GroupOptions): string {
  const own = meaningful(dir, pkg)
  const pkgLabel = (options.packageNames.get(pkg) ?? segmentsOf(pkg).pop() ?? '').replace(/^@[^/]+\//, '')
  if (own.length === 0) return pkg === '' ? (options.packageNames.get('') ?? options.repoName) : pkgLabel
  // In a monorepo the package gives the context a bare `routes` lacks.
  return pkg === '' ? own.slice(-2).join('/') : `${pkgLabel}/${own.slice(-2).join('/')}`
}

export function groupFiles(files: readonly GroupInput[], options: GroupOptions): Group[] {
  if (files.length === 0) return []
  const cap = options.maxComponents ?? LIMITS.maxComponents
  const total = files.reduce((sum, f) => sum + f.loc, 0)
  const splitAbove = Math.max(1200, total * 0.16)
  const tiny = Math.max(40, total * 0.012)

  const byPackage = new Map<string, number[]>()
  files.forEach((file, i) => {
    const pkg = pickPackage(file.path, options.packageDirs)
    const list = byPackage.get(pkg)
    if (list) list.push(i)
    else byPackage.set(pkg, [i])
  })

  const groups: Group[] = []
  const make = (dir: string, pkg: string, members: number[], rootOnly: boolean): void => {
    if (members.length === 0) return
    groups.push({ key: rootOnly ? `${dir}#files` : dir, dir, name: '', files: members, loc: members.reduce((s, i) => s + files[i].loc, 0), rootOnly, pkg })
  }

  // The folders at the top that only organise (the repository or package root, `src`) always open up into their
  // children, however small the repository is; deeper down, a folder splits only when it is big. The files that sit
  // loose in a folder that was split form one group named for the nearest folder that carries a name, so `src/app`
  // and `src/app/src` share one group instead of two near-empty ones.
  const loose = new Map<string, { pkg: string; files: number[] }>()
  const anchorOf = (path: string, pkg: string): string => {
    let p = path
    while (p !== pkg && GENERIC.has((segmentsOf(p).pop() ?? '').toLowerCase())) p = p.slice(0, Math.max(0, p.lastIndexOf('/')))
    return p
  }
  const decide = (dir: Dir, pkg: string, top: boolean): void => {
    const organizing = top && dir.children.size > 0 && (dir.path === pkg || GENERIC.has((segmentsOf(dir.path).pop() ?? '').toLowerCase()) || (dir.files.length === 0 && dir.children.size === 1))
    if (!organizing && (dir.loc <= splitAbove || dir.children.size === 0)) {
      make(dir.path, pkg, allFiles(dir), false)
      return
    }
    for (const child of [...dir.children.values()].sort((a, b) => a.path.localeCompare(b.path))) decide(child, pkg, organizing)
    const anchor = anchorOf(dir.path, pkg)
    const slot = loose.get(anchor)
    if (slot) slot.files.push(...dir.files)
    else loose.set(anchor, { pkg, files: [...dir.files] })
  }

  for (const [pkg, members] of byPackage) {
    const root = newDir(pkg)
    const base = pkg === '' ? 0 : segmentsOf(pkg).length
    for (const i of members) {
      const parts = files[i].path.split('/')
      insert(root, parts.slice(base, parts.length - 1), i, files[i].loc)
    }
    decide(root, pkg, true)
  }
  for (const [dir, slot] of loose) make(dir, slot.pkg, slot.files, true)

  const mergeInto = (small: Group): void => {
    const others = groups.filter((g) => g !== small)
    if (others.length === 0) return
    // Prefer a neighbour in the same package, then the one sharing the longest path, then the biggest.
    others.sort((a, b) => {
      const samePkg = Number(b.pkg === small.pkg) - Number(a.pkg === small.pkg)
      if (samePkg !== 0) return samePkg
      const near = prefixLength(b.dir, small.dir) - prefixLength(a.dir, small.dir)
      return near !== 0 ? near : b.loc - a.loc
    })
    const target = others[0]
    target.files.push(...small.files)
    target.loc += small.loc
    target.dir = commonPrefix(target.dir, small.dir)
    target.rootOnly = false
    target.key = target.dir
    groups.splice(groups.indexOf(small), 1)
  }

  // Tiny folders deep in the tree are noise once the picture is crowded; a top-level folder is intentional however
  // small it is, and so are the loose files at the top of a package.
  for (;;) {
    if (groups.length <= CROWDED) break
    const small = groups.filter((g) => g.loc < tiny && depthOf(g.dir, g.pkg) >= 2).sort((a, b) => a.loc - b.loc)[0]
    if (!small) break
    mergeInto(small)
  }
  while (groups.length > cap) {
    mergeInto([...groups].sort((a, b) => a.loc - b.loc)[0])
  }

  const seen = new Map<string, number>()
  for (const group of groups) {
    group.name = nameFor(group.dir, group.pkg, options)
    const count = (seen.get(group.name) ?? 0) + 1
    seen.set(group.name, count)
  }
  // Two groups with one name get their directory to tell them apart.
  for (const group of groups) {
    if ((seen.get(group.name) ?? 0) > 1) group.name = group.dir === '' ? `${group.name} (root)` : group.rootOnly ? `${group.dir} (files)` : group.dir
  }
  // Keys must stay unique after merges.
  const keys = new Set<string>()
  for (const group of groups) {
    let key = group.key
    for (let n = 2; keys.has(key); n++) key = `${group.key}~${n}`
    keys.add(key)
    group.key = key
  }
  return groups.sort((a, b) => a.dir.localeCompare(b.dir) || Number(a.rootOnly) - Number(b.rootOnly))
}
