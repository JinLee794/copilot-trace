// Entry points that are code rather than infrastructure: where a process, page or command starts. Evidence comes from
// package.json (main, bin, scripts), bundler configs (build inputs), HTML script tags, and per-language conventions
// (Python __main__, Go `func main`, C# Program.cs, Spring applications, Rust bins, ...). Dockerfile, compose and workflow
// entries are produced elsewhere. Every entry points at a file that exists in the input; line numbers are 1-based.
import type { EntryKind, InputFile, Provenance } from './types'
import { isIgnoredPath, isTestPath, langOf, lineAt, lineStarts } from './inventory'
import { maskTemplates } from './signals'
import { insideQuotes } from './strings'
import { basename, dirname, extname, toPosix } from '../paths'

export interface EntryDraft {
  kind: EntryKind
  label: string
  path: string
  line: number
  why: string
  provenance: Provenance
}

const MAX_ENTRIES = 200
const MAX_TEXT = 600_000
const MAX_SCRIPTS = 12

const clip = (s: string, n: number): string => (s.length > n ? s.slice(0, n - 1) + '…' : s)

// --- repository view -------------------------------------------------------------------------------------------------

class Repo {
  readonly byPath = new Map<string, InputFile>()
  readonly entries: EntryDraft[] = []
  private readonly keys = new Map<string, EntryDraft>()

  constructor(files: readonly InputFile[]) {
    for (const f of files) {
      const p = toPosix(f.path)
      if (!isIgnoredPath(p) && !isTestPath(p)) this.byPath.set(p, f)
    }
  }

  text(path: string): string {
    const t = this.byPath.get(path)?.text
    return t ? (t.length > MAX_TEXT ? t.slice(0, MAX_TEXT) : t) : ''
  }

  add(e: EntryDraft): boolean {
    if (this.entries.length >= MAX_ENTRIES || !this.byPath.has(e.path)) return false
    // A file is one entry unless it legitimately hosts several (scripts, functions, Procfile processes).
    const perLabel = e.kind === 'script' || e.kind === 'function' || e.kind === 'worker' || basename(e.path) === 'Procfile'
    const key = perLabel ? `${e.path}|${e.kind}|${e.label}` : e.path
    const prior = this.keys.get(key)
    if (prior) {
      // the package main file reads as a plain app until a script shows it is a server or a CLI
      if (!perLabel && prior.label === 'main' && prior.kind === 'app' && (e.kind === 'server' || e.kind === 'cli')) {
        prior.kind = e.kind
        prior.why = e.why
      }
      return false
    }
    this.keys.set(key, e)
    this.entries.push(e)
    return true
  }

  /** `dir` + `rel` as a repo path ('..' resolved, a leading '/' meaning the dir itself); null when it leaves the repo. */
  join(dir: string, rel: string): string | null {
    const parts: string[] = []
    for (const seg of (dir === '.' ? '' : dir).split('/')) if (seg) parts.push(seg)
    for (const seg of rel.replace(/^\/+/, '').split('/')) {
      if (!seg || seg === '.') continue
      if (seg === '..') {
        if (parts.length === 0) return null
        parts.pop()
      } else parts.push(seg)
    }
    return parts.join('/')
  }

  /** The file `p` names: exact, with a source extension, `.js` written for `.ts`, or a directory index. */
  probe(p: string): string | null {
    if (!p) return null
    if (this.byPath.has(p)) return p
    const swapped = p.replace(/\.(m|c)?js$/, '.$1ts').replace(/\.jsx$/, '.tsx')
    if (swapped !== p && this.byPath.has(swapped)) return swapped
    if (p.endsWith('.js') && this.byPath.has(p.slice(0, -3) + '.tsx')) return p.slice(0, -3) + '.tsx'
    for (const ext of PROBE_EXTS) {
      if (this.byPath.has(p + ext)) return p + ext
    }
    for (const ext of PROBE_EXTS) {
      if (this.byPath.has(`${p}/index${ext}`)) return `${p}/index${ext}`
    }
    return null
  }

  resolve(dir: string, rel: string): string | null {
    const joined = this.join(dir, rel)
    return joined === null ? null : this.probe(joined)
  }

  /** Like `resolve`, but also tries each parent directory (a build root is usually above the config file). */
  resolveUp(dir: string, rel: string): string | null {
    for (const base of ancestors(dir)) {
      const hit = this.resolve(base, rel)
      if (hit) return hit
    }
    return null
  }
}

const PROBE_EXTS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.py', '.html']

function ancestors(dir: string): string[] {
  const list: string[] = []
  let d = dir
  for (let i = 0; i < 20; i++) {
    list.push(d)
    if (d === '.' || d === '' || d === '/') break
    d = dirname(d)
  }
  if (list[list.length - 1] !== '.') list.push('.')
  return list
}

function lineNo(text: string, index: number): number {
  let line = 1
  for (let i = text.indexOf('\n'); i !== -1 && i < index; i = text.indexOf('\n', i + 1)) line++
  return line
}

