// Per-file detectors of cross-boundary communication: HTTP routes served and called, Electron/Tauri IPC channels, preload
// bridges, sockets and environment reads, plus the path normalizer and matcher that pair routes with calls.
//
// Everything is a linear-time regex scan over text that may be hostile (up to 512 KB per file): quantifiers are bounded,
// nothing nests an unbounded repetition, balanced-bracket scans are capped, and each detector group is wrapped so one bad
// input cannot throw. Results are evidence for the orchestrator, not proof: a route is "a call that looks like this".
//
// Code that only appears inside a string (a test fixture, a sample file) is not a signal: matches that sit inside a quoted
// string on their own line are dropped, and the text of multi-line template literals is blanked before any detector runs.
import { LIMITS, type InputFile } from './types'
import { langOf, lineAt, lineStarts } from './inventory'
import { insideQuotes } from './strings'
import { extname } from '../paths'

export interface Hit {
  line: number
  text: string
}
export interface RouteHit extends Hit {
  method: string
  path: string
}
export interface CallHit extends Hit {
  method: string | null
  url: string
  absolute: boolean
  host: string | null
}
export interface ChannelHit extends Hit {
  channel: string
}
export interface NamedHit extends Hit {
  name: string
}

export interface FileSignals {
  routes: RouteHit[]
  httpCalls: CallHit[]
  ipcHandlers: ChannelHit[]
  ipcCalls: ChannelHit[]
  exposes: NamedHit[]
  globalUses: NamedHit[]
  socketServers: Hit[]
  socketClients: Hit[]
  env: string[]
  runtime: { browser: number; node: number }
  ui: boolean
}

export type ConstTable = ReadonlyMap<string, string>

const MAX_TEXT = 600_000
const MAX_HITS = 1000
const MAX_ENV = 40

const CODE_LANGS = new Set(['ts', 'js', 'vue', 'svelte', 'py', 'go', 'cs', 'java', 'kt', 'rs', 'rb', 'php'])
const JS_LANGS = new Set(['ts', 'js', 'vue', 'svelte'])

function emptySignals(): FileSignals {
  return {
    routes: [],
    httpCalls: [],
    ipcHandlers: [],
    ipcCalls: [],
    exposes: [],
    globalUses: [],
    socketServers: [],
    socketClients: [],
    env: [],
    runtime: { browser: 0, node: 0 },
    ui: false
  }
}

// --- regex plumbing --------------------------------------------------------------------------------------------------

const rx = (src: string, flags = 'g'): RegExp => new RegExp(src, flags)

/** A quoted string literal with three capture groups (single, double, template); no escapes, at most 300 characters. */
const S = String.raw`(?:'([^'\\\r\n]{0,300})'|"([^"\\\r\n]{0,300})"|\x60([^\x60\\]{0,300})\x60)`
/** Go: double-quoted or raw string, two capture groups. */
const GS = String.raw`(?:"([^"\\\r\n]{0,300})"|\x60([^\x60]{0,300})\x60)`
/** `API_BASE + ` in front of a literal: the variable prefix is dropped. */
const PRE = String.raw`(?:[A-Za-z_$][\w$.]{0,60}\s{0,5}\+\s{0,5})?`
const GENERIC = String.raw`(?:<[^()\n]{0,80}>)?`

const lit = (m: RegExpExecArray, i: number): string | undefined => m[i] ?? m[i + 1] ?? m[i + 2]

/** Runs `fn` for each match; the cap and the zero-length guard keep hostile input from looping. */
function each(re: RegExp, text: string, fn: (m: RegExpExecArray) => void, limit = MAX_HITS): void {
  re.lastIndex = 0
  let n = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    if (m[0].length === 0) re.lastIndex++
    fn(m)
    if (++n >= limit) break
  }
  re.lastIndex = 0
}

function guard(fn: () => void): void {
  try {
    fn()
  } catch {
    // a detector must never take the whole analysis down
  }
}

/** Index just after the bracket matching the one at `open`, skipping string literals; -1 when not closed within `max` characters. */
function balancedEnd(t: string, open: number, max: number): number {
  const end = Math.min(t.length, open + max)
  let depth = 0
  for (let i = open; i < end; i++) {
    const c = t.charCodeAt(i)
    if (c === 39 || c === 34 || c === 96) {
      const q = c
      i++
      while (i < end) {
        const d = t.charCodeAt(i)
        if (d === 92) i++
        else if (d === q) break
        else if (d === 10 && q !== 96) break
        i++
      }
    } else if (c === 40 || c === 91 || c === 123) depth++
    else if (c === 41 || c === 93 || c === 125) {
      depth--
      if (depth === 0) return i + 1
      if (depth < 0) return -1
    }
  }
  return -1
}

// --- evidence --------------------------------------------------------------------------------------------------------

interface Ctx {
  path: string
  lang: string
  ext: string
  /** What the detectors read: `raw` with multi-line template literal text blanked (same length, same line breaks). */
  text: string
  /** The file as written; evidence is cut from it. */
  raw: string
  starts: number[]
}

function snippet(ctx: Ctx, line: number, offset: number): string {
  const s = ctx.starts[line - 1]
  const e = line < ctx.starts.length ? ctx.starts[line] - 1 : ctx.raw.length
  let a = s
  let b = e
  if (e - s > 400) {
    a = Math.max(s, offset - 80)
    b = Math.min(e, offset + 120)
  }
  const t = ctx.raw.slice(a, b).replace(/\s+/g, ' ').trim()
  return t.length > LIMITS.maxEvidenceChars ? t.slice(0, LIMITS.maxEvidenceChars) : t
}

function isCommentStart(ctx: Ctx, lineStart: number, offset: number): boolean {
  const t = ctx.text
  let i = lineStart
  while (i < offset && (t.charCodeAt(i) === 32 || t.charCodeAt(i) === 9)) i++
  const c = t[i]
  const d = t[i + 1]
  if (c === '/' && (d === '/' || d === '*')) return true
  if (c === '*' && (d === ' ' || d === '/' || d === undefined || d === '\n')) return true
  if (c === '#') {
    if (ctx.lang === 'py' || ctx.lang === 'rb') return true
    if (ctx.lang === 'php' && d !== '[') return true
  }
  return false
}

// Languages whose ' and " reliably delimit strings (not Rust lifetimes, nor HTML-ish SFC templates).
const QUOTE_LANGS = new Set(['ts', 'js', 'py', 'rb', 'php', 'go', 'cs', 'java', 'kt'])
const HASH_COMMENT_LANGS = new Set(['py', 'rb', 'php'])
const QUOTE_SCAN_MAX = 1500

/** True when the match at `offset` is inside a quoted string that opened earlier on its own line. Very long (minified) lines are not judged. */
function quoted(ctx: Ctx, lineStart: number, offset: number): boolean {
  if (!QUOTE_LANGS.has(ctx.lang) || offset - lineStart > QUOTE_SCAN_MAX) return false
  return insideQuotes(ctx.text.slice(lineStart, offset), offset - lineStart, { hash: HASH_COMMENT_LANGS.has(ctx.lang) })
}

/** False when the match at `offset` is in a comment line or inside a string: it is text, not code. */
function live(ctx: Ctx, offset: number): boolean {
  const start = ctx.starts[lineAt(ctx.starts, offset) - 1]
  return !isCommentStart(ctx, start, offset) && !quoted(ctx, start, offset)
}

/** Line and evidence text for the match starting at `offset`; null when it is in a comment or a string. */
function mk(ctx: Ctx, offset: number): Hit | null {
  const line = lineAt(ctx.starts, offset)
  const start = ctx.starts[line - 1]
  if (isCommentStart(ctx, start, offset) || quoted(ctx, start, offset)) return null
  return { line, text: snippet(ctx, line, offset) }
}

// --- multi-line template literals ------------------------------------------------------------------------------------

interface Template {
  /** Start of the text segment being read: the opening backtick, or the `}` that closed a `${` hole. */
  from: number
  /** True while reading template text, false inside a `${ }` hole. */
  text: boolean
  /** Bracket stack height when the current hole opened; its closing `}` is the one that brings the stack back here. */
  base: number
  nl: boolean
  callArg: boolean
  /** Flat [start, end) pairs of text to blank. */
  segs: number[]
}

/** Characters after which `/` starts a regex literal rather than a division: ( , = : [ ! & | ? { ; */
const REGEX_PREV = new Set([0, 40, 44, 61, 58, 91, 33, 38, 124, 63, 123, 59])
const REGEX_SCAN_MAX = 300

/**
 * Blanks the text of template literals that span lines (fixtures, embedded sample code) so the detectors do not read it as
 * code. Kept as written: single-line templates, templates passed straight to a call (`fetch(`/api/${id}`)`), and the code
 * inside `${ }`. Same length and line breaks, so offsets and line numbers still match. One pass; an unterminated template
 * is left alone, which bounds the damage when a regex literal or JSX text confuses the scan.
 */
export function maskTemplates(src: string): string {
  if (src.indexOf('`') < 0) return src
  const n = src.length
  const blank = new Uint8Array(n)
  const stack: Template[] = []
  const open: number[] = []
  let prev = 0
  let any = false

  const fill = (segs: number[]): void => {
    for (let k = 0; k + 1 < segs.length; k += 2) {
      blank.fill(1, segs[k], segs[k + 1])
      any = true
    }
  }

  let i = 0
  while (i < n) {
    const c = src.charCodeAt(i)
    const top = stack.length ? stack[stack.length - 1] : null

    if (top !== null && top.text) {
      if (c === 92) {
        if (src.charCodeAt(i + 1) === 10) top.nl = true
        i += 2
      } else if (c === 96) {
        top.segs.push(top.from, i + 1)
        stack.pop()
        if (top.nl) {
          if (!top.callArg) fill(top.segs)
          const parent = stack.length ? stack[stack.length - 1] : null
          if (parent !== null) parent.nl = true
        }
        prev = 96
        i++
      } else if (c === 36 && src.charCodeAt(i + 1) === 123) {
        top.segs.push(top.from, i + 2)
        top.text = false
        top.base = open.length
        prev = 123
        i += 2
      } else {
        if (c === 10) top.nl = true
        i++
      }
      continue
    }

    if (c === 10) {
      if (top !== null) top.nl = true
      i++
    } else if (c === 32 || c === 9 || c === 13) {
      i++
    } else if (c === 39 || c === 34) {
      let j = i + 1
      while (j < n) {
        const d = src.charCodeAt(j)
        if (d === 92) j++
        else if (d === c || d === 10) break
        j++
      }
      i = j < n && src.charCodeAt(j) === c ? j + 1 : j
      prev = c
    } else if (c === 96) {
      const inCall = prev === 40 || (prev === 44 && open.length > 0 && open[open.length - 1] === 40)
      stack.push({ from: i, text: true, base: 0, nl: false, callArg: inCall, segs: [] })
      i++
    } else if (c === 47) {
      const d = src.charCodeAt(i + 1)
      if (d === 47) {
        while (i < n && src.charCodeAt(i) !== 10) i++
      } else if (d === 42) {
        const close = src.indexOf('*/', i + 2)
        const end = close < 0 ? n : close + 2
        for (; i < end; i++) if (top !== null && src.charCodeAt(i) === 10) top.nl = true
      } else {
        let skipTo = -1
        if (REGEX_PREV.has(prev)) {
          let inClass = false
          const limit = Math.min(n, i + REGEX_SCAN_MAX)
          for (let j = i + 1; j < limit; j++) {
            const e = src.charCodeAt(j)
            if (e === 10) break
            if (e === 92) j++
            else if (e === 91) inClass = true
            else if (e === 93) inClass = false
            else if (e === 47 && !inClass) {
              skipTo = j + 1
              break
            }
          }
        }
        if (skipTo > 0) {
          i = skipTo
          prev = 47
        } else {
          i++
          prev = 47
        }
      }
    } else {
      if (c === 40 || c === 91 || c === 123) open.push(c)
      else if (c === 41 || c === 93 || c === 125) {
        if (c === 125 && top !== null && open.length === top.base) {
          top.from = i
          top.text = true
        } else if (open.length > (top === null ? 0 : top.base)) open.pop()
      }
      prev = c
      i++
    }
  }

  if (!any) return src
  const parts: string[] = []
  let last = 0
  for (let k = 0; k < n; k++) {
    if (blank[k] === 0) continue
    let e = k + 1
    while (e < n && blank[e] === 1) e++
    parts.push(src.slice(last, k), src.slice(k, e).replace(/[^\r\n]/g, ' '))
    last = e
    k = e - 1
  }
  parts.push(src.slice(last))
  return parts.join('')
}

