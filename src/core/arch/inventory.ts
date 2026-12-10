// What the repository is made of: language per file, which paths are never worth reading, and what role a file plays.
// Pure string work so it runs in the main process, a worker and the renderer.
import { basename, extname, toPosix } from '../paths'
import type { FileRole } from './types'

export interface LangInfo {
  label: string
  /** Imports between files are analyzed for this language. */
  imports: boolean
  /** Counts as program code (as opposed to markup, data, prose). */
  code: boolean
}

export const LANGS: Record<string, LangInfo> = {
  ts: { label: 'TypeScript', imports: true, code: true },
  js: { label: 'JavaScript', imports: true, code: true },
  vue: { label: 'Vue', imports: true, code: true },
  svelte: { label: 'Svelte', imports: true, code: true },
  py: { label: 'Python', imports: true, code: true },
  go: { label: 'Go', imports: true, code: true },
  cs: { label: 'C#', imports: true, code: true },
  java: { label: 'Java', imports: true, code: true },
  kt: { label: 'Kotlin', imports: true, code: true },
  rs: { label: 'Rust', imports: true, code: true },
  rb: { label: 'Ruby', imports: true, code: true },
  php: { label: 'PHP', imports: true, code: true },
  c: { label: 'C', imports: true, code: true },
  cpp: { label: 'C++', imports: true, code: true },
  swift: { label: 'Swift', imports: false, code: true },
  scala: { label: 'Scala', imports: false, code: true },
  dart: { label: 'Dart', imports: false, code: true },
  ex: { label: 'Elixir', imports: false, code: true },
  lua: { label: 'Lua', imports: false, code: true },
  r: { label: 'R', imports: false, code: true },
  sh: { label: 'Shell', imports: false, code: true },
  ps1: { label: 'PowerShell', imports: false, code: true },
  sql: { label: 'SQL', imports: false, code: true },
  html: { label: 'HTML', imports: false, code: false },
  css: { label: 'CSS', imports: false, code: false },
  proto: { label: 'Protobuf', imports: false, code: false },
  graphql: { label: 'GraphQL', imports: false, code: false },
  json: { label: 'JSON', imports: false, code: false },
  yaml: { label: 'YAML', imports: false, code: false },
  toml: { label: 'TOML', imports: false, code: false },
  xml: { label: 'XML', imports: false, code: false },
  tf: { label: 'Terraform', imports: false, code: false },
  bicep: { label: 'Bicep', imports: false, code: false },
  docker: { label: 'Dockerfile', imports: false, code: false },
  md: { label: 'Markdown', imports: false, code: false },
  other: { label: 'Other', imports: false, code: false }
}

const BY_EXT: Record<string, string> = {
  ts: 'ts', tsx: 'ts', mts: 'ts', cts: 'ts',
  js: 'js', jsx: 'js', mjs: 'js', cjs: 'js',
  vue: 'vue', svelte: 'svelte', astro: 'js',
  py: 'py', pyi: 'py',
  go: 'go', cs: 'cs', java: 'java', kt: 'kt', kts: 'kt', rs: 'rs', rb: 'rb', php: 'php',
  c: 'c', h: 'c', cc: 'cpp', cpp: 'cpp', cxx: 'cpp', hpp: 'cpp', hh: 'cpp', hxx: 'cpp',
  swift: 'swift', scala: 'scala', dart: 'dart', ex: 'ex', exs: 'ex', lua: 'lua', r: 'r',
  sh: 'sh', bash: 'sh', zsh: 'sh', ps1: 'ps1', psm1: 'ps1',
  sql: 'sql', html: 'html', htm: 'html', css: 'css', scss: 'css', sass: 'css', less: 'css',
  proto: 'proto', graphql: 'graphql', gql: 'graphql',
  json: 'json', jsonc: 'json', yml: 'yaml', yaml: 'yaml', toml: 'toml', xml: 'xml', csproj: 'xml', fsproj: 'xml', props: 'xml', targets: 'xml',
  tf: 'tf', tfvars: 'tf', bicep: 'bicep',
  md: 'md', mdx: 'md', rst: 'md', adoc: 'md', txt: 'md'
}

/** Language id of a path (a key of LANGS). Dockerfiles are recognised by name. */
export function langOf(path: string): string {
  const name = basename(path).toLowerCase()
  if (name === 'dockerfile' || name.startsWith('dockerfile.') || name.endsWith('.dockerfile')) return 'docker'
  if (name === 'makefile' || name === 'justfile') return 'sh'
  return BY_EXT[extname(path)] ?? 'other'
}

const IGNORED_DIRS = new Set([
  'node_modules', '.git', 'dist', 'out', 'build', 'coverage', '.next', '.nuxt', '.svelte-kit', '.turbo', '.cache', '.parcel-cache',
  '.venv', 'venv', 'env', '__pycache__', '.mypy_cache', '.pytest_cache', '.tox', '.gradle', 'target', 'obj', 'vendor', 'third_party',
  'bower_components', 'pods', '.idea', '.vscode', '.vs', '.terraform', '.serverless', '.angular', '.expo', '.dart_tool', 'site-packages'
])