// --- package.json ----------------------------------------------------------------------------------------------------

const SCRIPT_NAME = /^(?:start|dev|serve|build|test|lint)(?::[\w:-]+)?$/
const VALUE_FLAGS = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '--env-file', '--conditions', '-C', '--tsconfig', '-p'])
const STOP_FLAGS = new Set(['-e', '--eval', '-c', '--print'])
const WRAPPERS = new Set(['cross-env', 'npx', 'pnpx', 'bunx', 'env', 'time', 'exec', 'sudo', 'nice', 'dotenvx', 'run-s', 'run-p'])
const NODE_RUNNERS = new Set(['node', 'nodemon', 'tsx', 'ts-node', 'ts-node-dev', 'bun', 'deno', 'babel-node', 'esno', 'vite-node', 'node-dev'])
const PY_RUNNERS = new Set(['python', 'python3', 'py', 'streamlit'])
const PY_SERVERS = new Set(['uvicorn', 'gunicorn', 'hypercorn', 'daphne'])
const SUBCOMMANDS = new Set(['watch', 'run', 'start', 'dev', 'serve'])
const SERVER_MARKERS = /\.listen\s*\(|createServer\s*\(|\bserve\s*\(|\buvicorn\b|\bexpress\s*\(|\bnew\s+Fastify|\bfastify\s*\(|\bHono\s*\(|\bapp\.run\s*\(/

const BUNDLER_CONFIG: Record<string, RegExp> = {
  'electron-vite': /^electron\.vite\.config\.[cm]?[jt]s$/,
  vite: /^vite\.config\.[cm]?[jt]s$/,
  webpack: /^webpack\.config\.[cm]?[jt]s$/,
  'webpack-dev-server': /^webpack\.config\.[cm]?[jt]s$/,
  rollup: /^rollup\.config\.[cm]?[jt]s$/,
  tsup: /^tsup\.config\.[cm]?[jt]s$/,
  esbuild: /^esbuild\.config\.[cm]?[jt]s$/,
  next: /^next\.config\.[cm]?[jt]s$/,
  nuxt: /^nuxt\.config\.[cm]?[jt]s$/,
  nuxi: /^nuxt\.config\.[cm]?[jt]s$/,
  astro: /^astro\.config\.[cm]?[jt]s$/
}

interface Launch {
  tool: string
  args: string[]
}

/** Commands a script runs, with wrappers (`cross-env`, `npx`, env assignments) peeled off. `npm run x` references are dropped. */
function parseLaunches(cmd: string, depth = 0): Launch[] {
  const launches: Launch[] = []
  for (const part of cmd.slice(0, 600).split(/&&|\|\||;|\|/).slice(0, 8)) {
    const raw = part.match(/"[^"]*"|'[^']*'|\S+/g) ?? []
    const tokens = raw.map((t) => t.replace(/^["']|["']$/g, ''))
    let i = 0
    while (i < tokens.length) {
      const t = tokens[i]
      if (/^[A-Za-z_]\w*=/.test(t)) i++
      else if (t === 'dotenv') {
        const dd = tokens.indexOf('--', i)
        i = dd < 0 ? tokens.length : dd + 1
      } else if (WRAPPERS.has(t) || ((t === 'pnpm' || t === 'yarn') && tokens[i + 1] === 'exec')) {
        i += WRAPPERS.has(t) ? 1 : 2
        while (i < tokens.length && tokens[i].startsWith('-')) i++
      } else break
    }
    if (i >= tokens.length) continue
    const tool = basename(tokens[i]).replace(/\.(?:cmd|exe)$/, '')
    if (tool === 'concurrently' || tool === 'npm-run-all') {
      if (depth < 2) {
        raw.slice(i + 1).forEach((r, k) => {
          if (/^["']/.test(r) && /\s/.test(tokens[i + 1 + k])) launches.push(...parseLaunches(tokens[i + 1 + k], depth + 1))
        })
      }
      continue
    }
    launches.push({ tool, args: tokens.slice(i + 1) })
  }
  return launches
}

/** First file-like argument of a runner command, skipping flags (and the values of flags that take one). */
function runnerTarget(args: string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (STOP_FLAGS.has(a)) return null
    if (a.startsWith('-')) {
      if (VALUE_FLAGS.has(a)) i++
      continue
    }
    if (SUBCOMMANDS.has(a) && i === 0) continue
    return /^[\w@./~-]{1,200}\.(?:[cm]?[jt]sx?|py)$/.test(a) ? a : null
  }
  return null
}

function jsonKeyLine(text: string, starts: number[], key: string, from: number): number {
  const needle = `"${key}"`
  let at = text.indexOf(needle, Math.max(0, from))
  for (let tries = 0; at >= 0 && tries < 5; tries++) {
    if (/^\s{0,5}:/.test(text.slice(at + needle.length, at + needle.length + 6))) return lineAt(starts, at)
    at = text.indexOf(needle, at + needle.length)
  }
  return 1
}

function kindForTarget(repo: Repo, path: string, script: string): EntryKind {
  const text = repo.text(path)
  const lang = langOf(path)
  if (lang === 'py') return /\buvicorn\.run\s*\(|\bapp\.run\s*\(|\bserve\s*\(|\brun_app\s*\(/.test(text) ? 'server' : 'cli'
  if (SERVER_MARKERS.test(text)) return 'server'
  if (/^(?:build|test|lint)\b/.test(script) || /(?:^|\/)(?:scripts|bin|tools|cli)(?:\/|\.|$)/.test(path)) return 'cli'
  return 'app'
}

function packageJson(repo: Repo, file: string): void {
  const text = repo.text(file)
  if (!text) return
  let pkg: unknown
  try {
    pkg = JSON.parse(text)
  } catch {
    return
  }
  if (!pkg || typeof pkg !== 'object') return
  const obj = pkg as Record<string, unknown>
  const dir = dirname(file)
  const starts = lineStarts(text)

  if (typeof obj.main === 'string') {
    const hit = repo.resolve(dir, obj.main)
    if (hit) {
      repo.add({
        kind: 'app',
        label: 'main',
        path: hit,
        line: 1,
        why: `${basename(file)} names it as the package main file.`,
        provenance: 'derived'
      })
    }
  }

  const bin = obj.bin
  const bins: Array<[string, string]> = []
  if (typeof bin === 'string') bins.push([typeof obj.name === 'string' ? obj.name : basename(dir), bin])
  else if (bin && typeof bin === 'object') {
    for (const [name, target] of Object.entries(bin as Record<string, unknown>).slice(0, 20)) if (typeof target === 'string') bins.push([name, target])
  }
  for (const [name, target] of bins) {
    const hit = repo.resolve(dir, target)
    if (hit) {
      repo.add({ kind: 'cli', label: clip(name, 60), path: hit, line: 1, why: `${basename(file)} exposes it as the \`${clip(name, 40)}\` command.`, provenance: 'derived' })
    }
  }

  const scripts = obj.scripts
  if (!scripts || typeof scripts !== 'object') return
  const scriptsAt = text.indexOf('"scripts"')
  let count = 0
  let seen = 0
  for (const [name, command] of Object.entries(scripts as Record<string, unknown>)) {
    if (typeof command !== 'string' || name.length > 60) continue
    if (++seen > 60) break
    // Well-known scripts are listed as entries of their own; any script still contributes the repository file it starts.
    if (SCRIPT_NAME.test(name) && ++count <= MAX_SCRIPTS) {
      repo.add({
        kind: 'script',
        label: `npm run ${name}`,
        path: file,
        line: jsonKeyLine(text, starts, name, scriptsAt),
        why: `package.json script "${name}" runs \`${clip(command.replace(/\s+/g, ' '), 90)}\`.`,
        provenance: 'derived'
      })
    }
    scriptTargets(repo, file, dir, name, command)
  }
}

/** Entries for the repo files a script's command starts (a server file, a CLI, the bundler config behind `vite dev`). */
function scriptTargets(repo: Repo, pkgFile: string, dir: string, name: string, command: string): void {
  const base = basename(pkgFile)
  for (let launch of parseLaunches(command)) {
    if (launch.tool === 'python' || launch.tool === 'python3' || launch.tool === 'py') {
      // `python -m uvicorn app:app` runs the module as the tool
      const mi = launch.args.indexOf('-m')
      if (mi >= 0 && launch.args[mi + 1]) {
        const mod = launch.args[mi + 1]
        if (PY_SERVERS.has(mod) || mod === 'streamlit') launch = { tool: mod, args: launch.args.slice(mi + 2) }
        else {
          const rel = mod.replace(/\./g, '/')
          const hit = repo.resolve(dir, rel + '/__main__.py') ?? repo.resolve(dir, rel + '.py')
          if (hit) repo.add({ kind: 'cli', label: mod, path: hit, line: 1, why: `${base} script "${name}" runs \`python -m ${clip(mod, 60)}\`.`, provenance: 'derived' })
          continue
        }
      }
    }
    const { tool, args } = launch
    if (NODE_RUNNERS.has(tool) || PY_RUNNERS.has(tool)) {
      const target = runnerTarget(args)
      const hit = target ? repo.resolve(dir, target.replace(/^~\//, '')) : null
      if (hit && /\.(?:[cm]?[jt]sx?|py)$/.test(hit)) {
        repo.add({
          kind: kindForTarget(repo, hit, name),
          label: basename(hit),
          path: hit,
          line: 1,
          why: `${base} script "${name}" runs it with ${tool}.`,
          provenance: 'derived'
        })
      }
    } else if (PY_SERVERS.has(tool)) {
      const spec = args.find((a) => !a.startsWith('-') && /^[\w.]+:[\w.]+$/.test(a))
      if (spec) {
        const rel = spec.split(':')[0].replace(/\./g, '/')
        const hit = repo.resolve(dir, rel + '.py') ?? repo.resolve(dir, rel + '/__init__.py') ?? repo.resolve(dir + '/src', rel + '.py')
        if (hit) repo.add({ kind: 'server', label: basename(hit), path: hit, line: 1, why: `${base} script "${name}" serves it with ${tool}.`, provenance: 'derived' })
      }
    } else if (tool === 'electron') {
      const target = args.find((a) => !a.startsWith('-'))
      if (target && target !== '.') {
        const hit = repo.resolve(dir, target)
        if (hit && !hit.endsWith('.html')) repo.add({ kind: 'app', label: basename(hit), path: hit, line: 1, why: `${base} script "${name}" launches it with electron.`, provenance: 'derived' })
      }
    } else if (BUNDLER_CONFIG[tool]) {
      if (/^(?:test|lint)\b/.test(name)) continue
      let cfg: string | null = null
      const ci = args.findIndex((a) => a === '-c' || a === '--config' || a.startsWith('--config='))
      if (ci >= 0) {
        const given = args[ci].startsWith('--config=') ? args[ci].slice(9) : args[ci + 1]
        if (given) cfg = repo.resolve(dir, given)
      }
      if (!cfg) {
        const re = BUNDLER_CONFIG[tool]
        for (const p of repo.byPath.keys()) {
          if (dirname(p) === dir && re.test(basename(p))) {
            cfg = p
            break
          }
        }
      }
      if (cfg) {
        const build = /^build\b/.test(name) || args.includes('build')
        const kind: EntryKind = build ? 'cli' : tool === 'electron-vite' ? 'app' : 'server'
        repo.add({
          kind,
          label: basename(cfg),
          path: cfg,
          line: 1,
          why: `${base} script "${name}" runs ${tool}, which is configured here.`,
          provenance: 'derived'
        })
      }
    }
  }
}

// --- bundler configs and HTML ----------------------------------------------------------------------------------------

const CONFIG_FILE = /^(?:electron\.vite|electron-vite|vite|webpack|rollup|esbuild|tsup|next|nuxt|astro|rspack|rsbuild)\.config\.[cm]?[jt]s$/
const ENTRY_KEY = /(?<![\w$.])(input|entry|entries|entryPoints|main|index)\s{0,3}:\s{0,3}/g
const PATH_CALL = /(?:\bpath\.)?\b(?:resolve|join)\s{0,3}\(([^()]{0,240})\)/g
const STRING_LIT = /'([^'\n]{1,200})'|"([^"\n]{1,200})"|`([^`\n$]{1,200})`/g
const BUILD_TARGET = /\.(?:[cm]?[jt]sx?|html?|py)$/i

/** Source text of the value that starts at `i`: up to the next top-level comma or the closing bracket of the container. */
function valueSpan(t: string, i: number, max = 700): string {
  const end = Math.min(t.length, i + max)
  let depth = 0
  for (let j = i; j < end; j++) {
    const c = t[j]
    if (c === '"' || c === "'" || c === '`') {
      for (j++; j < end && t[j] !== c && t[j] !== '\n'; j++) if (t[j] === '\\') j++
    } else if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) return t.slice(i, j)
      depth--
    } else if (c === ',' && depth === 0) return t.slice(i, j)
  }
  return t.slice(i, end)
}

function literalsIn(s: string): string[] {
  const out: string[] = []
  STRING_LIT.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = STRING_LIT.exec(s)) !== null && out.length < 20) out.push(m[1] ?? m[2] ?? m[3])
  STRING_LIT.lastIndex = 0
  return out
}

/** Paths written in a config value: `resolve(__dirname, 'src/x.ts')` joins, plus bare string literals. */
function pathsIn(span: string): string[] {
  const found: string[] = []
  let rest = span
  PATH_CALL.lastIndex = 0
  const calls = [...span.matchAll(PATH_CALL)].slice(0, 10)
  for (const c of calls) {
    const lits = literalsIn(c[1])
    if (lits.length) found.push(lits.join('/'))
    rest = rest.replace(c[0], ' ')
  }
  found.push(...literalsIn(rest))
  return found
}

function bundlerConfig(repo: Repo, file: string): void {
  const text = repo.text(file)
  if (!text) return
  const dir = dirname(file)
  const rootLit = /\broot\s{0,3}:\s{0,3}(?:'([^'\n]{1,200})'|"([^"\n]{1,200})")/.exec(text)
  const roots = rootLit ? [dir, repo.join(dir, rootLit[1] ?? rootLit[2]) ?? dir] : [dir]
  const seen = new Set<string>()
  ENTRY_KEY.lastIndex = 0
  let m: RegExpExecArray | null
  let n = 0
  while ((m = ENTRY_KEY.exec(text)) !== null && n++ < 60) {
    const key = m[1]
    const start = m.index + m[0].length
    const span = valueSpan(text, start)
    const single = key === 'main' || key === 'index'
    if (single && !/^(?:['"`]|(?:path\.)?(?:resolve|join)\s{0,3}\()/.test(span.trimStart())) continue
    for (const rel of pathsIn(single ? valueSpan(text, start, 260) : span)) {
      if (!BUILD_TARGET.test(rel)) continue
      let hit: string | null = null
      for (const r of roots) hit = hit ?? repo.resolveUp(r, rel)
      if (!hit || seen.has(hit)) continue
      seen.add(hit)
      addBuildInput(repo, hit, basename(file))
    }
  }
}

function addBuildInput(repo: Repo, hit: string, config: string): void {
  const segs = hit.split('/')
  const why = `${config} lists it as a build input.`
  if (/\.html?$/i.test(hit)) repo.add({ kind: 'html', label: basename(hit), path: hit, line: 1, why, provenance: 'derived' })
  else if (segs.includes('preload')) repo.add({ kind: 'app', label: 'preload', path: hit, line: 1, why: `${config} builds it as the Electron preload script.`, provenance: 'derived' })
  else if (segs.includes('main') || /app\.whenReady|BrowserWindow/.test(repo.text(hit))) {
    repo.add({ kind: 'app', label: 'main', path: hit, line: 1, why: `${config} builds it as the Electron main process.`, provenance: 'derived' })
  } else repo.add({ kind: 'app', label: basename(hit), path: hit, line: 1, why, provenance: 'derived' })
}

const SCRIPT_SRC = /<script\b[^>]{0,300}?\bsrc\s{0,3}=\s{0,3}["']([^"'\n]{1,200})["']/gi

function htmlEntry(repo: Repo, file: string): void {
  const text = repo.text(file)
  if (!text.includes('<script') && !text.includes('<SCRIPT')) return
  const dir = dirname(file)
  let htmlLine = 0
  let m: RegExpExecArray | null
  SCRIPT_SRC.lastIndex = 0
  let n = 0
  while ((m = SCRIPT_SRC.exec(text)) !== null && n++ < 10) {
    const src = m[1]
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(src)) continue
    if (!htmlLine) htmlLine = lineNo(text, m.index)
    const clean = src.replace(/[?#].*$/, '')
    const hit = repo.resolveUp(dir, clean)
    if (hit && /\.(?:[cm]?[jt]sx?)$/.test(hit)) {
      repo.add({ kind: 'app', label: 'renderer entry', path: hit, line: 1, why: `${basename(file)} loads it with a script tag.`, provenance: 'derived' })
    }
  }
  SCRIPT_SRC.lastIndex = 0
  if (htmlLine) {
    repo.add({
      kind: 'html',
      label: dir === '.' ? basename(file) : `${basename(file)} (${dir})`,
      path: file,
      line: htmlLine,
      why: 'HTML page that loads a local script.',
      provenance: 'derived'
    })
  }
}

// --- Electron ---------------------------------------------------------------------------------------------------------

const ELECTRON_MAIN = /(?<![\w$.])app\s{0,3}\.\s{0,3}whenReady\s{0,3}\(|(?<![\w$])new\s{1,5}(?:electron\s{0,3}\.\s{0,3})?BrowserWindow\s{0,3}\(|(?<![\w$.])app\s{0,3}\.\s{0,3}on\s{0,3}\(\s{0,5}['"]ready['"]/g
const ELECTRON_BRIDGE = /(?<![\w$])contextBridge\s{0,3}\.\s{0,3}exposeInMainWorld\s{0,3}\(/g
const WEB_PREFERENCES = /\bwebPreferences\s{0,3}:\s{0,3}\{/g
const PRELOAD_KEY = /(?<![\w$.])preload\s{0,3}:\s{0,3}/
const QUOTE_SCAN_MAX = 1500

/** True when the match at `index` is code: not in a comment line and not inside a string that opened earlier on its line. */
function isCode(text: string, starts: number[], index: number): boolean {
  const lineStart = starts[lineAt(starts, index) - 1]
  let i = lineStart
  while (i < index && (text.charCodeAt(i) === 32 || text.charCodeAt(i) === 9)) i++
  const c = text[i]
  const d = text[i + 1]
  if ((c === '/' && (d === '/' || d === '*')) || (c === '*' && (d === ' ' || d === '/' || d === undefined || d === '\n'))) return false
  if (index - lineStart > QUOTE_SCAN_MAX) return true
  return !insideQuotes(text.slice(lineStart, index), index - lineStart)
}

/** The file a `preload:` value names; build output (`../preload/index.cjs`) is mapped to the source file with the same trailing path. */
function preloadTarget(repo: Repo, dir: string, rel: string): string | null {
  const direct = repo.resolveUp(dir, rel)
  if (direct) return direct
  const tail = rel.replace(/^(?:\.{1,2}\/)+/, '').replace(/\.[cm]?[jt]sx?$/, '')
  if (!tail || tail.startsWith('/')) return null
  let found: string | null = null
  for (const p of repo.byPath.keys()) {
    const bare = p.replace(/\.[cm]?[jt]sx?$/, '')
    if (bare === tail || bare.endsWith('/' + tail)) {
      if (found !== null) return null
      found = p
    }
  }
  return found
}

/** A content-derived Electron label replaces the config-derived one for the same file instead of adding a second entry. */
function addElectron(repo: Repo, e: EntryDraft): void {
  const prior = repo.entries.find((x) => x.path === e.path && x.kind === 'app')
  if (!prior) {
    repo.add(e)
    return
  }
  if (prior.label === 'Electron preload' && e.label === 'Electron preload') {
    if (prior.line === 1) prior.line = e.line
    return
  }
  prior.label = e.label
  prior.why = e.why
  prior.line = e.line
}

function electron(repo: Repo, file: string): void {
  const raw = repo.text(file)
  if (!raw || !/whenReady|BrowserWindow|exposeInMainWorld|'ready'|"ready"/.test(raw)) return
  const text = maskTemplates(raw)
  const starts = lineStarts(text)
  const firstCode = (re: RegExp): RegExpExecArray | null => {
    re.lastIndex = 0
    let m: RegExpExecArray | null
    for (let tries = 0; tries < 12 && (m = re.exec(text)) !== null; tries++) {
      if (isCode(text, starts, m.index)) {
        re.lastIndex = 0
        return m
      }
    }
    re.lastIndex = 0
    return null
  }

  const main = firstCode(ELECTRON_MAIN)
  if (main) {
    const call = /whenReady/.test(main[0]) ? 'app.whenReady()' : /BrowserWindow/.test(main[0]) ? 'new BrowserWindow()' : "app.on('ready')"
    addElectron(repo, {
      kind: 'app',
      label: 'Electron main',
      path: file,
      line: lineAt(starts, main.index),
      why: `Calls ${call}, which only the Electron main process does.`,
      provenance: 'derived'
    })
  }

  // `webPreferences: { preload: join(__dirname, '../preload/index.js') }` names the preload script.
  const dir = dirname(file)
  WEB_PREFERENCES.lastIndex = 0
  let wp: RegExpExecArray | null
  for (let n = 0; n < 5 && (wp = WEB_PREFERENCES.exec(text)) !== null; n++) {
    if (!isCode(text, starts, wp.index)) continue
    const body = text.slice(wp.index, wp.index + 800)
    const pm = PRELOAD_KEY.exec(body)
    if (!pm) continue
    for (const rel of pathsIn(valueSpan(text, wp.index + pm.index + pm[0].length, 260))) {
      if (!BUILD_TARGET.test(rel)) continue
      const target = preloadTarget(repo, dir, rel)
      if (!target || target === file) continue
      addElectron(repo, {
        kind: 'app',
        label: 'Electron preload',
        path: target,
        line: 1,
        why: `${basename(file)} loads it as the window preload script.`,
        provenance: 'derived'
      })
    }
  }
  WEB_PREFERENCES.lastIndex = 0

  if (!main) {
    const bridge = firstCode(ELECTRON_BRIDGE)
    if (bridge) {
      addElectron(repo, {
        kind: 'app',
        label: 'Electron preload',
        path: file,
        line: lineAt(starts, bridge.index),
        why: 'Calls contextBridge.exposeInMainWorld(), which only a preload script does.',
        provenance: 'derived'
      })
    }
  }
}

// --- languages -------------------------------------------------------------------------------------------------------

const PY_MAIN = /^if[ \t]+__name__[ \t]*==[ \t]*['"]__main__['"][ \t]*:/m
const PY_SERVER = /\buvicorn\.run\s*\(|\bapp\.run\s*\(|\bserve\s*\(|\brun_app\s*\(|\bwaitress\b|\bhypercorn\b/
const GO_PKG = /^package[ \t]+main\b/m
const GO_MAIN = /^func[ \t]+main[ \t]*\([ \t]*\)/m
const GO_SERVER = /ListenAndServe|\.Run\(|http\.Server|\.Listen\(|grpc\.NewServer/
const CS_MAIN = /\bstatic\s+(?:async\s+)?(?:Task(?:<int>)?|void|int)\s+Main\s{0,3}\(/
const CS_HOST = /\b(?:WebApplication\.CreateBuilder|(?:Web)?Host\.CreateDefaultBuilder|Host\.CreateApplicationBuilder|CreateHostBuilder)\b/
const CS_WEB = /WebApplication|UseStartup|Microsoft\.AspNetCore|WebHost|\.MapGet\s*\(|AddControllers|ConfigureWebHost/
const CS_FUNCTION = /\[(?:Function|FunctionName)\s{0,3}\(\s{0,10}"([^"\n]{1,80})"/g
const JAVA_MAIN = /\bpublic\s+static\s+void\s+main\s{0,3}\(\s{0,10}(?:final\s+)?String\b/
const KT_MAIN = /^[ \t]*(?:suspend\s+)?fun\s+main\s{0,3}\(/m
const SPRING_APP = /@SpringBootApplication\b/
const KTOR = /\bembeddedServer\s{0,3}\(|io\.ktor\.server/
const RUST_SERVER = /\b(?:actix_web|axum|rocket|warp|tide)\b/

function python(repo: Repo, file: string): void {
  const name = basename(file)
  if (name === '__main__.py') {
    const dir = dirname(file)
    repo.add({ kind: 'cli', label: dir === '.' ? name : `${basename(dir)} (python -m)`, path: file, line: 1, why: 'Python runs this file for `python -m <package>`.', provenance: 'derived' })
  } else if (name === 'manage.py') {
    repo.add({ kind: 'cli', label: name, path: file, line: 1, why: 'Conventional Django management script.', provenance: 'derived' })
  } else if (name === 'wsgi.py' || name === 'asgi.py') {
    repo.add({ kind: 'server', label: name, path: file, line: 1, why: `${name} is the conventional ${name === 'wsgi.py' ? 'WSGI' : 'ASGI'} application module for a Python web server.`, provenance: 'derived' })
  }
  const text = repo.text(file)
  const m = PY_MAIN.exec(text)
  if (!m) return
  const server = PY_SERVER.test(text)
  repo.add({
    kind: server ? 'server' : 'cli',
    label: name,
    path: file,
    line: lineNo(text, m.index),
    why: server ? 'Runs a web server when executed directly.' : 'Has an `if __name__ == "__main__"` block, so it can be run as a script.',
    provenance: 'derived'
  })
}

function pyproject(repo: Repo, file: string): void {
  const text = repo.text(file)
  if (!text.includes('scripts')) return
  const dir = dirname(file)
  const lines = text.split('\n', 4000)
  let inScripts = false
  let count = 0
  for (let i = 0; i < lines.length && count < 20; i++) {
    const line = lines[i].trim()
    if (line.startsWith('[')) {
      inScripts = /^\[(?:project\.scripts|tool\.poetry\.scripts)\]/.test(line)
      continue
    }
    if (!inScripts) continue
    const m = /^["']?([\w.-]{1,60})["']?\s{0,3}=\s{0,3}["']([\w.]{1,120}):?[\w.]{0,60}["']/.exec(line)
    if (!m) continue
    count++
    const rel = m[2].replace(/\./g, '/')
    const hit =
      repo.resolve(dir, rel + '.py') ?? repo.resolve(dir, rel + '/__init__.py') ?? repo.resolve(dir + '/src', rel + '.py') ?? repo.resolve(dir + '/src', rel + '/__init__.py')
    if (hit) repo.add({ kind: 'cli', label: m[1], path: hit, line: 1, why: `pyproject.toml registers it as the \`${m[1]}\` command.`, provenance: 'derived' })
  }
}

function procfile(repo: Repo, file: string): void {
  const text = repo.text(file)
  const lines = text.split('\n', 200)
  for (let i = 0; i < lines.length; i++) {
    const m = /^(web|worker)\s{0,3}:\s{0,3}(.{1,200})$/.exec(lines[i].trim())
    if (!m) continue
    repo.add({
      kind: m[1] === 'web' ? 'server' : 'worker',
      label: `Procfile ${m[1]}`,
      path: file,
      line: i + 1,
      why: `Procfile starts the ${m[1]} process with \`${clip(m[2], 80)}\`.`,
      provenance: 'derived'
    })
  }
}

function goMain(repo: Repo, file: string): void {
  const text = repo.text(file)
  if (!text.includes('func main') || !GO_PKG.test(text)) return
  const m = GO_MAIN.exec(text)
  if (!m) return
  const dir = dirname(file)
  repo.add({
    kind: GO_SERVER.test(text) ? 'server' : 'cli',
    label: dir === '.' ? basename(file) : basename(dir),
    path: file,
    line: lineNo(text, m.index),
    why: 'Go `main` package with a `main` function.',
    provenance: 'derived'
  })
}

function csharp(repo: Repo, file: string): void {
  const text = repo.text(file)
  const isProgram = basename(file) === 'Program.cs'
  const mainAt = CS_MAIN.exec(text) ?? CS_HOST.exec(text)
  if (isProgram || mainAt) {
    repo.add({
      kind: CS_WEB.test(text) ? 'server' : 'cli',
      label: basename(file),
      path: file,
      line: mainAt ? lineNo(text, mainAt.index) : 1,
      why: mainAt ? 'Defines the application entry point (Main or a host builder).' : 'Program.cs is the conventional .NET entry file.',
      provenance: 'derived'
    })
  }
  if (text.includes('Function')) {
    CS_FUNCTION.lastIndex = 0
    let m: RegExpExecArray | null
    let n = 0
    while ((m = CS_FUNCTION.exec(text)) !== null && n++ < 40) {
      repo.add({ kind: 'function', label: m[1], path: file, line: lineNo(text, m.index), why: `Azure Functions entry "${m[1]}".`, provenance: 'derived' })
    }
    CS_FUNCTION.lastIndex = 0
  }
}

function jvm(repo: Repo, file: string, lang: string): void {
  const text = repo.text(file)
  const spring = SPRING_APP.exec(text)
  const main = lang === 'java' ? JAVA_MAIN.exec(text) : KT_MAIN.exec(text)
  const hit = spring ?? main
  if (!hit) return
  const label = basename(file).replace(/\.[^.]+$/, '')
  repo.add({
    kind: spring || KTOR.test(text) ? 'server' : 'cli',
    label,
    path: file,
    line: lineNo(text, hit.index),
    why: spring ? 'Spring Boot application class.' : 'Has a `main` function.',
    provenance: 'derived'
  })
}

function rust(repo: Repo, file: string): void {
  const main = /(?:^|\/)src\/main\.rs$/.test(file)
  const bin = /(?:^|\/)src\/bin\/[^/]+\.rs$/.test(file)
  if (!main && !bin) return
  const text = repo.text(file)
  const tauri = text.includes('tauri::')
  repo.add({
    kind: tauri ? 'app' : RUST_SERVER.test(text) ? 'server' : 'cli',
    label: main ? (dirname(dirname(file)) === '.' ? 'main.rs' : basename(dirname(dirname(file)))) : basename(file),
    path: file,
    line: 1,
    why: tauri ? 'Tauri application entry.' : main ? 'Cargo runs src/main.rs as the binary.' : 'Cargo builds files in src/bin as separate binaries.',
    provenance: 'derived'
  })
}

// --- naming-convention fallback --------------------------------------------------------------------------------------

const HEURISTIC_JS = /^(?:(?:server|app|main)\.(?:[cm]?js|ts)|index\.(?:[cm]?js))$/
const HEURISTIC_PY = /^(?:main|app|server|run)\.py$/

function heuristics(repo: Repo): void {
  const jsRoots = new Set<string>(['.'])
  const pyRoots = new Set<string>(['.'])
  for (const p of repo.byPath.keys()) {
    const name = basename(p)
    if (name === 'package.json') jsRoots.add(dirname(p))
    else if (name === 'pyproject.toml' || name === 'setup.py' || name === 'setup.cfg' || name === 'requirements.txt') pyRoots.add(dirname(p))
  }
  const allRoots = new Set([...jsRoots, ...pyRoots])
  const rootOf = (path: string): string => {
    for (const d of ancestors(dirname(path))) if (allRoots.has(d)) return d
    return '.'
  }
  const have = new Set(repo.entries.filter((e) => e.kind !== 'script').map((e) => e.path))
  const covered = new Set<string>()
  for (const e of repo.entries) if (e.provenance === 'derived' && e.kind !== 'script') covered.add(rootOf(e.path))
  for (const p of repo.byPath.keys()) {
    const name = basename(p)
    const dir = dirname(p)
    const js = jsRoots.has(dir) && HEURISTIC_JS.test(name)
    const py = pyRoots.has(dir) && HEURISTIC_PY.test(name)
    if (!js && !py) continue
    if (have.has(p) || covered.has(dir)) continue
    repo.add({ kind: 'app', label: name, path: p, line: 1, why: 'Named like an entry point; nothing else confirms it', provenance: 'heuristic' })
  }
}

// --- public ----------------------------------------------------------------------------------------------------------

/** Entry points that are not infrastructure (Dockerfile, compose and workflow entries are handled elsewhere). */
export function detectEntries(files: readonly InputFile[]): EntryDraft[] {
  const repo = new Repo(files)
  const paths = [...repo.byPath.keys()]
  const each = (fn: (p: string) => void): void => {
    for (const p of paths) {
      try {
        fn(p)
      } catch {
        // one unreadable file must not hide the other entries
      }
    }
  }

  each((p) => {
    if (basename(p) === 'package.json') packageJson(repo, p)
  })
  each((p) => {
    if (basename(p).toLowerCase() === 'index.html') htmlEntry(repo, p)
  })
  each((p) => {
    if (CONFIG_FILE.test(basename(p))) bundlerConfig(repo, p)
  })
  each((p) => {
    const lang = langOf(p)
    if ((lang === 'ts' || lang === 'js') && !p.endsWith('.d.ts')) electron(repo, p)
  })
  each((p) => {
    const name = basename(p)
    const lang = langOf(p)
    if (lang === 'py') python(repo, p)
    else if (name === 'pyproject.toml') pyproject(repo, p)
    else if (name === 'Procfile') procfile(repo, p)
    else if (lang === 'go' && !p.endsWith('_test.go')) goMain(repo, p)
    else if (lang === 'cs') csharp(repo, p)
    else if (lang === 'java' || lang === 'kt') jvm(repo, p, lang)
    else if (lang === 'rs') rust(repo, p)
    else if (name === 'function.json') {
      repo.add({ kind: 'function', label: basename(dirname(p)), path: p, line: 1, why: 'Azure Functions binding definition.', provenance: 'derived' })
    } else if (name === 'config.ru') {
      repo.add({ kind: 'server', label: name, path: p, line: 1, why: 'Rack servers start the application from config.ru.', provenance: 'derived' })
    } else if (extname(p) === 'php' && (p === 'index.php' || p.endsWith('/public/index.php'))) {
      repo.add({ kind: 'server', label: 'index.php', path: p, line: 1, why: 'Web server front controller.', provenance: 'derived' })
    }
  })
  heuristics(repo)
  return repo.entries.slice(0, MAX_ENTRIES)
}
