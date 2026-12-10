// File tree for the left panel, built from the files the importer saw being read or edited.
import type { FileTouch } from './types'

export interface TreeNode {
  id: string
  name: string
  path: string
  kind: 'dir' | 'file'
  reads: number
  edits: number
  failures: number
  ext?: string
  children: TreeNode[]
}

export interface TreeRow {
  node: TreeNode
  depth: number
  expanded: boolean
}

function fresh(id: string, name: string, path: string, kind: 'dir' | 'file'): TreeNode {
  return { id, name, path, kind, reads: 0, edits: 0, failures: 0, children: [] }
}

export function buildTree(files: readonly FileTouch[]): TreeNode[] {
  const root = fresh('', '', '', 'dir')
  for (const file of files) {
    const parts = file.path.split('/').filter((p, i) => p.length > 0 || i === 0)
    let node = root
    let acc = ''
    parts.forEach((part, i) => {
      const isFile = i === parts.length - 1
      acc = i === 0 ? part : `${acc}/${part}`
      const name = part === '' ? '/' : part
      let child = node.children.find((c) => c.name === name && c.kind === (isFile ? 'file' : 'dir'))
      if (!child) {
        child = fresh(isFile ? `f:${file.path}` : `d:${acc}`, name, isFile ? file.path : acc || '/', isFile ? 'file' : 'dir')
        node.children.push(child)
      }
      child.reads += file.reads
      child.edits += file.edits
      child.failures += file.failures
      if (isFile) child.ext = file.ext
      node = child
    })
  }
  const sort = (nodes: TreeNode[]): void => {
    nodes.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'dir' ? -1 : 1))
    for (const n of nodes) sort(n.children)
  }
  sort(root.children)
  // Paths inside the project come first; home-relative, absolute and drive paths are listed after them.
  const outside = (n: TreeNode): boolean => n.name === '/' || n.name.startsWith('~') || /^[A-Za-z]:$/.test(n.name)
  const rank = (n: TreeNode): number => (outside(n) ? 1 : 0)
  return root.children.map(compact).sort((a, b) => rank(a) - rank(b))
}

const joinName = (a: string, b: string): string => (a.endsWith('/') ? a + b : `${a}/${b}`)

/** Folds chains of single-child folders into one row, e.g. `src/auth`. */
function compact(node: TreeNode): TreeNode {
  let current = node
  while (current.kind === 'dir' && current.children.length === 1 && current.children[0].kind === 'dir') {
    const only = current.children[0]
    current = { ...only, name: joinName(current.name, only.name), id: only.id }
  }
  return { ...current, children: current.children.map(compact) }
}

export function defaultExpanded(roots: readonly TreeNode[]): Set<string> {
  const out = new Set<string>()
  let budget = 80
  const visit = (nodes: readonly TreeNode[], depth: number): void => {
    for (const n of nodes) {
      if (n.kind !== 'dir' || budget <= 0) continue
      if (depth < 3 || budget > 40) {
        out.add(n.id)
        budget -= n.children.length
        visit(n.children, depth + 1)
      }
    }
  }
  visit(roots, 0)
  return out
}

export function flattenTree(roots: readonly TreeNode[], expanded: ReadonlySet<string>): TreeRow[] {
  const rows: TreeRow[] = []
  const visit = (nodes: readonly TreeNode[], depth: number): void => {
    for (const node of nodes) {
      const open = node.kind === 'dir' && expanded.has(node.id)
      rows.push({ node, depth, expanded: open })
      if (open) visit(node.children, depth + 1)
    }
  }
  visit(roots, 0)
  return rows
}