const GENERATED = /(?:\.min\.(?:js|css)|\.map|\.lock|\.snap|\.pb\.go|_pb2(?:_grpc)?\.pyi?|\.g\.cs|\.designer\.cs|\.generated\.[a-z]+|-lock\.json|\.lockb)$/i
const LOCK_NAMES = new Set(['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb', 'poetry.lock', 'cargo.lock', 'gemfile.lock', 'composer.lock', 'go.sum', 'packages.lock.json'])

/** Paths that are build output, dependencies, caches or generated: listed, counted, never read. */
export function isIgnoredPath(path: string): boolean {
  const p = toPosix(path)
  const parts = p.split('/')
  for (let i = 0; i < parts.length - 1; i++) {
    if (IGNORED_DIRS.has(parts[i].toLowerCase())) return true
    // .NET build output: bin/Debug/<framework>/... and bin/Release/<framework>/...
    if (parts[i].toLowerCase() === 'bin' && /^(?:debug|release)$/i.test(parts[i + 1] ?? '')) return true
  }
  const name = parts[parts.length - 1]
  return GENERATED.test(name) || LOCK_NAMES.has(name.toLowerCase())
}

const TEST_DIRS = new Set(['test', 'tests', '__tests__', 'spec', 'specs', 'e2e', '__mocks__', 'testing', 'cypress', 'playwright', 'fixtures', '__fixtures__', 'testdata'])
const TEST_NAME = /(?:\.(?:test|spec|tests|e2e)\.[a-z]+$|^test_[^/]*\.py$|_test\.(?:py|go|rs)$|(?:Tests?|Spec)\.(?:cs|java|kt|php|rb|swift)$|^conftest\.py$)/

export function isTestPath(path: string): boolean {
  const parts = toPosix(path).split('/')
  const name = parts[parts.length - 1]
  if (TEST_NAME.test(name)) return true
  for (let i = 0; i < parts.length - 1; i++) {
    if (TEST_DIRS.has(parts[i].toLowerCase())) return true
  }
  return false
}

const INFRA_NAME = /^(?:docker-compose[^/]*\.ya?ml|compose(?:\.[a-z0-9-]+)?\.ya?ml|dockerfile(?:\.[^/]*)?|[^/]*\.dockerfile|[^/]*\.tf|[^/]*\.bicep|azure-pipelines[^/]*\.ya?ml|\.gitlab-ci\.ya?ml|procfile|vercel\.json|netlify\.toml|fly\.toml|render\.yaml|wrangler\.toml|serverless\.ya?ml|azure\.yaml|app\.yaml|host\.json|chart\.yaml)$/i

export function isInfraPath(path: string): boolean {
  const p = toPosix(path)
  if (/^\.github\/workflows\/[^/]+\.ya?ml$/i.test(p) || /^\.circleci\/config\.ya?ml$/i.test(p)) return true
  return INFRA_NAME.test(basename(p))
}

/** Tool configuration written in code (`vite.config.ts`, `.eslintrc.js`): it configures the build, it is not part of what is built. */
const CONFIG_CODE = /(?:\.(?:config|setup|conf)\.[cm]?[jt]sx?$|^\.[^/]*$|^(?:gulpfile|gruntfile)\.)/i

/** What a file is for. Source files become components; the other roles feed other parts of the map. */
export function fileRole(path: string, lang: string): FileRole {
  if (isInfraPath(path)) return 'infra'
  if (isTestPath(path)) return LANGS[lang]?.code ? 'test' : 'config'
  const info = LANGS[lang] ?? LANGS.other
  if (lang === 'md') return 'doc'
  if (info.code && CONFIG_CODE.test(basename(path))) return 'config'
  if (info.code) return 'source'
  if (lang === 'html' || lang === 'css' || lang === 'graphql' || lang === 'proto' || lang === 'sql') return 'source'
  return 'config'
}

/** Non-blank lines. Comments count: the number is a size, not a measure of logic. */
export function countLoc(text: string): number {
  let n = 0
  let blank = true
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c === 10) {
      if (!blank) n++
      blank = true
    } else if (c !== 32 && c !== 9 && c !== 13) blank = false
  }
  return blank ? n : n + 1
}

/** Offsets at which each line starts, for turning a match index into a line number without splitting the text. */
export function lineStarts(text: string): number[] {
  const starts = [0]
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1)
  return starts
}

/** 1-based line containing `offset`, given the result of `lineStarts`. */
export function lineAt(starts: readonly number[], offset: number): number {
  let lo = 0
  let hi = starts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (starts[mid] <= offset) lo = mid
    else hi = mid - 1
  }
  return lo + 1
}
