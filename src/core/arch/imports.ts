// Import extraction and resolution for the architecture map.
//
// Extraction: comments (plus, for Python, strings and, for JS/TS, template literal text) are blanked out with a small state
// machine that keeps every offset and line number intact, then each language is read with anchored, bounded regexes or a few
// hand-written token steps. Nothing
// here is a parser: it reads statements the way a person skimming the file would, and gives up quietly on anything odd.
// Every loop advances, every scan is bounded and no pattern nests an unbounded quantifier, so a hostile 512 KB file costs
// about as much as a normal one.
//
// Resolution: `createResolver` indexes the whole file list once (paths for everyone, text for tsconfig, package.json,
// go.mod, namespaces and packages); `resolve` is then a handful of Map lookups per import. It only ever answers from the
// file list, so it is a best effort: path aliases it cannot read, generated files and build-time magic stay `unresolved`.
//
// Python note: the extractor also emits speculative submodule refs (`from a import b` -> `a.b`, kind `module`). The
// resolver answers `unresolved` when no such file exists, and the orchestrator ignores unresolved `module` refs for Python.
import { langOf, lineAt, lineStarts } from './inventory'
import { insideQuotes } from './strings'
import type { InputFile } from './types'

export type ImportKind = 'static' | 'type' | 'dynamic' | 'require' | 'reexport' | 'include' | 'module' | 'side-effect'

export interface ImportRef {
  /** The specifier as written: './x', '@core/api', 'react', 'os.path', 'github.com/a/b', 'Acme.Core.Models', 'java.util.List', 'crate::util'. */
  spec: string
  /** 1-based line of the statement start. */
  line: number
  kind: ImportKind
}

export type Resolution =
  | { kind: 'internal'; paths: string[] }
  | { kind: 'external'; pkg: string }
  | { kind: 'builtin'; name: string }
  | { kind: 'unresolved' }

export interface Resolver {
  resolve(fromPath: string, lang: string, ref: ImportRef): Resolution
}

const MAX_REFS = 5000
const MAX_SPEC = 400
const MAX_PATHS = 8

// =====================================================================================================================
// Shared text helpers
// =====================================================================================================================

