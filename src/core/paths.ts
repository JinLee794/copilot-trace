// Path helpers that work on strings only, so they run in the main process, workers and the renderer.

const HOME_POSIX = /(?:\/Users|\/home)\/[^/\s"'\\:;,)]+/g
const HOME_WINDOWS = /[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"':;,)]+/g

/** Replaces user home directories with `~` without needing to know the user name. */
export function redactHome(input: string): string {
  return input.replace(HOME_WINDOWS, '~').replace(HOME_POSIX, '~')
}

export function toPosix(p: string): string {
  return p.replace(/\\/g, '/')
}

export function basename(p: string): string {
  const s = toPosix(p).replace(/\/+$/, '')
  const i = s.lastIndexOf('/')
  return i === -1 ? s : s.slice(i + 1)
}

export function dirname(p: string): string {
  const s = toPosix(p)
  const i = s.lastIndexOf('/')
  return i <= 0 ? (i === 0 ? '/' : '.') : s.slice(0, i)
}

/** Lower-case extension without the dot. Dotfiles such as `.gitignore` have no extension. */
export function extname(p: string): string {
  const b = basename(p)
  const i = b.lastIndexOf('.')
  if (i <= 0 || i === b.length - 1) return ''
  const ext = b.slice(i + 1).toLowerCase()
  return /^[a-z0-9_+-]{1,10}$/.test(ext) ? ext : ''
}

const NAMED_FILES: Record<string, string> = {
  dockerfile: 'docker',
  makefile: 'make',
  license: 'txt',
  readme: 'md',
  '.gitignore': 'git',
  '.env': 'env'
}

/** Short badge label for a file card. */
export function extLabel(path: string): string {
  const ext = extname(path)
  if (ext) return ext
  const named = NAMED_FILES[basename(path).toLowerCase()]
  return named ?? 'file'
}

/**
 * Express `p` relative to `cwd` when it lies inside it, otherwise return it with the home directory
 * redacted. Windows drive letters compare case-insensitively.
 */
export function displayPath(p: string, cwd?: string): string {
  const posix = toPosix(p.trim())
  if (cwd) {
    const root = toPosix(cwd).replace(/\/+$/, '')
    const windows = /^[A-Za-z]:/.test(root)
    const a = windows ? posix.toLowerCase() : posix
    const b = windows ? root.toLowerCase() : root
    if (a === b) return '.'
    if (a.startsWith(b + '/')) return posix.slice(root.length + 1)
  }
  return redactHome(posix)
}

export function isAbsoluteLike(p: string): boolean {
  return p.startsWith('/') || p.startsWith('~') || /^[A-Za-z]:[\\/]/.test(p)
}

/** Two display paths refer to the same file when one is a path-boundary suffix of the other. */
export function pathsMatchBySuffix(a: string, b: string): boolean {
  const x = toPosix(a)
  const y = toPosix(b)
  if (x === y) return true
  const [long, short] = x.length >= y.length ? [x, y] : [y, x]
  return short.length > 0 && long.endsWith('/' + short)
}