// --- paths and URLs --------------------------------------------------------------------------------------------------

const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])

function normMethod(m: string): string {
  const u = m.toUpperCase()
  if (u === 'DEL') return 'DELETE'
  return METHODS.has(u) ? u : 'ANY'
}

function joinPath(...parts: string[]): string {
  const segs: string[] = []
  for (const p of parts) {
    const trimmed = p.replace(/^\/+/, '').replace(/\/+$/, '')
    if (trimmed) segs.push(trimmed)
  }
  return '/' + segs.join('/')
}

type Fmt = 'js' | 'py' | 'cs' | 'go' | 'plain'

function holes(s: string, fmt: Fmt): string {
  switch (fmt) {
    case 'js':
      return s.replace(/\$\{[^}]{0,200}\}/g, '{}')
    case 'py':
    case 'cs':
      return s.replace(/\{[^{}]{0,200}\}/g, '{}')
    case 'go':
      return s.replace(/%[sdvq]/g, '{}')
    default:
      return s
  }
}

interface ParsedUrl {
  url: string
  absolute: boolean
  host: string | null
}

/** Turns a string literal into a call target, or null when it is not an HTTP endpoint we can read. */
function parseUrl(raw: string, fmt: Fmt, plus: boolean): ParsedUrl | null {
  let s = holes(raw.trim(), fmt)
  if (plus && s.endsWith('/')) s += '{}'
  if (!s || s.length > 400 || /\s/.test(s)) return null
  if (s.startsWith('//')) s = 'https:' + s
  s = s.replace(/^(?:\{\}(?::\d{1,5})?)+(?=\/)/, '')
  const sm = /^([a-z][a-z0-9+.-]{0,15}):(\/\/)?/i.exec(s)
  let pathPart = s
  if (sm) {
    const scheme = sm[1].toLowerCase()
    if ((scheme !== 'http' && scheme !== 'https') || !sm[2]) return null
    const rest = s.slice(sm[0].length)
    const aEnd = rest.search(/[/?#]/)
    let auth = aEnd < 0 ? rest : rest.slice(0, aEnd)
    pathPart = aEnd < 0 ? '' : rest.slice(aEnd)
    auth = auth.slice(auth.lastIndexOf('@') + 1)
    const hm = /^(\[[0-9a-f:.]{2,45}\]|[A-Za-z0-9{}._-]{1,253})(?::(\d{1,5}|\{\}))?$/i.exec(auth)
    if (!hm) return null
    const hostname = hm[1].toLowerCase()
    if (hostname !== '{}') {
      const cut = pathPart.search(/[?#]/)
      const path = cut < 0 ? pathPart : pathPart.slice(0, cut)
      return { url: `${scheme}://${hostname}${hm[2] ? ':' + hm[2] : ''}${path}`, absolute: true, host: hostname }
    }
  }
  if (!pathPart.startsWith('/')) return null
  const cut = pathPart.search(/[?#]/)
  const path = cut < 0 ? pathPart : pathPart.slice(0, cut)
  return path ? { url: path, absolute: false, host: null } : null
}

/** HTTP method from the options argument that follows a URL literal; `dflt` when there are no options. */
function optionsMethod(t: string, afterLit: number, dflt: string | null): string | null {
  const tail = t.slice(afterLit, afterLit + 700)
  if (/^\s{0,40}\)/.test(tail)) return dflt
  const open = /^\s{0,40},\s{0,40}\{/.exec(tail)
  if (!open) return /^\s{0,40},\s{0,40}[\w$]/.test(tail) ? null : dflt
  const braceAt = open[0].length - 1
  const end = balancedEnd(tail, braceAt, 600)
  const obj = end < 0 ? tail.slice(braceAt, braceAt + 400) : tail.slice(braceAt, end)
  const lm = /\bmethod\s{0,5}:\s{0,5}(?:'([A-Za-z]{3,7})'|"([A-Za-z]{3,7})"|\x60([A-Za-z]{3,7})\x60)/.exec(obj)
  if (lm) return normMethod(lm[1] ?? lm[2] ?? lm[3])
  if (/\bmethod\s{0,5}[:,}]/.test(obj)) return null
  return dflt
}

function plusAfter(t: string, end: number): boolean {
  return /^\s{0,10}\+/.test(t.slice(end, end + 12))
}

// --- JS/TS: routes and HTTP calls -----------------------------------------------------------------------------------

interface Vars {
  route: Set<string>
  call: Set<string>
}

const ROUTE_DECL = rx(
  String.raw`(?:const|let|var)\s{1,5}([A-Za-z_$][\w$]{0,40})\s{0,5}(?::[^=\n]{1,60})?=\s{0,5}(?:await\s{1,5})?(?:new\s{1,5})?` +
    String.raw`(?:express\.Router|express|Router|Hono|Elysia|Fastify|fastify|Koa|KoaRouter)\s{0,5}` +
    GENERIC +
    String.raw`\(`
)
const CALL_DECL = rx(
  String.raw`(?:const|let|var)\s{1,5}([A-Za-z_$][\w$]{0,40})\s{0,5}(?::[^=\n]{1,60})?=\s{0,5}(?:await\s{1,5})?` +
    String.raw`(?:axios\.create|ky\.create|ky\.extend|got\.extend|ofetch\.create|createClient|new\s{1,5}(?:HttpClient|Axios|ApiClient|FetchClient))\b`
)

const ROUTE_NAME = /^(?:app|application|router|server|srv|fastify|route|routes|r|rt|web|webapp|api|\w*(?:router|routes|controller|app|server))$/i
const CALL_NAME = /^(?:axios|ky|got|superagent|http|https|\$http|client|httpclient|apiclient|api|instance|fetcher|ofetch|agent|\w*(?:client|http|axios|api|fetcher))$/i

type Kind = 'route' | 'call' | 'both' | 'unknown'

function classify(owner: string, vars: Vars): Kind {
  const r = vars.route.has(owner)
  const c = vars.call.has(owner)
  if (r && !c) return 'route'
  if (c && !r) return 'call'
  if (r && c) return 'both'
  const rn = ROUTE_NAME.test(owner)
  const cn = CALL_NAME.test(owner)
  if (rn && cn) return 'both'
  return rn ? 'route' : cn ? 'call' : 'unknown'
}

const HANDLER_LIKE = /^\s{0,20},\s{0,40}(?:async\b|function\b|\(|[A-Za-z_$][\w$]{0,40}\s{0,5}=>)/

const JS_VERB = rx(
  String.raw`(?<![\w$])((?:this\.)?[A-Za-z_$][\w$]{0,40}(?:\.[A-Za-z_$][\w$]{0,40}){0,3})\s{0,5}\.\s{0,5}` +
    String.raw`(get|post|put|patch|delete|del|all|head|options|request)\s{0,5}` +
    GENERIC +
    String.raw`\s{0,5}\(\s{0,80}` +
    PRE +
    S
)
const JS_FETCH = rx(
  String.raw`(?<![\w$.])(?:(?:window|globalThis|self)\.)?(fetch|ofetch|\$fetch|useFetch|useLazyFetch|useSWR|useSWRImmutable|axios|ky|got)\s{0,5}` +
    GENERIC +
    String.raw`\s{0,5}\(\s{0,80}` +
    PRE +
    S
)
const JQ = rx(String.raw`(?<![\w$.])(?:\$|jQuery)\s{0,3}\.\s{0,3}(get|post|getJSON|ajax)\s{0,3}\(\s{0,40}` + S)
const OBJ_FORM = rx(String.raw`(?<![\w$.])(axios|\$\.ajax|jQuery\.ajax|\$http|this\.http\.request|ky|got)\s{0,3}\(\s{0,40}\{`)
const XHR_OPEN = rx(String.raw`\.open\s{0,3}\(\s{0,20}` + S + String.raw`\s{0,3},\s{0,20}` + PRE + S)
const EVENT_SOURCE = rx(String.raw`new\s{1,5}EventSource\s{0,3}\(\s{0,20}` + PRE + S)
const ROUTE_OBJ = rx(String.raw`(?<![\w$])(?:[A-Za-z_$][\w$]{0,40}\.){0,2}(?:route|addRoute)\s{0,3}\(\s{0,40}\{`)
const ROUTE_CHAIN = rx(String.raw`(?<![\w$])[A-Za-z_$][\w$]{0,40}\s{0,3}\.\s{0,3}route\s{0,3}\(\s{0,20}` + S + String.raw`\s{0,3}\)`)
const CHAIN_VERB = /\s{0,10}\.\s{0,10}(get|post|put|patch|delete|all|head|options)\s{0,5}\(/y

const NEST_CONTROLLER = rx(String.raw`@(?:Json)?Controller\b(?:\s{0,3}\(\s{0,40}(?:` + S + String.raw`|\{[^})]{0,200}?path\s{0,3}:\s{0,3}` + S + String.raw`)?)?`)
const NEST_METHOD = rx(String.raw`@(Get|Post|Put|Patch|Delete|Head|Options|All)\s{0,3}\(\s{0,40}(?:` + S + String.raw`)?`)

function addRoute(ctx: Ctx, out: FileSignals, offset: number, method: string, path: string): void {
  if (out.routes.length >= MAX_HITS) return
  const p = path.trim()
  if (!p || p.length > 300 || !p.startsWith('/')) return
  const h = mk(ctx, offset)
  if (h) out.routes.push({ ...h, method: normMethod(method), path: p })
}

function addCall(ctx: Ctx, out: FileSignals, offset: number, method: string | null, p: ParsedUrl): void {
  if (out.httpCalls.length >= MAX_HITS) return
  const h = mk(ctx, offset)
  if (h) out.httpCalls.push({ ...h, method: method === null ? null : normMethod(method), url: p.url, absolute: p.absolute, host: p.host })
}

function jsHttp(ctx: Ctx, out: FileSignals): void {
  const t = ctx.text
  const vars: Vars = { route: new Set(), call: new Set() }
  each(ROUTE_DECL, t, (m) => vars.route.add(m[1]), 100)
  each(CALL_DECL, t, (m) => vars.call.add(m[1]), 100)

  each(JS_VERB, t, (m) => {
    const owner = m[1].slice(m[1].lastIndexOf('.') + 1)
    const verb = m[2].toLowerCase()
    const path = lit(m, 3)
    if (path === undefined) return
    const kind = classify(owner, vars)
    const rest = t.slice(m.index + m[0].length, m.index + m[0].length + 120)
    const hasComma = /^\s{0,20},/.test(rest)
    let asRoute = false
    if (verb !== 'request') {
      if (kind === 'route') asRoute = hasComma
      else if (kind === 'both' || kind === 'unknown') asRoute = HANDLER_LIKE.test(rest)
    }
    if (asRoute) {
      if (!path.includes('${')) addRoute(ctx, out, m.index, verb, path)
      return
    }
    if ((kind === 'call' || kind === 'both') && verb !== 'all' && verb !== 'del') {
      const parsed = parseUrl(path, 'js', plusAfter(t, m.index + m[0].length))
      if (parsed) addCall(ctx, out, m.index, verb === 'request' ? optionsMethod(t, m.index + m[0].length, null) : verb, parsed)
    }
  })

  each(JS_FETCH, t, (m) => {
    const path = lit(m, 2)
    if (path === undefined) return
    const end = m.index + m[0].length
    const parsed = parseUrl(path, 'js', plusAfter(t, end))
    if (!parsed) return
    const fn = m[1]
    addCall(ctx, out, m.index, fn === 'useSWR' || fn === 'useSWRImmutable' ? 'GET' : optionsMethod(t, end, 'GET'), parsed)
  })

  if (t.includes('$') || t.includes('jQuery')) {
    each(JQ, t, (m) => {
      const path = lit(m, 2)
      const parsed = path === undefined ? null : parseUrl(path, 'js', false)
      if (!parsed) return
      const fn = m[1]
      addCall(ctx, out, m.index, fn === 'post' ? 'POST' : fn === 'ajax' ? optionsMethod(t, m.index + m[0].length, null) : 'GET', parsed)
    })
  }

  each(OBJ_FORM, t, (m) => {
    const brace = m.index + m[0].length - 1
    const end = balancedEnd(t, brace, 600)
    const body = end < 0 ? t.slice(brace, brace + 400) : t.slice(brace, end)
    const um = rx(String.raw`\burl\s{0,3}:\s{0,3}` + PRE + S, '').exec(body)
    const url = um ? lit(um, 1) : undefined
    const parsed = url === undefined ? null : parseUrl(url, 'js', false)
    if (!parsed) return
    const mm = rx(String.raw`\b(?:method|type)\s{0,3}:\s{0,3}` + S, '').exec(body)
    addCall(ctx, out, m.index, mm ? (lit(mm, 1) ?? null) : 'GET', parsed)
  })

  if (t.includes('XMLHttpRequest')) {
    each(XHR_OPEN, t, (m) => {
      const method = lit(m, 1)
      const path = lit(m, 4)
      const parsed = path === undefined ? null : parseUrl(path, 'js', false)
      if (method && parsed && /^[A-Za-z]{3,7}$/.test(method)) addCall(ctx, out, m.index, method, parsed)
    })
  }
  if (t.includes('EventSource')) {
    each(EVENT_SOURCE, t, (m) => {
      const path = lit(m, 1)
      const parsed = path === undefined ? null : parseUrl(path, 'js', false)
      if (parsed) addCall(ctx, out, m.index, 'GET', parsed)
    })
  }

  // fastify.route({ method, url }) and hapi server.route({ method, path })
  each(ROUTE_OBJ, t, (m) => {
    const brace = m.index + m[0].length - 1
    const end = balancedEnd(t, brace, 700)
    const body = end < 0 ? t.slice(brace, brace + 400) : t.slice(brace, end)
    const pm = rx(String.raw`\b(?:url|path)\s{0,3}:\s{0,3}` + S, '').exec(body)
    const path = pm ? lit(pm, 1) : undefined
    if (path === undefined) return
    const mm = /\bmethod\s{0,3}:\s{0,3}(?:'([A-Za-z]+)'|"([A-Za-z]+)"|\[([^\]]{0,100})\])/.exec(body)
    const methods = mm ? (mm[1] ?? mm[2] ? [mm[1] ?? mm[2]] : (mm[3].match(/[A-Za-z]{3,7}/g) ?? [])) : ['ANY']
    for (const method of methods.slice(0, 7)) addRoute(ctx, out, m.index, method, path)
  })

  // router.route('/x').get(...).post(...)
  each(ROUTE_CHAIN, t, (m) => {
    const path = lit(m, 1)
    if (path === undefined) return
    let pos = m.index + m[0].length
    for (let i = 0; i < 8; i++) {
      CHAIN_VERB.lastIndex = pos
      const cm = CHAIN_VERB.exec(t)
      if (!cm) break
      addRoute(ctx, out, m.index, cm[1], path)
      const open = cm.index + cm[0].length - 1
      const close = balancedEnd(t, open, 600)
      if (close < 0) break
      pos = close
    }
  })

  nestRoutes(ctx, out)
}

/** NestJS / routing-controllers: `@Controller('users')` prefix plus `@Get(':id')` per method. */
function nestRoutes(ctx: Ctx, out: FileSignals): void {
  const t = ctx.text
  if (!t.includes('@Get') && !t.includes('@Post') && !t.includes('@Put') && !t.includes('@Patch') && !t.includes('@Delete') && !t.includes('@All')) return
  const controllers: Array<{ at: number; prefix: string }> = []
  each(
    NEST_CONTROLLER,
    t,
    (m) => {
      controllers.push({ at: m.index, prefix: lit(m, 1) ?? lit(m, 4) ?? '' })
    },
    50
  )
  each(NEST_METHOD, t, (m) => {
    const afterOpen = t.slice(m.index + m[0].length, m.index + m[0].length + 3).trimStart()
    const path = lit(m, 2)
    if (path === undefined && afterOpen[0] !== ')') return
    let prefix = ''
    let seen = false
    for (const c of controllers) {
      if (c.at < m.index) {
        prefix = c.prefix
        seen = true
      }
    }
    if (!seen && !(path ?? '').startsWith('/')) return
    addRoute(ctx, out, m.index, m[1], joinPath(prefix, path ?? ''))
  })
}

// --- file-system routes (Next.js, Nuxt, SvelteKit, Astro) -----------------------------------------------------------

const VERB_EXPORT = /\bexport\s{1,5}(?:async\s{1,5})?(?:function|const|let|var)\s{1,5}(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/g
const VERB_EXPORT_LIST = /\bexport\s{0,3}\{([^}]{0,300})\}/g

function exportedVerbs(ctx: Ctx): Array<{ method: string; offset: number }> {
  const found: Array<{ method: string; offset: number }> = []
  each(VERB_EXPORT, ctx.text, (m) => live(ctx, m.index) && found.push({ method: m[1], offset: m.index }), 20)
  each(
    VERB_EXPORT_LIST,
    ctx.text,
    (m) => {
      if (!live(ctx, m.index)) return
      for (const v of m[1].match(/\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/g) ?? []) found.push({ method: v, offset: m.index })
    },
    10
  )
  return found
}

function fsSegments(rel: string): string {
  const segs: string[] = []
  for (const raw of rel.split('/')) {
    if (!raw || (raw.startsWith('(') && raw.endsWith(')')) || raw.startsWith('@')) continue
    let s = raw
    if (/^\[\[?\.\.\.[^\]]+\]\]?$/.test(s)) s = ':' + s.replace(/[[\].]/g, '') + '*'
    else if (/^\[[^\]]+\]$/.test(s)) s = ':' + s.slice(1, -1)
    segs.push(s)
  }
  if (segs[segs.length - 1] === 'index') segs.pop()
  return '/' + segs.join('/')
}

function fileRoutes(ctx: Ctx, out: FileSignals): void {
  const p = ctx.path
  if ((ctx.lang !== 'ts' && ctx.lang !== 'js') || /\.d\.[cm]?ts$/.test(p)) return
  const emit = (method: string, path: string, offset: number | null): void => {
    const line = offset === null ? 1 : lineAt(ctx.starts, offset)
    const text = offset === null ? p : snippet(ctx, line, offset)
    if (out.routes.length < MAX_HITS) out.routes.push({ line, text, method: normMethod(method), path })
  }
  const nextApi = /(?:^|\/)pages\/api\/(.+)\.[cm]?[jt]sx?$/.exec(p)
  if (nextApi) {
    const verbs = exportedVerbs(ctx)
    const path = '/api' + fsSegments(nextApi[1]).replace(/^\/$/, '')
    if (verbs.length) for (const v of verbs) emit(v.method, path, v.offset)
    else emit('ANY', path, null)
    return
  }
  const nextApp = /(?:^|\/)app\/((?:.+\/)?)route\.[cm]?[jt]sx?$/.exec(p)
  if (nextApp) {
    for (const v of exportedVerbs(ctx)) emit(v.method, fsSegments(nextApp[1]), v.offset)
    return
  }
  const nuxt = /(?:^|\/)server\/(api|routes)\/(.+)\.[cm]?[jt]s$/.exec(p)
  if (nuxt) {
    const suffix = /\.(get|post|put|patch|delete|head|options)$/i.exec(nuxt[2])
    const rel = suffix ? nuxt[2].slice(0, nuxt[2].length - suffix[0].length) : nuxt[2]
    const base = nuxt[1] === 'api' ? '/api' : ''
    emit(suffix ? suffix[1] : 'ANY', base + fsSegments(rel).replace(/^\/$/, ''), null)
    return
  }
  const kit = /(?:^|\/)src\/routes\/((?:.+\/)?)\+server\.[jt]s$/.exec(p)
  if (kit) {
    for (const v of exportedVerbs(ctx)) emit(v.method, fsSegments(kit[1]), v.offset)
    return
  }
  const astro = /(?:^|\/)src\/pages\/(.+)\.[jt]s$/.exec(p)
  if (astro) {
    for (const v of exportedVerbs(ctx)) emit(v.method, fsSegments(astro[1]), v.offset)
  }
}

// --- Python ---------------------------------------------------------------------------------------------------------

const PY_ROUTE = rx(
  String.raw`@\s{0,3}([A-Za-z_]\w{0,40}(?:\.\w{1,40})?)\s{0,3}\.\s{0,3}(route|get|post|put|patch|delete|head|options|websocket|api_route)\s{0,3}\(\s{0,40}[rRfFuU]{0,2}` +
    S
)
const PY_ROUTER = rx(String.raw`(\w{1,40})\s{0,3}=\s{0,3}(?:fastapi\.)?APIRouter\s{0,3}\(([^)]{0,400})\)`)
const PY_BLUEPRINT = rx(String.raw`(\w{1,40})\s{0,3}=\s{0,3}(?:flask\.)?Blueprint\s{0,3}\(([^)]{0,400})\)`)
const PY_MOUNT = rx(String.raw`(?:include_router|register_blueprint)\s{0,3}\(\s{0,20}(\w{1,40})\s{0,3}(?:,[^)]{0,300}?)?(?:prefix|url_prefix)\s{0,3}=\s{0,3}` + S)
const DJANGO = rx(String.raw`(?<![\w.])(path|re_path|url)\s{0,3}\(\s{0,40}[rR]?` + S)
const STARLETTE = rx(String.raw`(?<![\w.])Route\s{0,3}\(\s{0,40}` + S + String.raw`\s{0,3},`)
const AIOHTTP = rx(String.raw`\bweb\s{0,3}\.\s{0,3}(get|post|put|patch|delete)\s{0,3}\(\s{0,20}` + S + String.raw`\s{0,3},`)
const PY_CALL = rx(
  String.raw`(?<![\w.])(requests|httpx|aiohttp|session|client|http|self\.session|self\.client|sess|async_client|http_client)\s{0,3}\.\s{0,3}` +
    String.raw`(get|post|put|patch|delete|head|options)\s{0,3}\(\s{0,80}([fF]|[rR][fF]|[fF][rR])?` +
    S
)
const PY_URLOPEN = rx(String.raw`\burlopen\s{0,3}\(\s{0,20}` + S)

function pyMethods(t: string, from: number): string[] {
  const win = t.slice(from, from + 300)
  const cut = win.search(/\)\s*\n/)
  const mm = /\bmethods\s{0,3}=\s{0,3}[[(]([^\])]{0,100})[\])]/.exec(cut < 0 ? win : win.slice(0, cut + 1))
  return mm ? (mm[1].match(/[A-Za-z]{3,7}/g) ?? []) : []
}

function pyHttp(ctx: Ctx, out: FileSignals): void {
  const t = ctx.text
  const prefixes = new Map<string, string>()
  each(PY_ROUTER, t, (m) => {
    const pm = rx(String.raw`\bprefix\s{0,3}=\s{0,3}` + S, '').exec(m[2])
    if (pm) prefixes.set(m[1], lit(pm, 1) ?? '')
  })
  each(PY_BLUEPRINT, t, (m) => {
    const pm = rx(String.raw`\burl_prefix\s{0,3}=\s{0,3}` + S, '').exec(m[2])
    if (pm) prefixes.set(m[1], lit(pm, 1) ?? '')
  })
  each(PY_MOUNT, t, (m) => {
    const mounted = lit(m, 2)
    if (mounted !== undefined) prefixes.set(m[1], joinPath(mounted, prefixes.get(m[1]) ?? ''))
  })

  each(PY_ROUTE, t, (m) => {
    const owner = m[1].slice(m[1].lastIndexOf('.') + 1)
    const verb = m[2]
    const path = lit(m, 3)
    if (path === undefined) return
    const full = prefixes.has(owner) ? joinPath(prefixes.get(owner) ?? '', path) : path
    if (verb === 'websocket') {
      const h = mk(ctx, m.index)
      if (h && full.startsWith('/')) out.socketServers.push(h)
      return
    }
    if (verb === 'route' || verb === 'api_route') {
      const methods = pyMethods(t, m.index + m[0].length)
      for (const method of methods.length ? methods : [verb === 'route' ? 'GET' : 'ANY']) addRoute(ctx, out, m.index, method, full)
    } else addRoute(ctx, out, m.index, verb, full)
  })

  if (t.includes('urlpatterns')) {
    each(DJANGO, t, (m) => {
      let path = lit(m, 2)
      if (path === undefined) return
      const rest = t.slice(m.index + m[0].length, m.index + m[0].length + 60)
      if (/^\s{0,20},\s{0,20}include\s{0,3}\(/.test(rest)) return
      path = path.replace(/^\^/, '').replace(/\$$/, '').replace(/\(\?P<\w+>[^)]{0,80}\)/g, '{}').replace(/\([^()]{0,100}\)/g, '{}')
      if (/[\\[(+]/.test(path)) return
      addRoute(ctx, out, m.index, 'ANY', '/' + path.replace(/^\/+/, ''))
    })
  }
  if (t.includes('starlette')) {
    each(STARLETTE, t, (m) => {
      const path = lit(m, 1)
      if (path === undefined) return
      const methods = pyMethods(t, m.index + m[0].length)
      for (const method of methods.length ? methods : ['GET']) addRoute(ctx, out, m.index, method, path)
    })
  }
  if (t.includes('aiohttp')) {
    each(AIOHTTP, t, (m) => {
      const path = lit(m, 2)
      if (path !== undefined) addRoute(ctx, out, m.index, m[1], path)
    })
  }

  each(PY_CALL, t, (m) => {
    const path = lit(m, 4)
    if (path === undefined) return
    const parsed = parseUrl(path, m[3] ? 'py' : 'plain', false)
    if (parsed) addCall(ctx, out, m.index, m[2], parsed)
  })
  if (t.includes('urlopen')) {
    each(PY_URLOPEN, t, (m) => {
      const path = lit(m, 1)
      const parsed = path === undefined ? null : parseUrl(path, 'plain', false)
      if (parsed) addCall(ctx, out, m.index, 'GET', parsed)
    })
  }
}

// --- Java / Kotlin --------------------------------------------------------------------------------------------------

const SPRING = rx(String.raw`@(Get|Post|Put|Delete|Patch|Request)Mapping\b`)
const REST_TEMPLATE = rx(
  String.raw`([A-Za-z_]\w{0,40})\s{0,3}\.\s{0,3}(getForObject|getForEntity|postForObject|postForEntity|postForLocation|headForHeaders|exchange|execute|put|delete)\s{0,3}\(\s{0,40}` +
    S +
    String.raw`(?:[^;]{0,150}?HttpMethod\.(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS))?`
)
const WEB_CLIENT = rx(
  String.raw`\.\s{0,3}(get|post|put|patch|delete)\s{0,3}\(\s{0,3}\)\s{0,3}\.\s{0,3}uri\s{0,3}\(\s{0,20}` + S
)
const JAVA_URI = rx(String.raw`\bURI\.create\s{0,3}\(\s{0,20}` + S)
const KTOR_ROUTE = rx(String.raw`^[ \t]{0,40}(get|post|put|delete|patch)\s{0,3}\(\s{0,20}"(/[^"\n]{0,200})"\s{0,3}\)\s{0,3}\{`, 'gm')
const KT_CALL = rx(String.raw`\b(client|httpClient|http)\s{0,3}\.\s{0,3}(get|post|put|patch|delete)\s{0,3}\(\s{0,20}` + S)

function annoArgs(t: string, from: number): string {
  let i = from
  while (i < t.length && (t[i] === ' ' || t[i] === '\t')) i++
  if (t[i] !== '(') return ''
  const end = balancedEnd(t, i, 500)
  return end < 0 ? t.slice(i + 1, i + 200) : t.slice(i + 1, end - 1)
}

function firstSpringPath(args: string): string | undefined {
  const direct = rx(String.raw`^\s{0,40}[[{]?\s{0,20}` + S, '').exec(args)
  if (direct) return lit(direct, 1)
  const named = rx(String.raw`\b(?:value|path)\s{0,5}=\s{0,5}[[{]?\s{0,20}` + S, '').exec(args)
  return named ? lit(named, 1) : undefined
}

function javaHttp(ctx: Ctx, out: FileSignals): void {
  const t = ctx.text
  if (t.includes('Mapping')) {
    const cm = /\b(?:class|interface)\s{1,5}[A-Z]\w{0,80}/.exec(t)
    const classAt = cm ? cm.index : t.length
    let prefix = ''
    each(SPRING, t, (m) => {
      const args = annoArgs(t, m.index + m[0].length)
      const path = firstSpringPath(args)
      if (m[1] === 'Request' && m.index < classAt) {
        prefix = path ?? ''
        return
      }
      let method = m[1].toUpperCase()
      if (m[1] === 'Request') {
        const rm = /RequestMethod\.(\w+)/.exec(args)
        method = rm ? rm[1] : 'ANY'
      }
      addRoute(ctx, out, m.index, method, joinPath(prefix, path ?? ''))
    })
  }
  each(REST_TEMPLATE, t, (m) => {
    if ((m[2] === 'put' || m[2] === 'delete') && !/rest|http|client|template/i.test(m[1])) return
    const path = lit(m, 3)
    const parsed = path === undefined ? null : parseUrl(path, 'plain', false)
    if (!parsed) return
    const verb = m[2]
    const method = m[6] ?? (verb.startsWith('get') ? 'GET' : verb.startsWith('post') ? 'POST' : verb === 'put' ? 'PUT' : verb === 'delete' ? 'DELETE' : verb === 'headForHeaders' ? 'HEAD' : null)
    addCall(ctx, out, m.index, method, parsed)
  })
  each(WEB_CLIENT, t, (m) => {
    const path = lit(m, 2)
    const parsed = path === undefined ? null : parseUrl(path, 'plain', false)
    if (parsed) addCall(ctx, out, m.index, m[1], parsed)
  })
  each(JAVA_URI, t, (m) => {
    const path = lit(m, 1)
    const parsed = path === undefined ? null : parseUrl(path, 'plain', false)
    if (parsed?.absolute) addCall(ctx, out, m.index, null, parsed)
  })
  if (ctx.lang === 'kt') {
    each(KTOR_ROUTE, t, (m) => addRoute(ctx, out, m.index, m[1], m[2]))
    each(KT_CALL, t, (m) => {
      const path = lit(m, 3)
      const parsed = path === undefined ? null : parseUrl(path, 'plain', false)
      if (parsed) addCall(ctx, out, m.index, m[2], parsed)
    })
  }
}

// --- C# -------------------------------------------------------------------------------------------------------------

const CS_ROUTE_ATTR = rx(String.raw`\[Route\s{0,3}\(\s{0,20}` + S)
const CS_HTTP_ATTR = rx(String.raw`\[Http(Get|Post|Put|Delete|Patch|Head|Options)\b(\s{0,3}\()?\s{0,40}(?:` + S + String.raw`)?`)
const CS_MAP = rx(String.raw`(\w{1,40})\s{0,3}\.\s{0,3}Map(Get|Post|Put|Delete|Patch)\s{0,3}\(\s{0,40}` + S)
const CS_MAP_GROUP_CHAIN = rx(
  String.raw`MapGroup\s{0,3}\(\s{0,40}` +
    S +
    String.raw`\s{0,3}\)(?:\s{0,3}\.\s{0,3}\w{1,40}\s{0,3}\([^()\n]{0,80}\)){0,3}\s{0,3}\.\s{0,3}Map(Get|Post|Put|Delete|Patch)\s{0,3}\(\s{0,40}` +
    S
)
const CS_GROUP_VAR = rx(String.raw`(\w{1,40})\s{0,3}=\s{0,3}(\w{1,40})\s{0,3}\.\s{0,3}MapGroup\s{0,3}\(\s{0,40}` + S)
const CS_FUNC_TRIGGER = rx(String.raw`\[HttpTrigger\s{0,3}\(`)
const CS_CALL = rx(
  String.raw`\.\s{0,3}(Get|Post|Put|Patch|Delete)(?:String|ByteArray|Stream|FromJson|AsJson)?Async\s{0,3}` + GENERIC + String.raw`\s{0,3}\(\s{0,40}(\$)?@?` + S
)
const CS_REQUEST_MESSAGE = rx(
  String.raw`new\s{1,5}HttpRequestMessage\s{0,3}\(\s{0,20}HttpMethod\.(Get|Post|Put|Patch|Delete|Head|Options)\s{0,3},\s{0,20}(\$)?@?` + S
)

function csHttp(ctx: Ctx, out: FileSignals): void {
  const t = ctx.text
  if (t.includes('[Http') || t.includes('[Route')) {
    const cm = /\bclass\s{1,5}([A-Za-z_]\w{0,80})/.exec(t)
    const classAt = cm ? cm.index : t.length
    const controller = cm ? cm[1].replace(/Controller$/, '').toLowerCase() : ''
    const fill = (s: string): string => s.replace(/\[controller\]/gi, controller).replace(/\[(?:action|area)\]/gi, '{}')
    let prefix = ''
    const methodRoutes: Array<{ at: number; path: string }> = []
    each(CS_ROUTE_ATTR, t, (m) => {
      const path = lit(m, 1) ?? ''
      if (m.index < classAt) prefix = path
      else methodRoutes.push({ at: m.index, path })
    })
    each(CS_HTTP_ATTR, t, (m) => {
      if (m.index < classAt) return
      const path = lit(m, 3)
      if (m[2] && path === undefined) {
        const after = t.slice(m.index + m[0].length, m.index + m[0].length + 30).trimStart()
        if (after[0] !== ')' && !/^(?:Name|Order)\s{0,3}=/.test(after)) return
      }
      let own = path ?? ''
      if (!own) {
        // a separate [Route("x")] on the same action, in the attribute group around this one
        const from = Math.max(0, t.lastIndexOf(';', m.index), t.lastIndexOf('}', m.index), m.index - 400)
        const next = t.slice(m.index).search(/\b(?:public|private|protected|internal)\b/)
        const to = m.index + (next < 0 ? 400 : Math.min(next, 400))
        const mr = methodRoutes.find((r) => r.at >= from && r.at <= to)
        if (mr) own = mr.path
      }
      if (!prefix && !own) return
      const o = fill(own)
      const path2 = o.startsWith('/') || o.startsWith('~/') ? joinPath(o.replace(/^~/, '')) : joinPath(fill(prefix), o)
      addRoute(ctx, out, m.index, m[1], path2)
    })
  }
  if (t.includes('.Map')) {
    const groups = new Map<string, string>()
    each(CS_GROUP_VAR, t, (m) => groups.set(m[1], joinPath(groups.get(m[2]) ?? '', lit(m, 3) ?? '')), 100)
    each(CS_MAP, t, (m) => {
      const path = lit(m, 3)
      if (path === undefined) return
      addRoute(ctx, out, m.index, m[2], joinPath(groups.get(m[1]) ?? '', path))
    })
    each(CS_MAP_GROUP_CHAIN, t, (m) => {
      const base = lit(m, 1)
      const path = lit(m, 5)
      if (base !== undefined && path !== undefined) addRoute(ctx, out, m.index, m[4], joinPath(base, path))
    })
    each(/\bMapHub\s{0,3}</g, t, (m) => {
      const h = mk(ctx, m.index)
      if (h) out.socketServers.push(h)
    })
  }
  if (t.includes('[HttpTrigger')) {
    each(CS_FUNC_TRIGGER, t, (m) => {
      const open = m.index + m[0].length - 1
      const end = balancedEnd(t, open, 400)
      const args = end < 0 ? t.slice(open, open + 300) : t.slice(open, end)
      const methods = (args.match(/"(get|post|put|delete|patch|head|options)"/gi) ?? []).map((x) => x.slice(1, -1))
      const rm = rx(String.raw`\bRoute\s{0,3}=\s{0,3}` + S, '').exec(args)
      let route = rm ? lit(rm, 1) : undefined
      if (route === undefined) {
        const before = t.slice(Math.max(0, m.index - 300), m.index)
        const fm = /\[Function(?:Name)?\s{0,3}\(\s{0,20}"([^"\n]{1,80})"\s{0,3}\)\]/.exec(before)
        route = fm ? fm[1] : undefined
      }
      if (route === undefined) return
      for (const method of methods.length ? methods : ['ANY']) addRoute(ctx, out, m.index, method, joinPath('api', route))
    })
  }
  each(CS_CALL, t, (m) => {
    const path = lit(m, 3)
    const parsed = path === undefined ? null : parseUrl(path, m[2] ? 'cs' : 'plain', false)
    if (parsed) addCall(ctx, out, m.index, m[1], parsed)
  })
  each(CS_REQUEST_MESSAGE, t, (m) => {
    const path = lit(m, 3)
    const parsed = path === undefined ? null : parseUrl(path, m[2] ? 'cs' : 'plain', false)
    if (parsed) addCall(ctx, out, m.index, m[1], parsed)
  })
}

// --- Go -------------------------------------------------------------------------------------------------------------

const GO_HANDLE = rx(String.raw`\b(\w{1,40}(?:\.\w{1,40})?)\s{0,3}\.\s{0,3}(HandleFunc|Handle)\s{0,3}\(\s{0,20}` + GS)
const GO_VERB = rx(
  String.raw`\b(\w{1,40})\s{0,3}\.\s{0,3}(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|Any|ANY|Get|Post|Put|Patch|Delete|Head|Options)\s{0,3}\(\s{0,20}"(/[^"\n]{0,200})"\s{0,3},`
)
const GO_GROUP = rx(String.raw`(\w{1,40})\s{0,3}:?=\s{0,3}(\w{1,40})\s{0,3}\.\s{0,3}(?:Group|PathPrefix)\s{0,3}\(\s{0,20}"(/[^"\n]{0,200})"`)
const GO_CALL = rx(String.raw`\b(http|client|httpClient|resty|hc|cli)\s{0,3}\.\s{0,3}(Get|Post|Head|PostForm)\s{0,3}\(\s{0,20}(?:fmt\.Sprintf\(\s{0,10})?` + GS)
const GO_RESTY = rx(String.raw`\.R\(\)\s{0,3}\.\s{0,3}(Get|Post|Put|Patch|Delete)\s{0,3}\(\s{0,20}(?:fmt\.Sprintf\(\s{0,10})?` + GS)
const GO_NEW_REQUEST = rx(
  String.raw`\bhttp\.NewRequest(?:WithContext)?\s{0,3}\(\s{0,20}(?:[A-Za-z_][\w.]{0,40}\s{0,3},\s{0,3})?(?:"([A-Z]{3,7})"|http\.Method(\w{3,7}))\s{0,3},\s{0,20}(?:fmt\.Sprintf\(\s{0,10})?` + GS
)
const GO_NOT_ROUTER = /^(?:http|client|httpclient|resty|hc|cli|req|res)$/i

function goHttp(ctx: Ctx, out: FileSignals): void {
  const t = ctx.text
  const groups = new Map<string, string>()
  each(GO_GROUP, t, (m) => groups.set(m[1], joinPath(groups.get(m[2]) ?? '', m[3])), 100)
  each(GO_HANDLE, t, (m) => {
    const raw = m[3] ?? m[4]
    if (raw === undefined) return
    const pm = /^([A-Z]{3,7})\s+(\/.*)$/.exec(raw)
    if (pm) addRoute(ctx, out, m.index, pm[1], pm[2])
    else if (raw.startsWith('/')) addRoute(ctx, out, m.index, 'ANY', raw)
  })
  each(GO_VERB, t, (m) => {
    if (GO_NOT_ROUTER.test(m[1])) return
    const method = m[2].toLowerCase() === 'any' ? 'ANY' : m[2]
    addRoute(ctx, out, m.index, method, joinPath(groups.get(m[1]) ?? '', m[3]))
  })
  each(GO_CALL, t, (m) => {
    const path = m[3] ?? m[4]
    const parsed = path === undefined ? null : parseUrl(path, 'go', false)
    if (parsed) addCall(ctx, out, m.index, m[2] === 'PostForm' ? 'POST' : m[2], parsed)
  })
  each(GO_RESTY, t, (m) => {
    const path = m[2] ?? m[3]
    const parsed = path === undefined ? null : parseUrl(path, 'go', false)
    if (parsed) addCall(ctx, out, m.index, m[1], parsed)
  })
  each(GO_NEW_REQUEST, t, (m) => {
    const path = m[3] ?? m[4]
    const parsed = path === undefined ? null : parseUrl(path, 'go', false)
    if (parsed) addCall(ctx, out, m.index, m[1] ?? m[2], parsed)
  })
}

// --- Ruby, PHP, Rust ------------------------------------------------------------------------------------------------

interface Frame {
  prefix: string
  resources: boolean
}

function railsRoutes(ctx: Ctx, out: FileSignals): void {
  const stack: Frame[] = []
  const total = Math.min(ctx.starts.length, 20000)
  for (let i = 0; i < total; i++) {
    const s = ctx.starts[i]
    const e = i + 1 < ctx.starts.length ? ctx.starts[i + 1] - 1 : ctx.text.length
    const line = ctx.text.slice(s, Math.min(e, s + 400)).trim()
    if (!line || line.startsWith('#')) continue
    if (/^end\b/.test(line)) {
      stack.pop()
      continue
    }
    const inResources = stack.some((f) => f.resources)
    const prefix = joinPath(...stack.map((f) => f.prefix))
    const opensBlock = /\bdo(?:\s{0,3}\|[^|]{0,60}\|)?$/.test(line)
    const emit = (method: string, path: string): void => {
      if (out.routes.length < MAX_HITS) out.routes.push({ line: i + 1, text: line.slice(0, LIMITS.maxEvidenceChars), method, path })
    }
    const rm = /^resources?\s{1,5}((?::\w{1,60}\s{0,3},?\s{0,3}){1,8})/.exec(line)
    if (rm) {
      if (!inResources) for (const name of rm[1].match(/:(\w+)/g) ?? []) emit('ANY', joinPath(prefix, name.slice(1)))
      if (opensBlock) stack.push({ prefix: '', resources: true })
      continue
    }
    if (opensBlock) {
      const ns = /^namespace\s{1,5}:(\w+)/.exec(line)
      const sc = /^scope\s{1,5}(?:\(?\s{0,3}path:\s{0,3})?\(?\s{0,3}['"]([^'"]{1,100})['"]/.exec(line)
      stack.push({ prefix: ns ? ns[1] : sc ? sc[1] : '', resources: /^(?:member|collection)\b/.test(line) })
      continue
    }
    if (/^(?:if|unless|case|begin|while|until|for|def|class|module)\b/.test(line) && !/\bend$/.test(line)) {
      stack.push({ prefix: '', resources: false })
      continue
    }
    if (inResources) continue
    const root = /^root\b/.test(line)
    if (root) {
      emit('GET', joinPath(prefix))
      continue
    }
    const vm = /^(get|post|put|patch|delete|match)\s{1,5}(?:['"]([^'"]{1,200})['"]|:(\w{1,80}))/.exec(line)
    if (vm) emit(vm[1] === 'match' ? 'ANY' : vm[1].toUpperCase(), joinPath(prefix, vm[2] ?? vm[3]))
  }
}

const SINATRA = rx(String.raw`^[ \t]{0,20}(get|post|put|patch|delete)\s{1,5}['"](/[^'"\n]{0,200})['"]\s{0,5}(?:do\b|\{)`, 'gm')
const LARAVEL = rx(String.raw`Route::(get|post|put|patch|delete|any|options)\s{0,3}\(\s{0,20}` + S)
const LARAVEL_RESOURCE = rx(String.raw`Route::(?:api)?[rR]esource\s{0,3}\(\s{0,20}` + S)
const SLIM = rx(String.raw`\$\w{1,30}\s{0,3}->\s{0,3}(get|post|put|patch|delete|any)\s{0,3}\(\s{0,20}` + S + String.raw`\s{0,3},`)
const RUST_ATTR = rx(String.raw`#\[(get|post|put|patch|delete|head|options)\s{0,3}\(\s{0,20}"([^"\n]{0,200})"`)
const AXUM = rx(String.raw`\.route\s{0,3}\(\s{0,20}"(/[^"\n]{0,200})"\s{0,3},\s{0,20}(get|post|put|patch|delete|any|head|options)\s{0,3}\(`)

function otherRoutes(ctx: Ctx, out: FileSignals): void {
  const t = ctx.text
  if (ctx.lang === 'rb') {
    if (/(?:^|\/)routes\.rb$/.test(ctx.path)) railsRoutes(ctx, out)
    else each(SINATRA, t, (m) => addRoute(ctx, out, m.index, m[1], m[2]))
  } else if (ctx.lang === 'php') {
    const base = /(?:^|\/)routes\/api\.php$/.test(ctx.path) ? 'api' : ''
    if (t.includes('Route::')) {
      each(LARAVEL, t, (m) => {
        const path = lit(m, 2)
        if (path !== undefined) addRoute(ctx, out, m.index, m[1], joinPath(base, path))
      })
      each(LARAVEL_RESOURCE, t, (m) => {
        const path = lit(m, 1)
        if (path !== undefined) addRoute(ctx, out, m.index, 'ANY', joinPath(base, path))
      })
    }
    each(SLIM, t, (m) => {
      const path = lit(m, 2)
      if (path !== undefined) addRoute(ctx, out, m.index, m[1], path)
    })
  } else if (ctx.lang === 'rs') {
    each(RUST_ATTR, t, (m) => addRoute(ctx, out, m.index, m[1], m[2]))
    each(AXUM, t, (m) => addRoute(ctx, out, m.index, m[2], m[1]))
  }
}

// --- IPC ------------------------------------------------------------------------------------------------------------

const IDENT = String.raw`[A-Za-z_$][\w$]{0,60}(?:\.[A-Za-z_$][\w$]{0,60}){0,3}`
const IPC_DIRECT = rx(
  String.raw`(?<![\w$])(ipcMain|ipcRenderer)\s{0,5}\.\s{0,5}(handleOnce|handle|on|once|addListener|invoke|sendSync|sendToHost|send|postMessage)\s{0,5}\(\s{0,40}(?:(${IDENT})|` +
    S +
    String.raw`)`
)
const IPC_SENDER = rx(
  String.raw`\b(?:webContents|sender)\s{0,5}\.\s{0,5}(?:send|postMessage)\s{0,5}\(\s{0,40}(?:(${IDENT})|` + S + String.raw`)`
)
const IPC_REPLY = rx(String.raw`(?<![\w$])event\s{0,3}\.\s{0,3}reply\s{0,3}\(\s{0,40}(?:(${IDENT})|` + S + String.raw`)`)
const IPC_WRAPPER = rx(
  String.raw`(?<![\w$.])(${IDENT})\s{0,5}` + GENERIC + String.raw`\(\s{0,40}(${IDENT})\s{0,5}[,)]`
)
const TAURI_INVOKE = rx(String.raw`(?<![\w$.])((?:[A-Za-z_$][\w$]{0,30}\.){0,4})invoke\s{0,5}` + GENERIC + String.raw`\s{0,5}\(\s{0,40}` + S)
const TAURI_COMMAND = rx(
  String.raw`#\[tauri::command[^\]\n]{0,100}\]\s{0,20}(?:#\[[^\]\n]{0,100}\]\s{0,20}){0,3}(?:pub(?:\([a-z]{1,10}\))?\s{1,5})?(?:async\s{1,5})?fn\s{1,5}(\w{1,80})`
)
const EXPOSE = rx(String.raw`contextBridge\s{0,3}\.\s{0,3}exposeInMainWorld\s{0,3}\(\s{0,20}` + S)

function resolveChannel(expr: string, consts: ConstTable): string | null {
  const hit = consts.get(expr)
  if (hit !== undefined) return hit
  return expr.includes('.') ? '$' + expr : null
}

function ipc(ctx: Ctx, out: FileSignals, consts: ConstTable): void {
  const t = ctx.text
  const seen = new Set<string>()
  const add = (list: ChannelHit[], offset: number, channel: string): void => {
    if (list.length >= MAX_HITS || channel.length > 200 || !channel) return
    const h = mk(ctx, offset)
    if (!h) return
    const key = `${h.line}|${channel}`
    if (seen.has(key)) return
    seen.add(key)
    list.push({ ...h, channel })
  }
  const arg = (m: RegExpExecArray, ident: number): string | null => {
    const id = m[ident]
    if (id !== undefined) return resolveChannel(id, consts)
    const s = lit(m, ident + 1)
    return s === undefined || s.includes('${') ? null : s
  }

  const mentionsRenderer = /\bipcRenderer\b/.test(t)
  const mentionsMain = /\bipcMain\b/.test(t)
  if (mentionsRenderer || mentionsMain || t.includes('webContents') || t.includes('sender')) {
    each(IPC_DIRECT, t, (m) => {
      const ch = arg(m, 3)
      if (ch === null) return
      const verb = m[2]
      const receiver = verb === 'on' || verb === 'once' || verb === 'addListener' || verb === 'handle' || verb === 'handleOnce'
      add(receiver ? out.ipcHandlers : out.ipcCalls, m.index, ch)
    })
    each(IPC_SENDER, t, (m) => {
      const ch = arg(m, 1)
      if (ch !== null) add(out.ipcCalls, m.index, ch)
    })
    if (mentionsMain) {
      each(IPC_REPLY, t, (m) => {
        const ch = arg(m, 1)
        if (ch !== null) add(out.ipcCalls, m.index, ch)
      })
    }
  }

  // Local wrappers: `call(CHANNELS.x)` in a preload, `handle(CHANNELS.x, ...)` in the main process.
  if ((mentionsRenderer !== mentionsMain) && consts.size > 0) {
    const target = mentionsRenderer ? out.ipcCalls : out.ipcHandlers
    each(IPC_WRAPPER, t, (m) => {
      const callee = m[1]
      if (/^(?:ipcMain|ipcRenderer)\./.test(callee) || /\.(?:send|postMessage|reply|invoke|handle|handleOnce|on|once|sendSync|sendToHost|addListener)$/.test(callee)) return
      const value = consts.get(m[2])
      if (value !== undefined) add(target, m.index, value)
    })
  }

  if (t.includes('@tauri-apps/api') || t.includes('__TAURI__')) {
    each(TAURI_INVOKE, t, (m) => {
      const chain = m[1]
      if (chain && !/(?:^|\.)(?:core|tauri|__TAURI__)\./.test(chain)) return
      const cmd = lit(m, 2)
      if (cmd !== undefined && /^\w{1,80}$/.test(cmd)) add(out.ipcCalls, m.index, 'tauri:' + cmd)
    })
  }
  if (ctx.lang === 'rs' && t.includes('tauri::command')) {
    each(TAURI_COMMAND, t, (m) => {
      const fnOffset = m.index + m[0].length - m[1].length
      add(out.ipcHandlers, fnOffset, 'tauri:' + m[1])
    })
  }
}

function exposes(ctx: Ctx, out: FileSignals): void {
  if (!ctx.text.includes('exposeInMainWorld')) return
  each(EXPOSE, ctx.text, (m) => {
    const name = lit(m, 1)
    const h = name ? mk(ctx, m.index) : null
    if (name && h) out.exposes.push({ ...h, name })
  })
}

// --- window globals -------------------------------------------------------------------------------------------------

const STANDARD_GLOBALS = new Set(
  (
    'document location localStorage sessionStorage navigator history screen matchMedia addEventListener removeEventListener requestAnimationFrame ' +
    'cancelAnimationFrame setTimeout clearTimeout setInterval clearInterval innerWidth innerHeight devicePixelRatio getComputedStyle performance console ' +
    'fetch open close alert confirm prompt scrollTo scrollY scrollX crypto indexedDB postMessage dispatchEvent parent top self frames name status opener ' +
    'origin isSecureContext atob btoa queueMicrotask structuredClone requestIdleCallback URL Blob ResizeObserver MutationObserver IntersectionObserver ' +
    'WebSocket Worker Image Audio HTMLElement CustomEvent Event process __dirname dataLayer gtag ga __REDUX_DEVTOOLS_EXTENSION__ ' +
    'Promise Array Object Map Set Date Math JSON Number String Boolean Symbol Error RegExp Intl Reflect Proxy WeakMap WeakSet BigInt ArrayBuffer ' +
    'Uint8Array TextEncoder TextDecoder URLSearchParams FormData Headers Request Response AbortController EventSource Notification File FileReader ' +
    'FileList DOMParser XMLHttpRequest chrome webkit visualViewport getSelection speechSynthesis caches customElements cancelIdleCallback ' +
    'pageXOffset pageYOffset outerWidth outerHeight screenX screenY scrollBy scroll stop print focus blur find length closed window globalThis ' +
    'parseInt parseFloat isNaN isFinite encodeURIComponent decodeURIComponent encodeURI decodeURI setImmediate clearImmediate require module exports ' +
    'Buffer global location_ trustedTypes navigation requestAnimationFrame_ reportError'
  ).split(' ')
)

const WINDOW_PROP = rx(String.raw`(?<![\w$.])(?:window|globalThis)\s{0,3}(?:\?\.|\.)\s{0,3}([A-Za-z_$][\w$]{0,60})`)
const WINDOW_CAST = rx(
  String.raw`\(\s{0,3}(?:window|globalThis)\s{1,3}as\s{1,3}[^()\n]{1,80}\)\s{0,3}(?:\?\.|\.)\s{0,3}([A-Za-z_$][\w$]{0,60})`
)
const WINDOW_INDEX = rx(String.raw`(?<![\w$.])(?:window|globalThis)\s{0,3}\[\s{0,3}` + S + String.raw`\s{0,3}\]`)

function globalUses(ctx: Ctx, out: FileSignals): void {
  const t = ctx.text
  if (!t.includes('window') && !t.includes('globalThis')) return
  const perName = new Map<string, number>()
  const add = (m: RegExpExecArray, name: string): void => {
    if (!name || name === '$' || STANDARD_GLOBALS.has(name) || /^on[a-z]/.test(name) || out.globalUses.length >= 200) return
    const n = perName.get(name) ?? 0
    if (n >= 5) return
    const after = t.slice(m.index + m[0].length, m.index + m[0].length + 8)
    if (/^\s{0,3}(?:\?\?|\|\||&&)?=(?![=>])/.test(after)) return
    const h = mk(ctx, m.index)
    if (!h) return
    perName.set(name, n + 1)
    out.globalUses.push({ ...h, name })
  }
  each(WINDOW_PROP, t, (m) => add(m, m[1]))
  each(WINDOW_CAST, t, (m) => add(m, m[1]))
  each(WINDOW_INDEX, t, (m) => add(m, lit(m, 1) ?? ''))
}

// --- sockets --------------------------------------------------------------------------------------------------------

const SOCKET_SERVER = [
  rx(String.raw`new\s{1,5}(?:WebSocketServer|WebSocket\.Server|WebSocket\.WebSocketServer)\s{0,3}\(`),
  rx(String.raw`(?<![\w$.])io\s{0,3}\.\s{0,3}on\s{0,3}\(\s{0,10}['"]connection['"]`),
  rx(String.raw`\b(?:SocketIO|socketio\.(?:Async)?Server)\s{0,3}\(`),
  rx(String.raw`\bwebsockets\.(?:serve|asyncio\.server\.serve)\s{0,3}\(`),
  rx(String.raw`@WebSocketGateway\b|@ServerEndpoint\b|\bUseWebSockets\s{0,3}\(|\bwebsocket\.Upgrader\b|\bclass\s{1,5}\w{1,60}\s{0,3}:\s{0,3}(?:\w{1,40}\.)?Hub\b`)
]
const SOCKET_CLIENT = [
  rx(String.raw`new\s{1,5}WebSocket\s{0,3}\(`),
  rx(String.raw`new\s{1,5}(?:signalR\.)?HubConnectionBuilder\b|new\s{1,5}ClientWebSocket\b`),
  rx(String.raw`\bwebsockets\.connect\s{0,3}\(|\bsocketio\.(?:Async)?Client\b|\bwebsocket\.(?:Dial|DefaultDialer)\b`)
]
const IO_CLIENT = rx(String.raw`(?<![\w$.])io\s{0,3}(?:\.connect\s{0,3})?\(\s{0,10}(?:['"\x60]|[A-Za-z_$])`)
const SOCKETIO_SERVER = rx(String.raw`new\s{1,5}Server\s{0,3}\(`)

function sockets(ctx: Ctx, out: FileSignals): void {
  const t = ctx.text
  const push = (list: Hit[], m: RegExpExecArray): void => {
    if (list.length >= 50) return
    const h = mk(ctx, m.index)
    if (h) list.push(h)
  }
  for (const re of SOCKET_SERVER) each(re, t, (m) => push(out.socketServers, m), 20)
  if (t.includes('socket.io') && !t.includes('socket.io-client')) each(SOCKETIO_SERVER, t, (m) => push(out.socketServers, m), 20)
  for (const re of SOCKET_CLIENT) each(re, t, (m) => push(out.socketClients, m), 20)
  if (t.includes('socket.io-client')) each(IO_CLIENT, t, (m) => push(out.socketClients, m), 20)
}

// --- environment variables ------------------------------------------------------------------------------------------

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,79}$/
const ENV_PATTERNS: Record<string, RegExp[]> = {
  js: [
    rx(String.raw`process\.env\.([A-Za-z_]\w{0,79})`),
    rx(String.raw`process\.env\s{0,3}\[\s{0,3}` + S + String.raw`\s{0,3}\]`),
    rx(String.raw`import\.meta\.env\.([A-Za-z_]\w{0,79})`),
    rx(String.raw`Deno\.env\.get\s{0,3}\(\s{0,10}` + S)
  ],
  py: [
    rx(String.raw`\benviron\s{0,3}\[\s{0,3}` + S + String.raw`\s{0,3}\]`),
    rx(String.raw`\benviron\.(?:get|setdefault|pop)\s{0,3}\(\s{0,10}` + S),
    rx(String.raw`\bos\.getenv\s{0,3}\(\s{0,10}` + S)
  ],
  go: [rx(String.raw`\bos\.(?:Getenv|LookupEnv)\s{0,3}\(\s{0,10}"([^"\n]{1,80})"`)],
  cs: [rx(String.raw`Environment\.GetEnvironmentVariable\s{0,3}\(\s{0,10}"([^"\n]{1,80})"`)],
  java: [rx(String.raw`System\.getenv\s{0,3}\(\s{0,10}"([^"\n]{1,80})"`)],
  rs: [rx(String.raw`\benv::var(?:_os)?\s{0,3}\(\s{0,10}"([^"\n]{1,80})"`)],
  rb: [rx(String.raw`\bENV\s{0,3}\[\s{0,3}` + S + String.raw`\s{0,3}\]`), rx(String.raw`\bENV\.fetch\s{0,3}\(\s{0,10}` + S)],
  php: [
    rx(String.raw`(?<![\w$>:.])getenv\s{0,3}\(\s{0,10}` + S),
    rx(String.raw`\$_ENV\s{0,3}\[\s{0,3}` + S + String.raw`\s{0,3}\]`),
    rx(String.raw`(?<![\w$>:.])env\s{0,3}\(\s{0,10}` + S)
  ]
}
const ENV_DESTRUCTURE = rx(String.raw`(?:const|let|var)\s{0,3}\{([^}]{1,400})\}\s{0,3}=\s{0,3}(?:process|import\.meta)\.env\b`)

function envNames(ctx: Ctx, out: FileSignals): void {
  const t = ctx.text
  if (!/env|ENV|Env/.test(t)) return
  const names = new Set<string>()
  const add = (n: string | undefined): void => {
    if (n && ENV_NAME.test(n) && names.size < MAX_ENV) names.add(n)
  }
  const key = JS_LANGS.has(ctx.lang) ? 'js' : ctx.lang === 'kt' ? 'java' : ctx.lang
  for (const re of ENV_PATTERNS[key] ?? []) {
    each(re, t, (m) => {
      if (!live(ctx, m.index)) return
      const hasQuoted = m.length > 3
      add(hasQuoted ? lit(m, 1) : m[1])
    }, 200)
  }
  if (key === 'js') {
    each(ENV_DESTRUCTURE, t, (m) => {
      if (!live(ctx, m.index)) return
      for (const part of m[1].split(',')) add(part.trim().split(/[:=\s]/)[0])
    }, 20)
  }
  out.env = [...names]
}

// --- imports, runtime evidence and UI --------------------------------------------------------------------------------

interface Imp {
  spec: string
  clause: string
}

const IMPORT_RE = rx(
  String.raw`\bimport\s{1,10}(type\s{1,10})?(?:([\w$*{][^'"\x60;]{0,300}?)\s{1,10}from\s{1,10})?(['"])([^'"\n]{1,200})\3` +
    String.raw`|\brequire\s{0,3}\(\s{0,10}(['"])([^'"\n]{1,200})\5\s{0,10}\)` +
    String.raw`|\bimport\s{0,3}\(\s{0,10}(['"])([^'"\n]{1,200})\7\s{0,10}\)`
)

function allTypeSpecifiers(clause: string): boolean {
  const c = clause.trim()
  if (!c.startsWith('{') || !c.endsWith('}')) return false
  const parts = c.slice(1, -1).split(',').map((s) => s.trim()).filter(Boolean)
  return parts.length > 0 && parts.every((p) => p.startsWith('type '))
}

function scanImports(ctx: Ctx): Imp[] {
  const list: Imp[] = []
  const text = ctx.text
  if (!text.includes('import') && !text.includes('require')) return list
  each(
    IMPORT_RE,
    text,
    (m) => {
      if (m[1]) return
      const clause = m[2] ?? ''
      if (clause && allTypeSpecifiers(clause)) return
      const spec = m[4] ?? m[6] ?? m[8]
      if (spec && live(ctx, m.index)) list.push({ spec, clause })
    },
    400
  )
  return list
}

/** True when `token` occurs as code (not in a comment or string) somewhere in the file; only the first few occurrences are judged. */
function hasToken(ctx: Ctx, token: string): boolean {
  let at = ctx.text.indexOf(token)
  for (let tries = 0; at >= 0 && tries < 12; tries++) {
    if (live(ctx, at)) return true
    at = ctx.text.indexOf(token, at + token.length)
  }
  return false
}

function pkgRoot(spec: string): string {
  const s = spec.startsWith('node:') ? spec.slice(5) : spec
  const parts = s.split('/')
  return s.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
}

const BROWSER_PKGS = new Set([
  'react', 'react-dom', 'vue', 'svelte', 'solid-js', 'preact', 'lit', 'lit-html', 'three', 'd3', '@react-three/fiber', '@react-three/drei',
  '@angular/core', '@angular/common', '@angular/platform-browser'
])
const UI_PKGS = new Set(['react', 'react-dom', 'preact', 'solid-js', 'vue', 'svelte', 'lit', 'lit-html', '@angular/core', '@angular/common'])
const NODE_BUILTINS = new Set([
  'fs', 'path', 'os', 'child_process', 'worker_threads', 'crypto', 'http', 'https', 'http2', 'net', 'zlib', 'stream', 'url', 'util', 'events',
  'buffer', 'readline', 'tls', 'dns', 'cluster', 'vm', 'assert', 'perf_hooks', 'module', 'timers', 'process', 'string_decoder', 'querystring',
  'v8', 'tty', 'dgram', 'inspector', 'async_hooks', 'diagnostics_channel'
])
const NODE_SERVER_PKGS = new Set(['express', 'fastify', 'koa', 'ws', 'socket.io', 'restify', '@hapi/hapi', 'hono'])
const DOM_TOKENS = [
  'document.getElementById', 'document.querySelector', 'document.createElement', 'window.addEventListener', 'localStorage', 'sessionStorage',
  'navigator.', 'window.matchMedia', 'requestAnimationFrame'
]
const NODE_TOKENS = ['process.argv', 'process.cwd()', 'process.exit', '__dirname', '__filename']
const JSX_RE = /<[A-Z][\w.]{0,40}[\s>/]|<\/[A-Za-z][\w.]{0,40}>|\/>/
const DOCUMENT_UI = rx(String.raw`\bdocument\.(?:getElementById|querySelector|querySelectorAll|createElement|body|addEventListener|title|head)\b`)
const ELECTRON_MAIN_USE = /\b(?:app|BrowserWindow|ipcMain|dialog|session|Menu)\b/
const NON_JS_SERVER: Record<string, RegExp> = {
  py: /\b(?:flask|fastapi|django|aiohttp|starlette|tornado|sanic|uvicorn)\b/,
  go: /net\/http|gin-gonic|labstack\/echo|gofiber|go-chi/,
  cs: /Microsoft\.AspNetCore|WebApplication|Microsoft\.Azure\.Functions/,
  java: /org\.springframework|javax\.servlet|jakarta\.servlet|io\.micronaut/,
  kt: /org\.springframework|io\.ktor|io\.micronaut/,
  rs: /actix_web|axum|rocket|warp/,
  rb: /\b(?:rails|sinatra|ActionController)\b/,
  php: /Illuminate|Symfony/
}

function runtimeAndUi(ctx: Ctx, out: FileSignals): void {
  const t = ctx.text
  if (!JS_LANGS.has(ctx.lang)) {
    const fw = NON_JS_SERVER[ctx.lang]
    if ((fw && fw.test(t)) || out.routes.length > 0) out.runtime.node = 1
    return
  }
  const imports = scanImports(ctx)
  let browser = 0
  let node = 0
  let ui = ctx.lang === 'vue' || ctx.lang === 'svelte'
  if (ui) browser += 2
  for (const imp of imports) {
    const root = pkgRoot(imp.spec)
    if (BROWSER_PKGS.has(root)) browser++
    if (UI_PKGS.has(root)) ui = true
    if (imp.spec.startsWith('node:') || NODE_BUILTINS.has(root)) node++
    else if (NODE_SERVER_PKGS.has(root) || root.startsWith('@nestjs/')) node++
    else if (root === 'electron' && ELECTRON_MAIN_USE.test(imp.clause)) node++
  }
  for (const tok of DOM_TOKENS) if (hasToken(ctx, tok)) browser++
  for (const tok of NODE_TOKENS) if (hasToken(ctx, tok)) node++
  const jsx = (ctx.ext === 'tsx' || ctx.ext === 'jsx') && JSX_RE.test(t)
  if (jsx) {
    browser += 2
    ui = true
  }
  if (!ui && /@Component\s{0,3}\(/.test(t) && imports.some((i) => i.spec.startsWith('@angular/'))) ui = true
  if (!ui) each(DOCUMENT_UI, t, (m) => void (ui = ui || live(ctx, m.index)), 12)
  out.runtime.browser = browser
  out.runtime.node = node
  out.ui = ui
}

// --- public: per-file signals ---------------------------------------------------------------------------------------

function dedupe<T extends Hit>(list: T[], key: (h: T) => string): T[] {
  const seen = new Set<string>()
  const result: T[] = []
  for (const h of list) {
    const k = key(h)
    if (seen.has(k)) continue
    seen.add(k)
    result.push(h)
  }
  return result.sort((a, b) => a.line - b.line)
}

export function detectSignals(path: string, lang: string, text: string, consts: ConstTable): FileSignals {
  const out = emptySignals()
  if (!CODE_LANGS.has(lang) || !text) return out
  const body = text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text
  const ctx: Ctx = { path, lang, ext: extname(path), text: body, raw: body, starts: lineStarts(body) }
  if (lang === 'ts' || lang === 'js') guard(() => (ctx.text = maskTemplates(body)))

  guard(() => {
    if (JS_LANGS.has(lang)) jsHttp(ctx, out)
    else if (lang === 'py') pyHttp(ctx, out)
    else if (lang === 'java' || lang === 'kt') javaHttp(ctx, out)
    else if (lang === 'cs') csHttp(ctx, out)
    else if (lang === 'go') goHttp(ctx, out)
  })
  guard(() => fileRoutes(ctx, out))
  guard(() => otherRoutes(ctx, out))
  if (JS_LANGS.has(lang) || lang === 'rs') guard(() => ipc(ctx, out, consts))
  if (JS_LANGS.has(lang)) {
    guard(() => exposes(ctx, out))
    guard(() => globalUses(ctx, out))
  }
  guard(() => sockets(ctx, out))
  guard(() => envNames(ctx, out))
  guard(() => runtimeAndUi(ctx, out))

  out.routes = dedupe(out.routes, (h) => `${h.line}|${h.method}|${h.path}`)
  out.httpCalls = dedupe(out.httpCalls, (h) => `${h.line}|${h.method}|${h.url}`)
  out.ipcHandlers = dedupe(out.ipcHandlers, (h) => `${h.line}|${h.channel}`)
  out.ipcCalls = dedupe(out.ipcCalls, (h) => `${h.line}|${h.channel}`)
  out.socketServers = dedupe(out.socketServers, (h) => String(h.line))
  out.socketClients = dedupe(out.socketClients, (h) => String(h.line))
  return out
}

// --- public: constant table -----------------------------------------------------------------------------------------

const CHANNELISH = /channel|ipc|event|topic|msg|message|route|api|endpoint|command|signal/i
const STRICT_CHANNEL = /^[A-Za-z][\w-]*(?:[:/.][\w-]+)+$/
const COLON_CHANNEL = /^[A-Za-z][\w-]*(?::[\w.-]+)+$/
const LOOSE_CHANNEL = /^[\w@./:#-]{1,120}$/
const OBJECT_DECL = rx(
  String.raw`\b(?:const|let|var)\s{1,5}([A-Za-z_$][\w$]{0,60})\s{0,5}(?::\s{0,5}[^=\n]{1,80}?)?=\s{0,5}(?:Object\.freeze\s{0,5}\(\s{0,5})?\{`
)
const ENUM_DECL = rx(String.raw`\benum\s{1,5}([A-Za-z_$][\w$]{0,60})\s{0,5}\{`)
const BARE_CONST = rx(
  String.raw`^[ \t]{0,8}(?:export\s{1,5})?const\s{1,5}([A-Za-z_$][\w$]{0,60})\s{0,5}(?::\s{0,5}[^=\n]{1,40})?=\s{0,5}` + S + String.raw`\s{0,5}(?:as\s{1,5}const)?\s{0,5}[;\n]`,
  'gm'
)
const MEMBER = rx(String.raw`(?:^|[,{\s])(?:([A-Za-z_$][\w$]{0,60})|'([^'\n]{1,60})'|"([^"\n]{1,60})")\s{0,5}:\s{0,5}` + S)
const ENUM_MEMBER = rx(String.raw`([A-Za-z_$][\w$]{0,60})\s{0,5}=\s{0,5}` + S)

/** Body of an object literal that holds no nested objects or arrays, or null. */
function flatBody(t: string, open: number): string | null {
  const end = Math.min(t.length, open + 8000)
  for (let i = open + 1; i < end; i++) {
    const c = t.charCodeAt(i)
    if (c === 39 || c === 34 || c === 96) {
      const q = c
      i++
      while (i < end) {
        const d = t.charCodeAt(i)
        if (d === 92) i++
        else if (d === q) break
        else if (d === 10 && q !== 96) break
        i++
      }
    } else if (c === 47 && t.charCodeAt(i + 1) === 47) {
      while (i < end && t.charCodeAt(i) !== 10) i++
    } else if (c === 47 && t.charCodeAt(i + 1) === 42) {
      const close = t.indexOf('*/', i + 2)
      if (close < 0) return null
      i = close + 1
    } else if (c === 123 || c === 91) return null
    else if (c === 125) return t.slice(open + 1, i)
  }
  return null
}

/**
 * String constants that name channels, keyed the way code refers to them (`CHANNELS.listSessions`, `Channel.A`, `PING`).
 * A key defined with different values in different files is dropped as ambiguous.
 */
export function collectConstants(files: readonly InputFile[]): ConstTable {
  const table = new Map<string, string>()
  const ambiguous = new Set<string>()
  const put = (key: string, value: string): void => {
    if (ambiguous.has(key)) return
    const prev = table.get(key)
    if (prev !== undefined && prev !== value) {
      table.delete(key)
      ambiguous.add(key)
      return
    }
    table.set(key, value)
  }
  for (const f of files) {
    if (f.text === null) continue
    const lang = langOf(f.path)
    if (lang !== 'ts' && lang !== 'js') continue
    const raw = f.text.length > MAX_TEXT ? f.text.slice(0, MAX_TEXT) : f.text
    const t = maskTemplates(raw)
    const view: Ctx = { path: f.path, lang, ext: '', text: t, raw, starts: lineStarts(raw) }
    guard(() => {
      each(
        OBJECT_DECL,
        t,
        (m) => {
          if (!live(view, m.index)) return
          const body = flatBody(t, m.index + m[0].length - 1)
          if (body === null) return
          const channelish = CHANNELISH.test(m[1])
          const memberRe = new RegExp(MEMBER.source, 'g')
          each(
            memberRe,
            body,
            (mm) => {
              const key = mm[1] ?? mm[2] ?? mm[3]
              const value = lit(mm, 4)
              if (!key || value === undefined || value.length === 0) return
              if (channelish ? LOOSE_CHANNEL.test(value) : STRICT_CHANNEL.test(value)) put(`${m[1]}.${key}`, value)
            },
            400
          )
        },
        400
      )
      each(
        ENUM_DECL,
        t,
        (m) => {
          if (!live(view, m.index)) return
          const open = m.index + m[0].length - 1
          const end = t.indexOf('}', open)
          if (end < 0 || end - open > 8000) return
          const body = t.slice(open + 1, end)
          const memberRe = new RegExp(ENUM_MEMBER.source, 'g')
          each(
            memberRe,
            body,
            (mm) => {
              const value = lit(mm, 2)
              if (value !== undefined && LOOSE_CHANNEL.test(value)) put(`${m[1]}.${mm[1]}`, value)
            },
            200
          )
        },
        100
      )
      each(
        BARE_CONST,
        t,
        (m) => {
          const value = lit(m, 2)
          if (value === undefined) return
          const ok = CHANNELISH.test(m[1]) ? STRICT_CHANNEL.test(value) : COLON_CHANNEL.test(value)
          if (ok) put(m[1], value)
        },
        400
      )
    })
  }
  return table
}

// --- public: path normalization and matching ------------------------------------------------------------------------

const CATCH_ALL_SEGMENT = /^(?:\*{1,2}|\[\[?\.\.\.[^\]]*\]\]?|:[\w$-]*[*+]|\{\*{1,2}[^}]*\}|\{[^}]*:path\}|<path:[^>]*>)$/

function normalizeSegment(seg: string, last: boolean): string {
  if (CATCH_ALL_SEGMENT.test(seg)) return last ? '{*}' : '{}'
  if (seg.startsWith(':') || seg.startsWith('*') || /[{<[$]/.test(seg)) return '{}'
  return seg.toLowerCase()
}

/**
 * Canonical form of a route or URL path for matching: no scheme, host, query or trailing slash; static segments lower-case;
 * every parameter spelling (`:id`, `{id}`, `<int:id>`, `[id]`, `${x}`) is `{}` and a trailing catch-all is `{*}`.
 */
export function normalizePath(path: string): string {
  let s = path.trim()
  const scheme = /^[a-z][a-z0-9+.-]{0,15}:\/\/[^/?#]*/i.exec(s)
  if (scheme) s = s.slice(scheme[0].length)
  const cut = s.search(/[?#]/)
  if (cut >= 0) s = s.slice(0, cut)
  const segs = s.split('/').filter((x) => x.length > 0)
  return '/' + segs.map((seg, i) => normalizeSegment(seg, i === segs.length - 1)).join('/')
}

export interface MatchTarget {
  id: string
  method: string | null
  path: string
}
export interface HttpMatch {
  route: string
  call: string
  exact: boolean
}

interface Prepared {
  id: string
  method: string | null
  segs: string[]
}

const prepare = (t: MatchTarget): Prepared => {
  const norm = normalizePath(t.path)
  return {
    id: t.id,
    method: t.method === null ? null : t.method.toUpperCase(),
    segs: norm === '/' ? [] : norm.slice(1).split('/')
  }
}

const methodsAgree = (a: string | null, b: string | null): boolean =>
  a === null || b === null || a === b || a === 'ANY' || b === 'ANY' || a === 'ALL' || b === 'ALL'

/** Number of static segments shared when `route` matches `call` segment by segment, or -1. */
function segmentScore(route: readonly string[], call: readonly string[], offset: number): number {
  let score = 0
  for (let i = 0; i < route.length; i++) {
    const r = route[i]
    const c = call[offset + i]
    if (r === '{*}') return i === route.length - 1 && call.length - offset >= i ? score : -1
    if (c === undefined) return -1
    if (r === '{}' || c === '{}') continue
    if (r !== c) return -1
    score++
  }
  return call.length - offset === route.length ? score : -1
}

const staticCount = (segs: readonly string[]): number => segs.filter((s) => s !== '{}' && s !== '{*}').length
const MAX_SUFFIX_DEPTH = 8

/**
 * Pairs routes with the calls that probably hit them. Exact matches (all segments agree) win; when a call has none, a route
 * that matches the call's tail is reported with `exact: false` (the call goes through a base path such as `/api`).
 */
export function matchHttp(routes: readonly MatchTarget[], calls: readonly MatchTarget[]): HttpMatch[] {
  const prepared = routes.map(prepare)
  const byLength = new Map<number, Prepared[]>()
  const catchAll: Prepared[] = []
  for (const r of prepared) {
    if (r.segs.length > 0 && r.segs[r.segs.length - 1] === '{*}') {
      if (staticCount(r.segs) > 0) catchAll.push(r)
      continue
    }
    const list = byLength.get(r.segs.length)
    if (list) list.push(r)
    else byLength.set(r.segs.length, [r])
  }

  const result: HttpMatch[] = []
  const seen = new Set<string>()
  const emit = (route: string, call: string, exact: boolean): void => {
    const key = `${route}\u0000${call}`
    if (seen.has(key)) return
    seen.add(key)
    result.push({ route, call, exact })
  }

  for (const c of calls.map(prepare)) {
    let best = -1
    let winners: Prepared[] = []
    const consider = (r: Prepared, score: number): void => {
      if (score < 0 || !methodsAgree(r.method, c.method)) return
      if (score > best) {
        best = score
        winners = [r]
      } else if (score === best) winners.push(r)
    }
    for (const r of byLength.get(c.segs.length) ?? []) consider(r, segmentScore(r.segs, c.segs, 0))
    for (const r of catchAll) consider(r, segmentScore(r.segs, c.segs, 0))
    if (winners.length) {
      for (const r of winners) emit(r.id, c.id, true)
      continue
    }

    for (let d = 1; d <= Math.min(MAX_SUFFIX_DEPTH, c.segs.length - 1); d++) {
      for (const r of byLength.get(c.segs.length - d) ?? []) {
        if (staticCount(r.segs) === 0) continue
        consider(r, segmentScore(r.segs, c.segs, d))
      }
    }
    for (const r of winners) emit(r.id, c.id, false)
  }
  return result
}