const isIdPart = (c: number): boolean =>
  (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95 || c === 36 || c > 127
const isIdStart = (c: number): boolean => (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c === 95 || c === 36 || c > 127

const blank = (s: string): string => s.replace(/[^\r\n]/g, ' ')

function eol(text: string, from: number): number {
  const j = text.indexOf('\n', from)
  return j === -1 ? text.length : j
}

function lineGetter(text: string): (offset: number) => number {
  let starts: number[] | null = null
  return (offset) => lineAt((starts ??= lineStarts(text)), offset)
}

const QUOTE_PREFIX_MAX = 2000 // longest line prefix the quote guard reads; a minified one-liner is not worth the scan
const QUOTE_BUDGET = 1_000_000 // total characters the guard may read per file, which keeps it linear on hostile input

/**
 * For languages scanned with a keyword regex that can match mid-line: tells whether the keyword at `at` sits inside a quoted
 * string that opened earlier on its line (`"const m = await import('./dyn')"`), which is fixture text, not code. `masked` is the
 * comment-masked text, so a quote in a comment cannot confuse it. Past the length or budget limits it answers false.
 */
function quoteGuard(text: string, masked: string, hash: boolean): (at: number) => boolean {
  let starts: number[] | null = null
  let budget = QUOTE_BUDGET
  return (at) => {
    const from = (starts ??= lineStarts(text))[lineAt(starts, at) - 1]
    const len = at - from
    if (len === 0 || len > QUOTE_PREFIX_MAX || len > budget) return false
    budget -= len
    return insideQuotes(masked.slice(from, at), len, { hash })
  }
}

/** Pushes a ref unless the specifier is implausible. Returns false once the per-file cap is hit. */
function emitter(refs: ImportRef[], text: string): (spec: string, offset: number, kind: ImportKind) => boolean {
  const lineOf = lineGetter(text)
  return (spec, offset, kind) => {
    if (refs.length >= MAX_REFS) return false
    if (spec.length === 0 || spec.length > MAX_SPEC || /\s/.test(spec)) return true
    refs.push({ spec, line: lineOf(offset), kind })
    return true
  }
}

// --- comment masking -------------------------------------------------------------------------------------------------

const SQ = 1 // 'x' is a string (or a char literal)
const TPL = 2 // `x` is a template literal: escapes apply
const RAW = 4 // `x` is a raw string
const HASH = 8 // # starts a line comment (not `#[`)
const INC = 16 // leave #include / #import lines alone

const MASK_RES = new Map<number, RegExp>()
function maskRe(flags: number): RegExp {
  let re = MASK_RES.get(flags)
  if (!re) {
    const parts = ['\\/\\/', '\\/\\*', '"']
    if (flags & SQ) parts.push("'")
    if (flags & (TPL | RAW)) parts.push('`')
    if (flags & (HASH | INC)) parts.push('#')
    re = new RegExp(parts.join('|'), 'g')
    MASK_RES.set(flags, re)
  }
  return re
}

const INCLUDE_LINE = /#[ \t]*(?:include|import)\b/y

/** End offset of a quoted string starting at `at`. Quotes stop at the end of the line so one stray apostrophe cannot swallow the file. */
function skipString(text: string, at: number, quote: number, flags: number): number {
  const n = text.length
  if (quote === 96) {
    if (flags & RAW) {
      const j = text.indexOf('`', at + 1)
      return j === -1 ? n : j + 1
    }
    for (let j = at + 1; j < n; j++) {
      const c = text.charCodeAt(j)
      if (c === 92) j++
      else if (c === 96) return j + 1
    }
    return n
  }
  for (let j = at + 1; j < n; j++) {
    const c = text.charCodeAt(j)
    if (c === 92) j++
    else if (c === quote) return j + 1
    else if (c === 10) return j
  }
  return n
}

/** Same-length copy of `text` with line and block comments (and `#` comments when asked) replaced by spaces. Newlines survive. */
function maskC(text: string, flags: number): string {
  const re = maskRe(flags)
  const n = text.length
  const out: string[] = []
  let copied = 0
  let i = 0
  for (;;) {
    re.lastIndex = i
    const m = re.exec(text)
    if (m === null) break
    const at = m.index
    const c = text.charCodeAt(at)
    let end = -1
    if (c === 47) {
      // A slash after a backslash is an escaped slash in a regex literal, not a comment.
      if (at > 0 && text.charCodeAt(at - 1) === 92) {
        i = at + 1
        continue
      }
      if (text.charCodeAt(at + 1) === 47) end = eol(text, at)
      else {
        const j = text.indexOf('*/', at + 2)
        end = j === -1 ? n : j + 2
      }
    } else if (c === 35) {
      if (flags & HASH) {
        if (text.charCodeAt(at + 1) === 91) {
          i = at + 1
          continue
        }
        end = eol(text, at)
      } else {
        INCLUDE_LINE.lastIndex = at
        i = INCLUDE_LINE.test(text) ? eol(text, at) : at + 1
        continue
      }
    } else {
      i = skipString(text, at, c, flags)
      continue
    }
    out.push(text.slice(copied, at), blank(text.slice(at, end)))
    copied = end
    i = end
  }
  if (out.length === 0) return text
  out.push(text.slice(copied))
  return out.join('')
}

/** Python: comments and every string (docstrings included) become spaces; no import statement lives inside either. */
function maskPy(text: string): string {
  const re = /#|'''|"""|'|"/g
  const n = text.length
  const out: string[] = []
  let copied = 0
  let i = 0
  for (;;) {
    re.lastIndex = i
    const m = re.exec(text)
    if (m === null) break
    const at = m.index
    const tok = m[0]
    let end: number
    if (tok === '#') end = eol(text, at)
    else if (tok.length === 3) {
      const j = text.indexOf(tok, at + 3)
      end = j === -1 ? n : j + 3
    } else end = skipString(text, at, tok.charCodeAt(0), 0)
    out.push(text.slice(copied, at), blank(text.slice(at, end)))
    copied = end
    i = end
  }
  if (out.length === 0) return text
  out.push(text.slice(copied))
  return out.join('')
}

/** Ruby: `#` comments and `=begin`/`=end` blocks become spaces; strings are walked over so a `#` inside one stays. */
function maskRb(text: string): string {
  const re = /^=begin\b|#|'|"/gm
  const n = text.length
  const out: string[] = []
  let copied = 0
  let i = 0
  for (;;) {
    re.lastIndex = i
    const m = re.exec(text)
    if (m === null) break
    const at = m.index
    const c = text.charCodeAt(at)
    let end: number
    if (c === 39 || c === 34) {
      i = skipString(text, at, c, 0)
      continue
    }
    if (c === 35) end = eol(text, at)
    else {
      const j = text.indexOf('\n=end', at)
      end = j === -1 ? n : eol(text, j + 1)
    }
    out.push(text.slice(copied, at), blank(text.slice(at, end)))
    copied = end
    i = end
  }
  if (out.length === 0) return text
  out.push(text.slice(copied))
  return out.join('')
}

// --- JavaScript: comments and template literals -----------------------------------------------------------------------

const JS_CODE = /["'`/]/g
const JS_CODE_BRACES = /["'`/{}]/g // used inside `${ ... }`, where braces have to be counted to find the end
const JS_TPL = /\\|`|\$\{/g
const REGEX_AFTER = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'void', 'delete', 'throw', 'new', 'yield', 'await'])

/** Whether the slash at `at` opens a regex literal rather than dividing: it follows an operator, an opening bracket or a keyword. */
function startsRegex(text: string, at: number): boolean {
  let p = at - 1
  while (p >= 0 && text.charCodeAt(p) <= 32) p--
  if (p < 0) return true
  if (!isIdPart(text.charCodeAt(p))) return '(,=:[!&|?{;'.includes(text[p])
  let q = p
  while (q >= 0 && p - q < 8 && isIdPart(text.charCodeAt(q))) q--
  return p - q < 8 && REGEX_AFTER.has(text.slice(q + 1, p + 1))
}

/** End offset of the regex literal opened at `at`, or -1 when no closing slash shows up on the same line (a lone slash is not a regex). */
function regexEnd(text: string, at: number): number {
  const lim = Math.min(text.length, at + 300)
  let inClass = false
  for (let j = at + 1; j < lim; j++) {
    const c = text.charCodeAt(j)
    if (c === 10) return -1
    if (c === 92) j++
    else if (inClass) inClass = c !== 93
    else if (c === 91) inClass = true
    else if (c === 47) return j + 1
  }
  return -1
}

/** `import(`, `require(` and `URL(` right before a backtick: that template is a module specifier, not data. */
function isSpecArg(text: string, at: number): boolean {
  let p = at - 1
  while (p >= 0 && text.charCodeAt(p) <= 32) p--
  if (p < 0 || text.charCodeAt(p) !== 40) return false
  p--
  while (p >= 0 && text.charCodeAt(p) <= 32) p--
  let q = p
  while (q >= 0 && p - q < 8 && isIdPart(text.charCodeAt(q))) q--
  const word = text.slice(q + 1, p + 1)
  return (word === 'import' || word === 'require' || word === 'URL') && (q < 0 || text.charCodeAt(q) !== 46)
}

/**
 * Same-length copy of JS/TS `text` with comments and template literal text replaced by spaces (newlines survive), so a fictional
 * `import x from 'y'` inside a template string is not read as an import. Code inside `${ ... }` stays visible, nested templates
 * included, and so does a template that is the argument of `import(` / `require(`. Regex literals are recognised heuristically,
 * enough to keep a backtick or quote inside one from opening a string. A template that never closes is blanked to the end.
 */
function maskJs(text: string): string {
  const n = text.length
  const out: string[] = []
  let copied = 0
  const hide = (from: number, to: number): void => {
    if (to <= from) return
    out.push(text.slice(copied, from), blank(text.slice(from, to)))
    copied = to
  }
  // One entry per open `${`: the code brace depth and the keep flag of the template it interrupted, packed as depth * 2 + keep.
  const stack: number[] = []
  let depth = 0
  let keep = false
  let inTpl = false
  let from = 0 // where the template text still to be blanked starts
  let i = 0
  while (i < n) {
    if (inTpl) {
      JS_TPL.lastIndex = i
      const m = JS_TPL.exec(text)
      if (m === null) break
      const at = m.index
      const c = text.charCodeAt(at)
      if (c === 92) i = at + 2
      else if (c === 96) {
        if (!keep) hide(from, at + 1)
        inTpl = false
        i = at + 1
      } else {
        if (!keep) hide(from, at + 2)
        stack.push(depth * 2 + (keep ? 1 : 0))
        depth = 0
        inTpl = false
        i = at + 2
      }
      continue
    }
    const re = stack.length === 0 ? JS_CODE : JS_CODE_BRACES
    re.lastIndex = i
    const m = re.exec(text)
    if (m === null) break
    const at = m.index
    const c = text.charCodeAt(at)
    if (c === 47) {
      const d = text.charCodeAt(at + 1)
      if (d === 47) {
        const end = eol(text, at)
        hide(at, end)
        i = end
      } else if (d === 42) {
        const j = text.indexOf('*/', at + 2)
        const end = j === -1 ? n : j + 2
        hide(at, end)
        i = end
      } else if ((at > 0 && text.charCodeAt(at - 1) === 92) || !startsRegex(text, at)) i = at + 1
      else {
        const end = regexEnd(text, at)
        i = end === -1 ? at + 1 : end
      }
    } else if (c === 34 || c === 39) i = skipString(text, at, c, 0)
    else if (c === 96) {
      keep = isSpecArg(text, at)
      inTpl = true
      from = at
      i = at + 1
    } else if (c === 123) {
      depth++
      i = at + 1
    } else if (depth > 0) {
      depth--
      i = at + 1
    } else {
      // This brace closes a `${`; the rest of the template follows.
      const top = stack.pop() ?? 0
      depth = top >> 1
      keep = (top & 1) === 1
      inTpl = true
      from = at
      i = at + 1
    }
  }
  if (inTpl && !keep) hide(from, n)
  if (out.length === 0) return text
  out.push(text.slice(copied))
  return out.join('')
}

const SCRIPT_OPEN = /<script\b[^<>]{0,500}>/gi
const SCRIPT_CLOSE = /<\/script\s{0,20}>/gi

/** .vue / .svelte: comments are masked everywhere, template literals only inside `<script>` blocks (markup text is not JS). */
function maskMarkup(text: string): string {
  const base = maskC(text, SQ | TPL)
  const out: string[] = []
  let copied = 0
  SCRIPT_OPEN.lastIndex = 0
  for (let m = SCRIPT_OPEN.exec(text); m !== null; ) {
    const start = m.index + m[0].length
    SCRIPT_CLOSE.lastIndex = start
    const close = SCRIPT_CLOSE.exec(text)
    const end = close ? close.index : text.length
    out.push(base.slice(copied, start), maskJs(text.slice(start, end)))
    copied = end
    if (!close) break
    SCRIPT_OPEN.lastIndex = close.index + close[0].length
    m = SCRIPT_OPEN.exec(text)
  }
  if (copied === 0) return base
  out.push(base.slice(copied))
  return out.join('')
}

// =====================================================================================================================
// Extraction
// =====================================================================================================================

// --- TypeScript, JavaScript, Vue, Svelte ----------------------------------------------------------------------------

interface Tok {
  k: 'id' | 'str' | 'p' | 'end' | 'bad'
  v: string
  /** Offset just past the token. */
  e: number
}

/** Quoted specifier on one line without escapes. A template keeps its `${...}` text so the caller can see the specifier is dynamic. */
function readSpec(s: string, i: number): Tok {
  const q = s.charCodeAt(i)
  const lim = Math.min(s.length, i + 1 + MAX_SPEC)
  for (let j = i + 1; j < lim; j++) {
    const c = s.charCodeAt(j)
    if (c === q) return { k: 'str', v: s.slice(i + 1, j), e: j + 1 }
    if (c === 10 || c === 92) break
  }
  return { k: 'bad', v: '', e: i + 1 }
}

function nextTok(s: string, from: number): Tok {
  const n = s.length
  let i = from
  while (i < n && s.charCodeAt(i) <= 32) i++
  if (i >= n) return { k: 'end', v: '', e: n }
  const c = s.charCodeAt(i)
  if (isIdStart(c)) {
    let j = i + 1
    while (j < n && isIdPart(s.charCodeAt(j))) j++
    return { k: 'id', v: s.slice(i, j), e: j }
  }
  if (c === 39 || c === 34 || c === 96) return readSpec(s, i)
  return { k: 'p', v: s[i], e: i + 1 }
}

const isP = (t: Tok, v: string): boolean => t.k === 'p' && t.v === v
const isId = (t: Tok, v: string): boolean => t.k === 'id' && t.v === v

/** Reads `a, b as c, type d }` after an opening brace. Only plain names are allowed, which keeps a failed attempt O(1) on junk. */
function readBraces(s: string, from: number): { body: string; e: number } | null {
  const lim = Math.min(s.length, from + 20000)
  for (let j = from; j < lim; j++) {
    const c = s.charCodeAt(j)
    if (c === 125) return { body: s.slice(from, j), e: j + 1 }
    if (!(isIdPart(c) || c <= 32 || c === 44)) return null
  }
  return null
}

interface Parsed {
  spec: string
  kind: ImportKind
}

function parseJsImport(s: string, end: number): Parsed | null {
  let t = nextTok(s, end)
  if (t.k === 'str') return { spec: t.v, kind: 'side-effect' }
  if (isP(t, '(')) {
    const a = nextTok(s, t.e)
    if (a.k !== 'str') return null
    const b = nextTok(s, a.e)
    return isP(b, ')') || isP(b, ',') ? { spec: a.v, kind: 'dynamic' } : null
  }
  let typeOnly = false
  if (isId(t, 'type')) {
    const a = nextTok(s, t.e)
    if (isP(a, '{') || isP(a, '*') || (a.k === 'id' && a.v !== 'from')) {
      typeOnly = true
      t = a
    }
  }
  let named = false
  let other = false
  let allTypes = false
  for (let step = 0; step < 6; step++) {
    if (t.k === 'id') {
      if (t.v === 'from') {
        if (step === 0) return null
        const q = nextTok(s, t.e)
        if (q.k !== 'str') return null
        return { spec: q.v, kind: typeOnly || (named && !other && allTypes) ? 'type' : 'static' }
      }
      if (other || named) return null
      other = true
      t = nextTok(s, t.e)
      if (isP(t, ',')) t = nextTok(s, t.e)
    } else if (isP(t, '*')) {
      const a = nextTok(s, t.e)
      const b = isId(a, 'as') ? nextTok(s, a.e) : a
      if (b === a || b.k !== 'id') return null
      other = true
      t = nextTok(s, b.e)
    } else if (isP(t, '{')) {
      const braces = readBraces(s, t.e)
      if (!braces) return null
      const names = braces.body.split(',').map((x) => x.trim()).filter(Boolean)
      named = true
      allTypes = names.length > 0 && names.every((x) => /^type\s+[\w$]/.test(x))
      t = nextTok(s, braces.e)
    } else return null
  }
  return null
}

function parseJsExport(s: string, end: number): Parsed | null {
  let t = nextTok(s, end)
  let typeOnly = false
  if (isId(t, 'type')) {
    const a = nextTok(s, t.e)
    if (!isP(a, '{') && !isP(a, '*')) return null
    typeOnly = true
    t = a
  }
  let after: Tok
  if (isP(t, '*')) {
    after = nextTok(s, t.e)
    if (isId(after, 'as')) {
      const name = nextTok(s, after.e)
      if (name.k !== 'id') return null
      after = nextTok(s, name.e)
    }
  } else if (isP(t, '{')) {
    const braces = readBraces(s, t.e)
    if (!braces) return null
    after = nextTok(s, braces.e)
  } else return null
  if (!isId(after, 'from')) return null
  const q = nextTok(s, after.e)
  return q.k === 'str' ? { spec: q.v, kind: typeOnly ? 'type' : 'reexport' } : null
}

function parseRequire(s: string, end: number): Parsed | null {
  const a = nextTok(s, end)
  if (!isP(a, '(')) return null
  const b = nextTok(s, a.e)
  if (b.k !== 'str') return null
  const c = nextTok(s, b.e)
  return isP(c, ')') || isP(c, ',') ? { spec: b.v, kind: 'require' } : null
}

const META_URL = /\s*import\s*\.\s*meta\s*\.\s*url(?![\w$])/y
const SCHEME = /^[A-Za-z][\w+.-]*:/

function parseNewUrl(s: string, end: number): Parsed | null {
  const a = nextTok(s, end)
  if (!isP(a, '(')) return null
  const b = nextTok(s, a.e)
  if (b.k !== 'str' || SCHEME.test(b.v)) return null
  const c = nextTok(s, b.e)
  if (!isP(c, ',')) return null
  META_URL.lastIndex = c.e
  return META_URL.test(s) ? { spec: b.v, kind: 'dynamic' } : null
}

const JS_WORDS = /import|export|require|new\s+URL/g

/** A line such as ` * import x from 'y'` is the tail of a doc comment whose opener we lost track of. */
function isStarLine(s: string, at: number): boolean {
  let i = at - 1
  while (i >= 0 && (s.charCodeAt(i) === 32 || s.charCodeAt(i) === 9)) i--
  if (i < 0 || s.charCodeAt(i) !== 42) return false
  i--
  while (i >= 0 && (s.charCodeAt(i) === 32 || s.charCodeAt(i) === 9)) i--
  return i < 0 || s.charCodeAt(i) === 10
}

function jsImports(text: string, refs: ImportRef[], markup: boolean): void {
  const s = markup ? maskMarkup(text) : maskJs(text)
  const emit = emitter(refs, text)
  const quoted = quoteGuard(text, s, false)
  JS_WORDS.lastIndex = 0
  for (let m = JS_WORDS.exec(s); m !== null; m = JS_WORDS.exec(s)) {
    const at = m.index
    const end = at + m[0].length
    if (at > 0) {
      const p = s.charCodeAt(at - 1)
      // A keyword that opens a quoted string ("import x from './y'\n...") is text, not a statement.
      if (isIdPart(p) || p === 46 || p === 34 || p === 39 || p === 96) continue
    }
    if (end < s.length && isIdPart(s.charCodeAt(end))) continue
    if (isStarLine(s, at)) continue
    const w = s.charCodeAt(at)
    const r = w === 105 ? parseJsImport(s, end) : w === 101 ? parseJsExport(s, end) : w === 114 ? parseRequire(s, end) : parseNewUrl(s, end)
    // The guard runs last: most `import` / `export` words are not statements, and it is the only step that reads the line.
    if (!r || quoted(at)) continue
    if (!emit(r.spec, at, r.kind)) break
  }
}

// --- Python ----------------------------------------------------------------------------------------------------------

const PY_STMT = /(?:^|[;:])[ \t]*(import|from)[ \t]+/gm
const PY_FROM = /(\.{0,10}[A-Za-z_]\w*(?:\.[A-Za-z_]\w*){0,30}|\.{1,10})[ \t]+import(?![\w])[ \t]*/y
const PY_NAME = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*/
const PY_IDENT = /^[A-Za-z_]\w*/

function pyImports(text: string, refs: ImportRef[]): void {
  const s = maskPy(text)
  const emit = emitter(refs, text)
  let close = -2
  const closeAfter = (p: number): number => {
    if (close !== -1 && close < p) close = s.indexOf(')', p)
    return close
  }
  PY_STMT.lastIndex = 0
  for (let m = PY_STMT.exec(s); m !== null; m = PY_STMT.exec(s)) {
    const at = m.index
    const pos = at + m[0].length
    if (m[1] === 'import') {
      const rest = s.slice(pos, Math.min(eol(s, pos), pos + 500)).split(';')[0]
      const parts = rest.split(',')
      for (let i = 0; i < parts.length && i < 20; i++) {
        const name = PY_NAME.exec(parts[i].trim())
        if (name && !emit(name[0], at, 'static')) return
      }
      continue
    }
    PY_FROM.lastIndex = pos
    const f = PY_FROM.exec(s)
    if (!f) continue
    const spec = f[1]
    if (spec === '__future__') continue
    let p = PY_FROM.lastIndex
    let list: string
    if (s.charCodeAt(p) === 40) {
      const c = closeAfter(p)
      if (c === -1 || c - p > 3000) continue
      list = s.slice(p + 1, c)
      p = c
    } else list = s.slice(p, Math.min(eol(s, p), p + 500)).split(';')[0]
    const names: string[] = []
    for (const part of list.split(',')) {
      const id = PY_IDENT.exec(part.trim())
      if (id) names.push(id[0])
      if (names.length >= 50) break
    }
    const dotsOnly = /^\.+$/.test(spec)
    if (!emit(spec, at, dotsOnly ? 'module' : 'static')) return
    for (const name of names) if (!emit(dotsOnly ? spec + name : spec + '.' + name, at, 'module')) return
  }
}

// --- Go --------------------------------------------------------------------------------------------------------------

const GO_IMPORT = /^[ \t]*import(?![\w$])/gm

function goImports(text: string, refs: ImportRef[]): void {
  const s = maskC(text, SQ | RAW)
  const emit = emitter(refs, text)
  const n = s.length

  /** One `alias "path"` entry at `p`; returns the offset after it, or -1 when it does not look like an entry. */
  const entry = (p: number): number => {
    let alias = ''
    let c = s.charCodeAt(p)
    if (c !== 34 && c !== 96) {
      let j = p
      while (j < n && j - p < 100 && (isIdPart(s.charCodeAt(j)) || s.charCodeAt(j) === 46)) j++
      if (j === p) return -1
      alias = s.slice(p, j)
      p = j
      while (p < n && (s.charCodeAt(p) === 32 || s.charCodeAt(p) === 9)) p++
      c = s.charCodeAt(p)
      if (c !== 34 && c !== 96) return -1
    }
    const t = readSpec(s, p)
    if (t.k !== 'str') return -1
    return emit(t.v, p, alias === '_' ? 'side-effect' : 'static') ? t.e : -2
  }

  GO_IMPORT.lastIndex = 0
  for (let m = GO_IMPORT.exec(s); m !== null; m = GO_IMPORT.exec(s)) {
    let p = m.index + m[0].length
    while (p < n && s.charCodeAt(p) <= 32) p++
    if (s.charCodeAt(p) !== 40) {
      if (entry(p) === -2) return
      continue
    }
    p++
    for (let guard = 0; guard < 2000; guard++) {
      while (p < n && (s.charCodeAt(p) <= 32 || s.charCodeAt(p) === 59)) p++
      if (p >= n || s.charCodeAt(p) === 41) break
      const e = entry(p)
      if (e === -2) return
      if (e === -1) break
      p = e
    }
  }
}

// --- C# --------------------------------------------------------------------------------------------------------------

// `using (x)`, `using var x = ...` and `using Type x = ...` never match: after the path only `;` may follow.
const CS_USING = /^[ \t]*(?:global[ \t]+)?using[ \t]+(?:static[ \t]+)?(?:[A-Za-z_]\w{0,100}[ \t]*=[ \t]*)?(?:global::)?([A-Za-z_@][\w.@]{0,300})(?:<[^<>;\n]{0,100}>)?[ \t]*;/gm

function csImports(text: string, refs: ImportRef[]): void {
  const s = maskC(text, SQ)
  const emit = emitter(refs, text)
  CS_USING.lastIndex = 0
  for (let m = CS_USING.exec(s); m !== null; m = CS_USING.exec(s)) {
    if (!emit(m[1], m.index, 'static')) return
  }
}

// --- Java, Kotlin ----------------------------------------------------------------------------------------------------

const JVM_IMPORT = /^[ \t]*import[ \t]+(?:static[ \t]+)?([A-Za-z_$][\w$]{0,100}(?:\.(?:[\w$]{1,100}|\*)){0,40})/gm

function jvmImports(text: string, refs: ImportRef[]): void {
  const s = maskC(text, SQ)
  const emit = emitter(refs, text)
  JVM_IMPORT.lastIndex = 0
  for (let m = JVM_IMPORT.exec(s); m !== null; m = JVM_IMPORT.exec(s)) {
    if (!emit(m[1], m.index, 'static')) return
  }
}

// --- Rust ------------------------------------------------------------------------------------------------------------

const RS_ITEM = /^[ \t]*(?:pub(?:\([^)\n]{0,30}\))?[ \t]+)?(use|mod|extern[ \t]+crate)[ \t]+/gm
const RS_MOD_NAME = /([A-Za-z_]\w{0,100})[ \t]*;/y
const RS_CRATE_NAME = /([A-Za-z_]\w{0,100})/y
const RS_PATH = /^[\w:]+$/
const RS_ROOTS = /^(?:crate|self|super(?:::super)*)$/

/** Splits `a::b::{c, d::{e, f}, g as h}` into its prefix and the heads of the top-level items. */
function rustUse(body: string): string[] {
  const t = body.replace(/\s+/g, ' ').trim().replace(/^::/, '')
  const brace = t.indexOf('{')
  if (brace === -1) {
    const path = t.replace(/ as .*$/, '').replace(/::\*$/, '').trim()
    return RS_PATH.test(path) ? [path] : []
  }
  const prefix = t.slice(0, brace).replace(/::\s*$/, '').trim()
  if (!RS_PATH.test(prefix)) return []
  if (!RS_ROOTS.test(prefix)) return [prefix]
  // `use crate::{a, b::C}` says nothing about the crate root itself, so name each member.
  const out: string[] = []
  let depth = 0
  let start = brace + 1
  for (let i = brace + 1; i < t.length; i++) {
    const c = t[i]
    if (c === '{') depth++
    else if (c === '}' && depth > 0) depth--
    else if (c === ',' || c === '}') {
      if (depth > 0) continue
      const item = t.slice(start, i).replace(/ as .*$/, '').trim()
      const head = item.split('{')[0].replace(/::$/, '').replace(/::\*$/, '')
      if (head && head !== 'self' && head !== '*' && RS_PATH.test(head)) out.push(prefix + '::' + head)
      start = i + 1
      if (c === '}') break
    }
  }
  return out.length > 0 ? out : [prefix]
}

function rsImports(text: string, refs: ImportRef[]): void {
  const s = maskC(text, 0)
  const emit = emitter(refs, text)
  let semi = -2
  const semiAfter = (p: number): number => {
    if (semi !== -1 && semi < p) semi = s.indexOf(';', p)
    return semi
  }
  RS_ITEM.lastIndex = 0
  for (let m = RS_ITEM.exec(s); m !== null; m = RS_ITEM.exec(s)) {
    const at = m.index
    const pos = at + m[0].length
    if (m[1] === 'use') {
      const e = semiAfter(pos)
      if (e === -1 || e - pos > 4000) continue
      for (const spec of rustUse(s.slice(pos, e))) if (!emit(spec, at, 'static')) return
    } else if (m[1] === 'mod') {
      RS_MOD_NAME.lastIndex = pos
      const name = RS_MOD_NAME.exec(s)
      if (name && !emit(name[1], at, 'module')) return
    } else {
      RS_CRATE_NAME.lastIndex = pos
      const name = RS_CRATE_NAME.exec(s)
      if (name && !emit(name[1], at, 'static')) return
    }
  }
}

// --- Ruby ------------------------------------------------------------------------------------------------------------

const RB_STMT = /^[ \t]*(require_relative|require|load)(?![\w!?])/gm
const RB_ARG = /[ \t]*(?:\([ \t]*)?(['"])([^'"\n]{1,300})\1/y

function rbImports(text: string, refs: ImportRef[]): void {
  const s = maskRb(text)
  const emit = emitter(refs, text)
  RB_STMT.lastIndex = 0
  for (let m = RB_STMT.exec(s); m !== null; m = RB_STMT.exec(s)) {
    RB_ARG.lastIndex = m.index + m[0].length
    const a = RB_ARG.exec(s)
    if (!a) continue
    let spec = a[2]
    if (m[1] === 'require_relative') {
      if (!spec.startsWith('.')) spec = './' + spec
      if (!emit(spec, m.index, 'include')) return
    } else if (!emit(spec, m.index, m[1] === 'load' ? 'include' : 'require')) return
  }
}

// --- PHP -------------------------------------------------------------------------------------------------------------

const PHP_USE = /^[ \t]*use[ \t]+(?:function[ \t]+|const[ \t]+)?\\?([A-Za-z_][\w\\]{0,300})/gm
const PHP_INCLUDE = /(?<![\w$>:\\])(require_once|require|include_once|include)(?![\w])/g
const PHP_ARG = /[ \t]*(?:\([ \t]*)?(?:(__DIR__|dirname[ \t]*\([ \t]*__FILE__[ \t]*\))[ \t]*\.[ \t]*)?(['"])([^'"\n]{1,300})\2/y

function phpImports(text: string, refs: ImportRef[]): void {
  const s = maskC(text, SQ | HASH)
  const emit = emitter(refs, text)
  const quoted = quoteGuard(text, s, true)
  PHP_USE.lastIndex = 0
  for (let m = PHP_USE.exec(s); m !== null; m = PHP_USE.exec(s)) {
    const spec = m[1].replace(/\\+$/, '')
    if (spec.includes('\\') && !emit(spec, m.index, 'static')) return
  }
  PHP_INCLUDE.lastIndex = 0
  for (let m = PHP_INCLUDE.exec(s); m !== null; m = PHP_INCLUDE.exec(s)) {
    PHP_ARG.lastIndex = m.index + m[0].length
    const a = PHP_ARG.exec(s)
    if (!a || quoted(m.index)) continue
    const spec = a[1] ? './' + a[3].replace(/^\/+/, '') : a[3]
    if (!emit(spec, m.index, 'include')) return
  }
  // The two passes interleave by position, so put them back in file order.
  refs.sort((x, y) => x.line - y.line)
}

// --- C, C++ ----------------------------------------------------------------------------------------------------------

const C_INCLUDE = /^[ \t]*#[ \t]*(?:include|import)[ \t]*(?:"([^"\n]{1,300})"|<([^>\n]{1,300})>)/gm

function cImports(text: string, refs: ImportRef[]): void {
  const s = maskC(text, SQ | INC)
  const emit = emitter(refs, text)
  C_INCLUDE.lastIndex = 0
  for (let m = C_INCLUDE.exec(s); m !== null; m = C_INCLUDE.exec(s)) {
    if (!emit(m[1] ?? '<' + m[2] + '>', m.index, 'include')) return
  }
}

/** `lang` is an id from LANGS in inventory.ts. Never throws; returns what it can for malformed input. */
export function extractImports(lang: string, text: string): ImportRef[] {
  const refs: ImportRef[] = []
  try {
    switch (lang) {
      case 'ts':
      case 'js':
        jsImports(text, refs, false)
        break
      case 'vue':
      case 'svelte':
        jsImports(text, refs, true)
        break
      case 'py':
        pyImports(text, refs)
        break
      case 'go':
        goImports(text, refs)
        break
      case 'cs':
        csImports(text, refs)
        break
      case 'java':
      case 'kt':
        jvmImports(text, refs)
        break
      case 'rs':
        rsImports(text, refs)
        break
      case 'rb':
        rbImports(text, refs)
        break
      case 'php':
        phpImports(text, refs)
        break
      case 'c':
      case 'cpp':
        cImports(text, refs)
        break
    }
  } catch {
    // Whatever was read before the failure is still useful.
  }
  return refs
}

// =====================================================================================================================
// JSONC
// =====================================================================================================================

/** JSON with comments and trailing commas (tsconfig.json). Returns undefined when it cannot be parsed. Never throws. */
export function parseJsonc(text: string): unknown {
  try {
    const s = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
    try {
      return JSON.parse(s) as unknown
    } catch {
      // fall through to the tolerant pass
    }
    const n = s.length
    const blanks: Array<[number, number]> = []
    let comma = -1
    let i = 0
    while (i < n) {
      const c = s.charCodeAt(i)
      if (c === 34) {
        i++
        while (i < n) {
          const d = s.charCodeAt(i)
          if (d === 92) i += 2
          else if (d === 34) {
            i++
            break
          } else i++
        }
        comma = -1
      } else if (c === 47 && s.charCodeAt(i + 1) === 47) {
        const end = eol(s, i)
        blanks.push([i, end])
        i = end
      } else if (c === 47 && s.charCodeAt(i + 1) === 42) {
        const j = s.indexOf('*/', i + 2)
        const end = j === -1 ? n : j + 2
        blanks.push([i, end])
        i = end
      } else {
        if (c === 44) comma = i
        else if (c > 32) {
          if ((c === 125 || c === 93) && comma >= 0) blanks.push([comma, comma + 1])
          comma = -1
        }
        i++
      }
    }
    blanks.sort((a, b) => a[0] - b[0])
    const out: string[] = []
    let copied = 0
    for (const [a, b] of blanks) {
      out.push(s.slice(copied, a), blank(s.slice(a, b)))
      copied = b
    }
    out.push(s.slice(copied))
    return JSON.parse(out.join('')) as unknown
  } catch {
    return undefined
  }
}

// =====================================================================================================================
// Resolution: shared pieces
// =====================================================================================================================

const dirOf = (p: string): string => {
  const i = p.lastIndexOf('/')
  return i === -1 ? '' : p.slice(0, i)
}
const baseOf = (p: string): string => p.slice(p.lastIndexOf('/') + 1)
const stemOf = (p: string): string => {
  const b = baseOf(p)
  const i = b.lastIndexOf('.')
  return i <= 0 ? b : b.slice(0, i)
}
const under = (path: string, dir: string): boolean => dir === '' || path === dir || path.startsWith(dir + '/')
const inDir = (dir: string, rel: string): string => (dir === '' ? rel : dir + '/' + rel)
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const depthOf = (p: string): number => (p === '' ? 0 : p.split('/').length)

/** `dir/rel` with `.` and `..` folded. null when it climbs out of the repository. */
function joinPath(dir: string, rel: string): string | null {
  const out: string[] = dir === '' ? [] : dir.split('/')
  for (const seg of rel.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      if (out.length === 0) return null
      out.pop()
    } else out.push(seg)
  }
  return out.join('/')
}

/** How many directory steps separate two paths' folders. */
function dirDistance(a: string, b: string): number {
  const x = dirOf(a).split('/').filter(Boolean)
  const y = dirOf(b).split('/').filter(Boolean)
  let c = 0
  while (c < x.length && c < y.length && x[c] === y[c]) c++
  return x.length - c + (y.length - c)
}

function nearest(list: readonly string[], from: string): string | null {
  let best: string | null = null
  let bestD = Infinity
  for (const p of list) {
    const d = dirDistance(from, p)
    if (d < bestD || (d === bestD && best !== null && p < best)) {
      best = p
      bestD = d
    }
  }
  return best
}

/** Up to MAX_PATHS files, one per directory first so a wide namespace shows its spread. The importer is only used when nothing else exists. */
function pickFiles(list: readonly string[], from: string): string[] {
  const out: string[] = []
  const rest: string[] = []
  const seen = new Set<string>()
  for (const p of list) {
    if (p === from) continue
    const d = dirOf(p)
    if (!seen.has(d) && out.length < MAX_PATHS) {
      seen.add(d)
      out.push(p)
    } else rest.push(p)
  }
  for (const p of rest) {
    if (out.length >= MAX_PATHS) break
    out.push(p)
  }
  if (out.length === 0 && list.length > 0) out.push(list[0])
  return out
}

const internal = (paths: string[]): Resolution => ({ kind: 'internal', paths })
const external = (pkg: string): Resolution => ({ kind: 'external', pkg })
const builtin = (name: string): Resolution => ({ kind: 'builtin', name })
const UNRESOLVED: Resolution = { kind: 'unresolved' }

function pushTo<K>(map: Map<K, string[]>, key: K, value: string): void {
  const list = map.get(key)
  if (list) list.push(value)
  else map.set(key, [value])
}

interface Ctx {
  has(path: string): boolean
  text(path: string): string | null
  /** Every path, in the order given. */
  all: string[]
  /** Paths by language id. */
  byLang: Map<string, string[]>
}

type LangResolver = (from: string, lang: string, ref: ImportRef) => Resolution

// =====================================================================================================================
// Resolution: TypeScript, JavaScript, Vue, Svelte
// =====================================================================================================================

const NODE_BUILTINS = new Set(
  ('fs path os crypto child_process worker_threads url util stream events http https http2 net zlib assert buffer readline timers tty v8 vm ' +
    'perf_hooks process module dns cluster string_decoder querystring constants punycode dgram inspector repl diagnostics_channel async_hooks ' +
    'sys domain trace_events wasi tls').split(' ')
)

const JS_EXTS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.vue', '.svelte', '.json', '.css', '.d.ts']
const ESM_SWAP = new Map<string, string[]>([
  ['.js', ['.ts', '.tsx', '.mts']],
  ['.jsx', ['.tsx']],
  ['.mjs', ['.mts']],
  ['.cjs', ['.cts']]
])
const JS_SOURCE = /\.(?:[cm]?[jt]sx?|vue|svelte)$/
const TSCONFIG_NAME = /^(?:tsconfig|jsconfig)(?:\.[^/]+)?\.json$/
const VITE_CONFIG = /^(?:[\w-]+\.)?(?:vite|vitest)\.config\.[cm]?[jt]s$/

interface PathRule {
  prefix: string
  suffix: string
  star: boolean
  targets: string[]
}

interface TsConfig {
  baseUrl: string | null
  rawPaths: Record<string, unknown> | null
  pathsDir: string
  include: { dir: string; patterns: string[] } | null
  rules: PathRule[] | null
}

interface Alias {
  key: string
  /** Folder of the config that declared it; the alias applies below it. */
  scope: string
  target: string
}

interface Pkg {
  name: string
  dir: string
  json: Record<string, unknown>
  entry?: string | null
}

function segMatch(p: string, s: string): boolean {
  let pi = 0
  let si = 0
  let star = -1
  let mark = 0
  while (si < s.length) {
    if (pi < p.length && (p[pi] === '?' || p[pi] === s[si])) {
      pi++
      si++
    } else if (pi < p.length && p[pi] === '*') {
      star = pi++
      mark = si
    } else if (star !== -1) {
      pi = star + 1
      si = ++mark
    } else return false
  }
  while (pi < p.length && p[pi] === '*') pi++
  return pi === p.length
}

/** tsconfig `include` glob against a path relative to the config. A bare folder name means everything inside it. */
function globMatch(pattern: string, path: string): boolean {
  const ps = pattern.split('/').filter((x) => x !== '' && x !== '.')
  if (ps.length === 0) return true
  const last = ps[ps.length - 1]
  if (!/[*?]/.test(last) && !last.includes('.')) ps.push('**')
  const ss = path.split('/')
  if (ps.length > 40 || ss.length > 80) return false
  const memo = new Map<number, boolean>()
  const go = (i: number, j: number): boolean => {
    const key = i * 128 + j
    const hit = memo.get(key)
    if (hit !== undefined) return hit
    let r: boolean
    if (i === ps.length) r = j === ss.length
    else if (ps[i] === '**') r = go(i + 1, j) || (j < ss.length && go(i, j + 1))
    else r = j < ss.length && segMatch(ps[i], ss[j]) && go(i + 1, j + 1)
    memo.set(key, r)
    return r
  }
  return go(0, 0)
}

const ALIAS_HEAD = /\balias\s*[:=]\s*([{[])/g
const ALIAS_VALUE =
  '(?:(?:path\\.)?(?:resolve|join)\\s*\\(\\s*(?:__dirname\\s*,\\s*)?|fileURLToPath\\s*\\(\\s*new\\s+URL\\s*\\(\\s*)?(?<q>[\'"])(?<val>[^\'"\\n]{1,200})\\k<q>(?!\\s*,\\s*[\'"])'
const ALIAS_OBJECT = new RegExp('(?:^|[{,\\s])(?:\'(?<ka>[^\'\\n]{1,60})\'|"(?<kb>[^"\\n]{1,60})"|(?<kc>[\\w$]{1,60}))\\s*:\\s*' + ALIAS_VALUE, 'g')
const ALIAS_PAIR = new RegExp('find\\s*:\\s*([\'"])([^\'"\\n]{1,60})\\1\\s*,\\s*replacement\\s*:\\s*' + ALIAS_VALUE, 'g')

/** Best-effort read of `resolve.alias` in vite-style configs: only literal keys with literal or `resolve(...)` values. */
function viteAliases(file: string, text: string, out: Alias[]): void {
  const scope = dirOf(file)
  const add = (key: string, val: string): void => {
    const target = joinPath(scope, val.startsWith('/') ? val.slice(1) : val)
    if (target !== null && key) out.push({ key, scope, target })
  }
  ALIAS_HEAD.lastIndex = 0
  for (let h = ALIAS_HEAD.exec(text); h !== null; h = ALIAS_HEAD.exec(text)) {
    const open = h[1]
    const close = open === '{' ? '}' : ']'
    const from = h.index + h[0].length
    let depth = 1
    let end = from
    for (; end < text.length && end - from < 4000 && depth > 0; end++) {
      const c = text[end]
      if (c === open) depth++
      else if (c === close) depth--
    }
    const block = text.slice(from, end)
    ALIAS_OBJECT.lastIndex = 0
    for (let m = ALIAS_OBJECT.exec(block); m !== null; m = ALIAS_OBJECT.exec(block)) {
      const g = m.groups
      if (g) add(g.ka ?? g.kb ?? g.kc, g.val)
    }
    ALIAS_PAIR.lastIndex = 0
    for (let m = ALIAS_PAIR.exec(block); m !== null; m = ALIAS_PAIR.exec(block)) {
      if (m.groups) add(m[2], m.groups.val)
    }
  }
}

function collectStrings(v: unknown, out: string[], depth: number): void {
  if (typeof v === 'string') out.push(v)
  else if (depth < 5 && Array.isArray(v)) for (const x of v) collectStrings(x, out, depth + 1)
  else if (depth < 5 && isRecord(v)) for (const x of Object.values(v)) collectStrings(x, out, depth + 1)
}

const hasDotKeys = (o: Record<string, unknown>): boolean => Object.keys(o).some((k) => k.startsWith('.'))

function jsResolver(ctx: Ctx): LangResolver {
  const { has } = ctx
  const configFiles = new Map<string, string[]>()
  const pkgs = new Map<string, Pkg>()
  const aliases: Alias[] = []

  for (const p of ctx.all) {
    const base = baseOf(p)
    if (TSCONFIG_NAME.test(base)) pushTo(configFiles, dirOf(p), p)
    else if (base === 'package.json') {
      if (p.startsWith('node_modules/') || p.includes('/node_modules/')) continue
      const text = ctx.text(p)
      const json = text === null || text.length > 2_000_000 ? undefined : parseJsonc(text)
      if (!isRecord(json) || typeof json.name !== 'string' || json.name === '') continue
      const dir = dirOf(p)
      if (dir === '' && NODE_BUILTINS.has(json.name)) continue
      const prev = pkgs.get(json.name)
      if (!prev || depthOf(dir) < depthOf(prev.dir)) pkgs.set(json.name, { name: json.name, dir, json })
    } else if (VITE_CONFIG.test(base)) {
      const text = ctx.text(p)
      if (text !== null && text.length < 500_000) viteAliases(p, text, aliases)
    }
  }
  aliases.sort((a, b) => b.key.length - a.key.length)
  for (const list of configFiles.values()) {
    list.sort((a, b) => {
      const rank = (x: string): number => (baseOf(x) === 'tsconfig.json' ? 0 : baseOf(x) === 'jsconfig.json' ? 1 : 2)
      return rank(a) - rank(b) || (a < b ? -1 : 1)
    })
  }

  // --- probing ---

  const probe = (base: string | null): string | null => {
    if (base === null) return null
    if (has(base)) return base
    const slash = base.lastIndexOf('/')
    const dot = base.lastIndexOf('.')
    if (dot > slash + 1) {
      const swaps = ESM_SWAP.get(base.slice(dot))
      if (swaps) for (const e of swaps) if (has(base.slice(0, dot) + e)) return base.slice(0, dot) + e
    }
    for (const e of JS_EXTS) if (has(base + e)) return base + e
    const pre = base === '' ? '' : base + '/'
    for (const e of JS_EXTS) if (has(pre + 'index' + e)) return pre + 'index' + e
    return null
  }

  /** A path named in package.json, which usually points at build output; try the source tree next to it when that is missing. */
  const probeIn = (dir: string, target: string): string | null => {
    const rel = target.replace(/^\.\//, '')
    const direct = probe(joinPath(dir, rel))
    if (direct) return direct
    const mirrored = /^(?:dist|lib|build|out)\//.test(rel) ? rel.replace(/^[^/]+\//, 'src/') : null
    return mirrored ? probe(joinPath(dir, mirrored)) : null
  }

  // --- tsconfig ---

  const configs = new Map<string, TsConfig | null>()

  const loadExtends = (dir: string, ext: string, depth: number): TsConfig | null => {
    const bases = ext.startsWith('.') ? [joinPath(dir, ext)] : [joinPath('', ext), joinPath(dir, ext)]
    for (const b of bases) {
      if (b === null) continue
      for (const cand of [b, b + '.json', b + '/tsconfig.json']) if (has(cand)) return loadConfig(cand, depth)
    }
    return null
  }

  const finishRules = (cfg: TsConfig): void => {
    if (!cfg.rawPaths) return
    const base = cfg.baseUrl ?? cfg.pathsDir
    const rules: PathRule[] = []
    for (const [pattern, value] of Object.entries(cfg.rawPaths)) {
      const star = pattern.indexOf('*')
      const targets: string[] = []
      if (Array.isArray(value)) {
        for (const t of value) {
          const joined = typeof t === 'string' ? joinPath(base, t) : null
          if (joined !== null) targets.push(joined)
        }
      }
      if (targets.length === 0) continue
      rules.push({
        prefix: star === -1 ? pattern : pattern.slice(0, star),
        suffix: star === -1 ? '' : pattern.slice(star + 1),
        star: star !== -1,
        targets
      })
    }
    rules.sort((a, b) => b.prefix.length - a.prefix.length)
    cfg.rules = rules
  }

  const loadConfig = (file: string, depth: number): TsConfig | null => {
    if (configs.has(file)) return configs.get(file) ?? null
    configs.set(file, null)
    const text = ctx.text(file)
    const json = text === null || text.length > 1_000_000 ? undefined : parseJsonc(text)
    if (!isRecord(json)) return null
    const dir = dirOf(file)
    let parent: TsConfig | null = null
    const ext = json.extends
    if (depth < 3) {
      const list = typeof ext === 'string' ? [ext] : Array.isArray(ext) ? ext.filter((x): x is string => typeof x === 'string') : []
      for (const e of list) {
        const found = loadExtends(dir, e, depth + 1)
        if (found) parent = { ...found, ...(parent ? overlay(parent, found) : {}) }
      }
    }
    const co = isRecord(json.compilerOptions) ? json.compilerOptions : {}
    const include = Array.isArray(json.include) ? json.include.filter((x): x is string => typeof x === 'string').slice(0, 40) : null
    const own: TsConfig = {
      baseUrl: typeof co.baseUrl === 'string' ? joinPath(dir, co.baseUrl) : (parent?.baseUrl ?? null),
      rawPaths: isRecord(co.paths) ? co.paths : (parent?.rawPaths ?? null),
      pathsDir: isRecord(co.paths) ? dir : (parent?.pathsDir ?? dir),
      include: include ? { dir, patterns: include } : (parent?.include ?? null),
      rules: null
    }
    finishRules(own)
    configs.set(file, own)
    return own
  }

  /** Later `extends` entries win over earlier ones. */
  const overlay = (earlier: TsConfig, later: TsConfig): Partial<TsConfig> => ({
    baseUrl: later.baseUrl ?? earlier.baseUrl,
    rawPaths: later.rawPaths ?? earlier.rawPaths,
    pathsDir: later.rawPaths ? later.pathsDir : earlier.pathsDir,
    include: later.include ?? earlier.include
  })

  const included = (cfg: TsConfig, from: string): boolean => {
    if (!cfg.include) return true
    if (!under(from, cfg.include.dir)) return false
    const rel = cfg.include.dir === '' ? from : from.slice(cfg.include.dir.length + 1)
    return cfg.include.patterns.some((p) => globMatch(p, rel))
  }

  const configCache = new Map<string, TsConfig | null>()
  const configFor = (from: string): TsConfig | null => {
    if (configCache.has(from)) return configCache.get(from) ?? null
    let found: TsConfig | null = null
    for (let d = dirOf(from); found === null; d = dirOf(d)) {
      const useful: TsConfig[] = []
      for (const file of configFiles.get(d) ?? []) {
        const cfg = loadConfig(file, 0)
        if (cfg && (cfg.rules || cfg.baseUrl !== null)) useful.push(cfg)
      }
      if (useful.length > 0) found = useful.find((c) => included(c, from)) ?? useful[0]
      if (d === '') break
    }
    configCache.set(from, found)
    return found
  }

  // --- workspace packages ---

  let sorted: string[] | null = null
  const firstSource = (dir: string): string | null => {
    sorted ??= [...ctx.all].sort()
    const prefix = dir === '' ? '' : dir + '/'
    let lo = 0
    let hi = sorted.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (sorted[mid] < prefix) lo = mid + 1
      else hi = mid
    }
    for (let i = lo; i < sorted.length && i < lo + 400 && sorted[i].startsWith(prefix); i++) {
      const p = sorted[i]
      if (JS_SOURCE.test(p) && !p.endsWith('.d.ts') && !/(?:\.test\.|\.spec\.|\/__tests__\/)/.test(p)) return p
    }
    return null
  }

  const pkgEntry = (pkg: Pkg): string | null => {
    if (pkg.entry !== undefined) return pkg.entry
    const cands: string[] = []
    const ex = pkg.json.exports
    if (typeof ex === 'string') cands.push(ex)
    else if (isRecord(ex)) collectStrings(hasDotKeys(ex) ? ex['.'] : ex, cands, 0)
    for (const k of ['module', 'main', 'types', 'typings', 'source']) {
      const v = pkg.json[k]
      if (typeof v === 'string') cands.push(v)
    }
    let found: string | null = null
    for (const c of cands) {
      found = probeIn(pkg.dir, c)
      if (found) break
    }
    found ??= probe(joinPath(pkg.dir, 'src/index')) ?? probe(joinPath(pkg.dir, 'index')) ?? firstSource(pkg.dir)
    pkg.entry = found
    return found
  }

  const pkgSub = (pkg: Pkg, sub: string): string | null => {
    const ex = pkg.json.exports
    if (isRecord(ex) && hasDotKeys(ex)) {
      const want = './' + sub
      for (const [key, val] of Object.entries(ex)) {
        const star = key.indexOf('*')
        let mid = ''
        if (star === -1) {
          if (key !== want) continue
        } else {
          const pre = key.slice(0, star)
          const suf = key.slice(star + 1)
          if (!want.startsWith(pre) || !want.endsWith(suf) || want.length < pre.length + suf.length) continue
          mid = want.slice(pre.length, want.length - suf.length)
        }
        const targets: string[] = []
        collectStrings(val, targets, 0)
        for (const t of targets) {
          const hit = probeIn(pkg.dir, t.replace('*', mid))
          if (hit) return hit
        }
      }
    }
    return probe(joinPath(pkg.dir, sub)) ?? probe(joinPath(pkg.dir, 'src/' + sub))
  }

  // --- resolve ---

  const pkgName = (spec: string): string => {
    const parts = spec.split('/')
    return spec.startsWith('@') && parts.length > 1 ? parts[0] + '/' + parts[1] : parts[0]
  }

  return (from, _lang, ref) => {
    let spec = ref.spec
    if (spec.includes('${')) return UNRESOLVED // a template specifier: nothing static to resolve
    for (let i = 1; i < spec.length; i++) {
      const c = spec.charCodeAt(i)
      if (c === 63 || c === 35) {
        spec = spec.slice(0, i)
        break
      }
    }
    if (spec.startsWith('node:')) return builtin(spec)
    if (spec === '.' || spec === '..' || spec.startsWith('./') || spec.startsWith('../')) {
      const hit = probe(joinPath(dirOf(from), spec))
      return hit ? internal([hit]) : UNRESOLVED
    }
    if (spec.startsWith('/')) {
      const cfg = configFor(from)
      const hit = cfg && cfg.baseUrl !== null ? probe(joinPath(cfg.baseUrl, spec.slice(1))) : null
      return hit ? internal([hit]) : UNRESOLVED
    }
    if (spec.startsWith('#')) return UNRESOLVED
    if (SCHEME.test(spec)) {
      const host = /^[a-z][\w+.-]*:\/\/([^/]+)/i.exec(spec)
      return external(host ? host[1] : spec)
    }

    let claimed = false
    const cfg = configFor(from)
    if (cfg?.rules) {
      for (const rule of cfg.rules) {
        let mid = ''
        if (rule.star) {
          if (!spec.startsWith(rule.prefix) || !spec.endsWith(rule.suffix) || spec.length < rule.prefix.length + rule.suffix.length) continue
          mid = spec.slice(rule.prefix.length, spec.length - rule.suffix.length)
        } else if (spec !== rule.prefix) continue
        if (rule.prefix !== '' || !rule.star) claimed = true
        for (const t of rule.targets) {
          const hit = probe(rule.star ? t.replace('*', mid) : t)
          if (hit) return internal([hit])
        }
      }
    }
    for (const a of aliases) {
      if (!under(from, a.scope)) continue
      const hit = spec === a.key ? a.key : spec.startsWith(a.key.endsWith('/') ? a.key : a.key + '/') ? a.key : null
      if (hit === null) continue
      claimed = true
      const rest = spec.slice(a.key.length)
      const found = probe(rest === '' ? a.target : joinPath(a.target, rest))
      if (found) return internal([found])
    }
    if (cfg && cfg.baseUrl !== null) {
      const hit = probe(joinPath(cfg.baseUrl, spec))
      if (hit) return internal([hit])
    }
    const name = pkgName(spec)
    const pkg = pkgs.get(name)
    if (pkg) {
      const rest = spec.slice(name.length)
      const hit = rest === '' ? pkgEntry(pkg) : pkgSub(pkg, rest.slice(1))
      return hit ? internal([hit]) : UNRESOLVED
    }
    if (claimed) return UNRESOLVED
    if (NODE_BUILTINS.has(spec.split('/')[0])) return builtin(spec)
    return external(name)
  }
}

// =====================================================================================================================
// Resolution: Python
// =====================================================================================================================

const PY_STDLIB = new Set(
  ('os sys re json typing pathlib asyncio collections itertools functools dataclasses datetime logging subprocess unittest abc enum io math ' +
    'random time uuid hashlib base64 urllib http socket threading multiprocessing argparse shutil tempfile copy contextlib csv sqlite3 struct ' +
    'traceback warnings inspect types string textwrap operator heapq bisect queue signal platform glob fnmatch pickle zipfile tarfile gzip decimal ' +
    'fractions statistics secrets ssl email html xml ast importlib pkgutil weakref gc codecs locale configparser getpass pprint select selectors ' +
    'array binascii calendar cmath difflib ftplib imaplib smtplib telnetlib zlib __future__').split(' ')
)
const PY_SOURCE_ROOTS = new Set(['src', 'lib', 'app', 'source', 'python'])

function pyResolver(ctx: Ctx): LangResolver {
  const { has } = ctx
  const index = new Map<string, string[]>()
  const tops = new Set<string>()
  for (const path of ctx.byLang.get('py') ?? []) {
    if (!path.endsWith('.py')) continue
    const dirs = path.split('/')
    const stem = dirs.pop() as string
    const isInit = stem === '__init__.py'
    const mod = isInit ? dirs : [...dirs, stem.slice(0, -3)]
    if (mod.length === 0) continue
    for (let i = Math.max(0, mod.length - 12); i < mod.length; i++) pushTo(index, mod.slice(i).join('.'), path)
    if (mod.length === 1) tops.add(mod[0])
    // The package chain of `__init__.py` files marks the real import root; so do `src`-style folders.
    let j = dirs.length
    while (j > 0 && has(dirs.slice(0, j).join('/') + '/__init__.py')) j--
    if (j < dirs.length) tops.add(dirs[j])
    for (let i = 0; i < dirs.length - 1; i++) if (PY_SOURCE_ROOTS.has(dirs[i])) tops.add(dirs[i + 1])
    if (dirs.length > 0 && PY_SOURCE_ROOTS.has(dirs[0]) && mod.length > 1) tops.add(mod[1])
  }

  const fileFor = (base: string | null): string | null => {
    if (base === null) return null
    if (has(base + '.py')) return base + '.py'
    return has(inDir(base, '__init__.py')) ? inDir(base, '__init__.py') : null
  }

  /** The import root a candidate would be reached through, as the number of leading directories dropped. */
  const pick = (cands: readonly string[], dotted: string, from: string, strict: boolean): string | null => {
    const fromDir = dirOf(from)
    const k = dotted.split('.').length
    let best: string | null = null
    let bestScore = Infinity
    for (const path of cands) {
      const dirs = path.split('/')
      const stem = dirs.pop() as string
      const isInit = stem === '__init__.py'
      const len = isInit ? dirs.length : dirs.length + 1
      const rootDirs = dirs.slice(0, Math.max(0, len - k))
      const root = rootDirs.join('/')
      let valid = under(fromDir, root) || PY_SOURCE_ROOTS.has(rootDirs[rootDirs.length - 1] ?? '')
      if (!valid && !strict) {
        const pkgDirs = dirs.slice(rootDirs.length)
        valid =
          pkgDirs.length > 0 &&
          !has(inDir(root, '__init__.py')) &&
          pkgDirs.every((_, i) => has(inDir(root, pkgDirs.slice(0, i + 1).join('/') + '/__init__.py')))
      }
      if (!valid) continue
      const score = dirDistance(from, path) * 1000 + rootDirs.length
      if (score < bestScore || (score === bestScore && best !== null && path < best)) {
        best = path
        bestScore = score
      }
    }
    return best
  }

  return (from, _lang, ref) => {
    const spec = ref.spec
    if (spec.startsWith('.')) {
      let dots = 0
      while (dots < spec.length && spec[dots] === '.') dots++
      let dir: string | null = dirOf(from)
      for (let i = 1; i < dots && dir !== null; i++) dir = dir === '' ? null : dirOf(dir)
      if (dir === null) return UNRESOLVED
      const rest = spec.slice(dots)
      const hit = rest === '' ? (has(inDir(dir, '__init__.py')) ? inDir(dir, '__init__.py') : null) : fileFor(joinPath(dir, rest.split('.').join('/')))
      return hit ? internal([hit]) : UNRESOLVED
    }
    const top = spec.split('.')[0]
    const cands = index.get(spec)
    const hit = cands ? pick(cands, spec, from, PY_STDLIB.has(top)) : null
    if (hit) return internal([hit])
    if (PY_STDLIB.has(top)) return builtin(top)
    if (ref.kind === 'module' || tops.has(top)) return UNRESOLVED
    return external(top)
  }
}

// =====================================================================================================================
// Resolution: Go
// =====================================================================================================================

const GO_MODULE = /^[ \t]*module[ \t]+"?([^\s"]+)/m

function goResolver(ctx: Ctx): LangResolver {
  const mods: Array<{ path: string; dir: string }> = []
  const dirs = new Map<string, string[]>()
  for (const p of ctx.all) {
    if (baseOf(p) === 'go.mod') {
      const text = ctx.text(p)
      const m = text === null ? null : GO_MODULE.exec(text)
      if (m) mods.push({ path: m[1], dir: dirOf(p) })
    } else if (p.endsWith('.go') && !p.endsWith('_test.go')) pushTo(dirs, dirOf(p), p)
  }
  mods.sort((a, b) => b.path.length - a.path.length)

  return (_from, _lang, ref) => {
    const spec = ref.spec
    for (const mod of mods) {
      if (spec !== mod.path && !spec.startsWith(mod.path + '/')) continue
      const sub = spec.slice(mod.path.length + 1)
      const target = joinPath(mod.dir, sub)
      const files = target === null ? undefined : dirs.get(target)
      return files ? internal(files.slice(0, MAX_PATHS)) : UNRESOLVED
    }
    const parts = spec.split('/')
    if (!parts[0].includes('.')) return builtin(spec)
    return external(parts.slice(0, 3).join('/'))
  }
}

// =====================================================================================================================
// Resolution: C#
// =====================================================================================================================

const CS_NAMESPACE = /^[ \t]*(?:file[ \t]+)?namespace[ \t]+([A-Za-z_@][\w.]{0,200})/gm
const SCAN_HEAD = 262144

function csResolver(ctx: Ctx): LangResolver {
  const namespaces = new Map<string, string[]>()
  const prefixes = new Set<string>()
  for (const p of ctx.byLang.get('cs') ?? []) {
    const text = ctx.text(p)
    if (text === null) continue
    const head = text.length > SCAN_HEAD ? text.slice(0, SCAN_HEAD) : text
    const seen = new Set<string>()
    CS_NAMESPACE.lastIndex = 0
    for (let m = CS_NAMESPACE.exec(head); m !== null; m = CS_NAMESPACE.exec(head)) {
      const ns = m[1]
      if (seen.has(ns)) continue
      seen.add(ns)
      pushTo(namespaces, ns, p)
      for (let i = ns.indexOf('.'); i !== -1; i = ns.indexOf('.', i + 1)) prefixes.add(ns.slice(0, i))
    }
  }

  return (from, _lang, ref) => {
    const spec = ref.spec
    const exact = namespaces.get(spec)
    if (exact) return internal(pickFiles(exact, from))
    const dot = spec.lastIndexOf('.')
    if (dot > 0 && /^[A-Z]/.test(spec.slice(dot + 1))) {
      const parent = namespaces.get(spec.slice(0, dot))
      if (parent) return internal(pickFiles(parent, from))
    }
    if (spec === 'System' || spec.startsWith('System.') || spec === 'Microsoft.CSharp' || spec === 'Microsoft.VisualBasic') return builtin(spec)
    if (prefixes.has(spec)) return UNRESOLVED
    return external(spec.split('.').slice(0, 2).join('.'))
  }
}

// =====================================================================================================================
// Resolution: Java, Kotlin
// =====================================================================================================================

const JVM_PACKAGE = /^[ \t]*package[ \t]+([A-Za-z_$][\w$.]*)/m
const KT_DECL =
  /^[ \t]*(?:(?:public|internal|private|protected|data|sealed|abstract|open|enum|annotation|value|inline|fun|const|expect|actual)[ \t]+){0,6}(?:class|interface|object|typealias)[ \t]+([A-Za-z_]\w{0,100})/gm
const JVM_BUILTIN = new Set(['java', 'javax', 'kotlin', 'kotlinx'])
const REVERSE_DNS = new Set(['com', 'org', 'io', 'net'])

function jvmResolver(ctx: Ctx): LangResolver {
  const classes = new Map<string, string>()
  const packages = new Map<string, string[]>()
  const suffixes = new Map<string, string[]>()
  const prefixes = new Set<string>()
  const paths = [...(ctx.byLang.get('java') ?? []), ...(ctx.byLang.get('kt') ?? [])]
  for (const p of paths) {
    const text = ctx.text(p)
    const pkg = text === null ? null : JVM_PACKAGE.exec(text.slice(0, 16384))
    if (pkg) {
      const name = pkg[1]
      pushTo(packages, name, p)
      const parts = name.split('.')
      for (let i = 2; i <= parts.length; i++) prefixes.add(parts.slice(0, i).join('.'))
      const stem = stemOf(p)
      if (!classes.has(name + '.' + stem)) classes.set(name + '.' + stem, p)
      if (p.endsWith('.kt') || p.endsWith('.kts')) {
        const head = (text as string).length > SCAN_HEAD ? (text as string).slice(0, SCAN_HEAD) : (text as string)
        KT_DECL.lastIndex = 0
        for (let m = KT_DECL.exec(head); m !== null; m = KT_DECL.exec(head)) if (!classes.has(name + '.' + m[1])) classes.set(name + '.' + m[1], p)
      }
    } else {
      const segs = p.slice(0, p.length - (p.length - p.lastIndexOf('.'))).split('/')
      for (let i = Math.max(0, segs.length - 12); i < segs.length - 1; i++) pushTo(suffixes, segs.slice(i).join('/'), p)
    }
  }

  const externalName = (segs: string[]): string => {
    const take = REVERSE_DNS.has(segs[0]) ? 3 : 2
    const out: string[] = []
    for (let i = 0; i < segs.length && out.length < take; i++) {
      if (out.length >= 1 && /^[A-Z*]/.test(segs[i])) break
      out.push(segs[i])
    }
    return out.join('.')
  }

  return (from, lang, ref) => {
    const segs = ref.spec.split('.')
    if (segs[segs.length - 1] === '*') {
      const pkg = segs.slice(0, -1).join('.')
      const files = packages.get(pkg)
      if (files) return internal(pickFiles(files, from))
      const cls = classes.get(pkg)
      if (cls) return internal([cls])
    } else {
      // `import static a.b.C.m` and nested classes: drop trailing members until a class is found.
      for (let cut = 0; cut <= 3 && segs.length - cut >= 2; cut++) {
        const head = segs.slice(0, segs.length - cut)
        const cls = classes.get(head.join('.'))
        if (cls) return internal([cls])
        const byPath = suffixes.get(head.join('/'))
        if (byPath) return internal([nearest(byPath, from) as string])
      }
      // Kotlin imports top-level functions and values by package, not by file.
      if (lang === 'kt' && /^[a-z_]/.test(segs[segs.length - 1])) {
        const files = packages.get(segs.slice(0, -1).join('.'))
        if (files) return internal(pickFiles(files, from))
      }
    }
    if (JVM_BUILTIN.has(segs[0])) return builtin(segs.slice(0, 2).join('.'))
    const need = REVERSE_DNS.has(segs[0]) ? 3 : 2
    if (segs.length >= need && prefixes.has(segs.slice(0, need).join('.'))) return UNRESOLVED
    return external(externalName(segs))
  }
}

// =====================================================================================================================
// Resolution: Rust
// =====================================================================================================================

const CARGO_NAME = /^[ \t]*name[ \t]*=[ \t]*"([^"\n]+)"/m

function rsResolver(ctx: Ctx): LangResolver {
  const { has } = ctx
  const crates = new Map<string, string>()
  for (const p of ctx.all) {
    if (baseOf(p) !== 'Cargo.toml') continue
    const text = ctx.text(p)
    if (text === null) continue
    const dir = dirOf(p)
    const names: string[] = []
    for (const section of ['[package]', '[lib]']) {
      const i = text.indexOf(section)
      if (i === -1) continue
      const rest = text.slice(i + section.length, i + section.length + 2000)
      const next = rest.indexOf('\n[')
      const m = CARGO_NAME.exec(next === -1 ? rest : rest.slice(0, next))
      if (m) names.push(m[1])
    }
    for (const name of names) {
      const code = name.replace(/-/g, '_')
      if (!crates.has(code)) crates.set(code, inDir(dir, 'src'))
    }
  }

  const rootFile = (dir: string): string | null =>
    has(inDir(dir, 'lib.rs')) ? inDir(dir, 'lib.rs') : has(inDir(dir, 'main.rs')) ? inDir(dir, 'main.rs') : null

  const crateRoot = (from: string): { dir: string; file: string } | null => {
    for (let d = dirOf(from); ; d = dirOf(d)) {
      let file = rootFile(d)
      if (file) return { dir: d, file }
      if (has(inDir(d, 'Cargo.toml'))) {
        file = rootFile(inDir(d, 'src'))
        if (file) return { dir: inDir(d, 'src'), file }
      }
      if (d === '') return null
    }
  }

  /** Folder holding the child modules of the module that lives in `file`. */
  const modDir = (file: string): string => {
    const b = baseOf(file)
    return b === 'mod.rs' || b === 'lib.rs' || b === 'main.rs' ? dirOf(file) : inDir(dirOf(file), stemOf(file))
  }

  const child = (dir: string, name: string): string | null =>
    has(inDir(dir, name + '.rs')) ? inDir(dir, name + '.rs') : has(inDir(dir, name + '/mod.rs')) ? inDir(dir, name + '/mod.rs') : null

  /** Walks `segs` through nested modules as far as files exist; what is left names items inside the last module found. */
  const walk = (start: string, segs: string[], fallback: string | null): Resolution => {
    let cur = start
    let found: string | null = null
    for (const seg of segs) {
      const f = child(cur, seg)
      if (!f) break
      found = f
      cur = inDir(cur, seg)
    }
    const hit = found ?? fallback
    return hit ? internal([hit]) : UNRESOLVED
  }

  return (from, _lang, ref) => {
    const spec = ref.spec
    if (ref.kind === 'module') {
      const f = child(modDir(from), spec)
      return f ? internal([f]) : UNRESOLVED
    }
    const segs = spec.split('::')
    const first = segs[0]
    if (first === 'crate') {
      const root = crateRoot(from)
      return root ? walk(root.dir, segs.slice(1), root.file) : UNRESOLVED
    }
    if (first === 'self') return walk(modDir(from), segs.slice(1), from)
    if (first === 'super') {
      let n = 0
      while (segs[n] === 'super') n++
      let dir = modDir(from)
      for (let i = 0; i < n; i++) dir = dirOf(dir)
      const root = crateRoot(from)
      const parent = has(dir + '.rs') ? dir + '.rs' : has(inDir(dir, 'mod.rs')) ? inDir(dir, 'mod.rs') : root && root.dir === dir ? root.file : null
      return walk(dir, segs.slice(n), parent)
    }
    if (first === 'std' || first === 'core' || first === 'alloc') return builtin(first)
    if (child(modDir(from), first)) return walk(modDir(from), segs, from)
    const crateDir = crates.get(first)
    if (crateDir !== undefined) {
      const file = rootFile(crateDir)
      return file ? walk(crateDir, segs.slice(1), file) : UNRESOLVED
    }
    if (/^[A-Z]/.test(first)) return UNRESOLVED
    return external(first)
  }
}

// =====================================================================================================================
// Resolution: Ruby
// =====================================================================================================================

const RB_LOAD_DIRS = new Set(['lib', 'spec', 'test'])

function rbResolver(ctx: Ctx): LangResolver {
  const { has } = ctx
  const index = new Map<string, string[]>()
  for (const p of ctx.byLang.get('rb') ?? []) {
    if (!p.endsWith('.rb')) continue
    const segs = p.slice(0, -3).split('/')
    for (let i = 0; i < segs.length - 1; i++) if (RB_LOAD_DIRS.has(segs[i])) pushTo(index, segs.slice(i + 1).join('/'), p)
  }

  return (from, _lang, ref) => {
    let spec = ref.spec
    if (spec.startsWith('.')) {
      const base = joinPath(dirOf(from), spec)
      if (base === null) return UNRESOLVED
      const hit = has(base) ? base : has(base + '.rb') ? base + '.rb' : null
      return hit ? internal([hit]) : UNRESOLVED
    }
    if (spec.endsWith('.rb')) spec = spec.slice(0, -3)
    const cands = index.get(spec)
    if (cands) return internal([nearest(cands, from) as string])
    return external(spec.split('/')[0])
  }
}

// =====================================================================================================================
// Resolution: PHP
// =====================================================================================================================

function phpResolver(ctx: Ctx): LangResolver {
  const { has } = ctx
  const suffixes = new Map<string, string[]>()
  const dirNames = new Set<string>()
  for (const p of ctx.byLang.get('php') ?? []) {
    const segs = p.toLowerCase().replace(/\.php$/, '').split('/')
    for (let i = Math.max(0, segs.length - 12); i < segs.length - 1; i++) pushTo(suffixes, segs.slice(i).join('/'), p)
    for (let i = 0; i < segs.length - 1; i++) dirNames.add(segs[i])
  }

  return (from, _lang, ref) => {
    const spec = ref.spec
    if (ref.kind === 'include') {
      const local = joinPath(dirOf(from), spec)
      if (local !== null && has(local)) return internal([local])
      const rooted = joinPath('', spec)
      if (rooted !== null && has(rooted)) return internal([rooted])
      const cands = suffixes.get(spec.toLowerCase().replace(/\.php$/, '').replace(/^(?:\.{1,2}\/)+/, ''))
      if (cands) return internal([nearest(cands, from) as string])
      return spec.startsWith('vendor/') ? external('composer') : UNRESOLVED
    }
    const segs = spec.split('\\')
    for (let cut = 0; cut <= 2 && segs.length - cut >= 2; cut++) {
      const cands = suffixes.get(
        segs
          .slice(cut)
          .map((x) => x.toLowerCase())
          .join('/')
      )
      if (cands) return internal([nearest(cands, from) as string])
    }
    if (dirNames.has(segs[0].toLowerCase())) return UNRESOLVED
    return external(segs.slice(0, 2).join('\\'))
  }
}

// =====================================================================================================================
// Resolution: C, C++
// =====================================================================================================================

const C_SOURCE_EXT = /\.(?:h|hh|hpp|hxx|inl|ipp|tpp|c|cc|cpp|cxx)$/
const C_STD_HEADERS = new Set(
  ('assert.h complex.h ctype.h errno.h fenv.h float.h inttypes.h iso646.h limits.h locale.h math.h setjmp.h signal.h stdalign.h stdarg.h ' +
    'stdatomic.h stdbool.h stddef.h stdint.h stdio.h stdlib.h stdnoreturn.h string.h tgmath.h threads.h time.h uchar.h wchar.h wctype.h ' +
    'unistd.h fcntl.h dirent.h pthread.h poll.h netdb.h dlfcn.h regex.h semaphore.h termios.h syslog.h glob.h grp.h pwd.h windows.h').split(' ')
)
const C_SYSTEM_DIRS = new Set(['sys', 'linux', 'netinet', 'arpa', 'net', 'asm', 'bits', 'mach'])

function cResolver(ctx: Ctx): LangResolver {
  const { has } = ctx
  const suffixes = new Map<string, string[]>()
  for (const lang of ['c', 'cpp']) {
    for (const p of ctx.byLang.get(lang) ?? []) {
      if (!C_SOURCE_EXT.test(p)) continue
      const segs = p.split('/')
      for (let i = Math.max(0, segs.length - 10); i < segs.length; i++) pushTo(suffixes, segs.slice(i).join('/'), p)
    }
  }
  const suffixHit = (name: string, from: string): Resolution | null => {
    const list = suffixes.get(name.replace(/^(?:\.{1,2}\/)+/, ''))
    return list ? internal([nearest(list, from) as string]) : null
  }

  return (from, _lang, ref) => {
    const angle = ref.spec.startsWith('<')
    const name = angle ? ref.spec.slice(1, -1) : ref.spec
    const stdish = !name.includes('/') && (!name.includes('.') || name.endsWith('.h'))
    if (!angle) {
      const near = joinPath(dirOf(from), name)
      if (near !== null && has(near)) return internal([near])
      const hit = suffixHit(name, from)
      if (hit) return hit
      return C_STD_HEADERS.has(name) ? builtin(name) : UNRESOLVED
    }
    if (!C_STD_HEADERS.has(name)) {
      const hit = suffixHit(name, from)
      if (hit) return hit
    }
    if (stdish || C_SYSTEM_DIRS.has(name.split('/')[0])) return builtin(name)
    return external(name.includes('/') ? name.split('/')[0] : name.replace(/\.[^.]+$/, ''))
  }
}

// =====================================================================================================================
// createResolver
// =====================================================================================================================

/** Builds all indexes ONCE from the whole file list (paths for everyone, `text` where present: tsconfig.json, package.json, go.mod, *.csproj, sources for namespace/package indexes). */
export function createResolver(files: readonly InputFile[]): Resolver {
  const paths = new Set<string>()
  const texts = new Map<string, string>()
  const all: string[] = []
  const byLang = new Map<string, string[]>()
  for (const f of files) {
    if (paths.has(f.path)) continue
    paths.add(f.path)
    all.push(f.path)
    if (f.text !== null) texts.set(f.path, f.text)
    pushTo(byLang, langOf(f.path), f.path)
  }
  const ctx: Ctx = { has: (p) => paths.has(p), text: (p) => texts.get(p) ?? null, all, byLang }

  const family = (...langs: string[]): boolean => langs.some((l) => (byLang.get(l)?.length ?? 0) > 0)
  const none: LangResolver = () => UNRESOLVED
  const js = jsResolver(ctx)
  const py = family('py') ? pyResolver(ctx) : none
  const go = family('go') ? goResolver(ctx) : none
  const cs = family('cs') ? csResolver(ctx) : none
  const jvm = family('java', 'kt') ? jvmResolver(ctx) : none
  const rs = family('rs') ? rsResolver(ctx) : none
  const rb = family('rb') ? rbResolver(ctx) : none
  const php = family('php') ? phpResolver(ctx) : none
  const c = family('c', 'cpp') ? cResolver(ctx) : none

  return {
    resolve(fromPath, lang, ref) {
      try {
        switch (lang) {
          case 'ts':
          case 'js':
          case 'vue':
          case 'svelte':
            return js(fromPath, lang, ref)
          case 'py':
            return py(fromPath, lang, ref)
          case 'go':
            return go(fromPath, lang, ref)
          case 'cs':
            return cs(fromPath, lang, ref)
          case 'java':
          case 'kt':
            return jvm(fromPath, lang, ref)
          case 'rs':
            return rs(fromPath, lang, ref)
          case 'rb':
            return rb(fromPath, lang, ref)
          case 'php':
            return php(fromPath, lang, ref)
          case 'c':
          case 'cpp':
            return c(fromPath, lang, ref)
          default:
            return UNRESOLVED
        }
      } catch {
        return UNRESOLVED
      }
    }
  }
}
