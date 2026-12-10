// A small, forgiving YAML reader for infrastructure files (compose, Kubernetes, CI, Helm, ...). The repository has no
// YAML dependency on purpose, and everything parsed here is untrusted text, so the reader is a hand-written subset:
// block mappings and sequences by indentation, one-line and multi-line flow collections, plain and quoted scalars,
// `|` and `>` block scalars, comments, multiple documents. Anchors, aliases and tags are skipped, never resolved.
//
// Guarantees: never throws, linear-ish time, nesting capped at MAX_DEPTH and entries at MAX_ENTRIES per document.
// Anything it cannot make sense of (tab indentation, stray lines, unterminated flow collections) is skipped.
// Maps are null-prototype objects so a key such as `__proto__` is just a key.

export type YamlValue = string | number | boolean | null | YamlValue[] | { [key: string]: YamlValue }

type Dict = { [key: string]: YamlValue }

const MAX_DEPTH = 40
const MAX_ENTRIES = 20000
const MAX_CHARS = 1_000_000
/** Lines a quoted or flow value may continue over before the reader gives up on it. */
const MAX_CONTINUATION = 200
const MAX_ROOT_FLOW_LINES = 20000

const SEP_KEY = '\u0000'
const SEP_IDX = '\u0001'

const newMap = (): Dict => Object.create(null) as Dict

class FlowAbort {}

interface Line {
  indent: number
  /** Content without indentation, comment and trailing blanks. */
  text: string
  /** 1-based line number. */
  no: number
}

const isSpace = (c: string | undefined): boolean => c === ' ' || c === '\t'

function isSeqItem(text: string): boolean {
  return text === '-' || (text.charCodeAt(0) === 45 && isSpace(text[1]))
}

/** Index of the closing quote that matches an opening one, starting the search at `from`; -1 when there is none. */
function findClose(s: string, from: number, q: string): number {
  for (let i = from; i < s.length; i++) {
    const c = s[i]
    if (q === '"' && c === '\\') i++
    else if (c === q) {
      if (q === "'" && s[i + 1] === "'") i++
      else return i
    }
  }
  return -1
}

const ESCAPES: Record<string, string> = {
  '0': '\0', a: '\x07', b: '\b', t: '\t', '\t': '\t', n: '\n', v: '\v', f: '\f', r: '\r', e: '\x1b', ' ': ' ',
  '"': '"', '/': '/', '\\': '\\', N: '\x85', _: '\xa0', L: '\u2028', P: '\u2029'
}

function unquote(body: string, q: string): string {
  if (q === "'") return body.includes("'") ? body.replace(/''/g, "'") : body
  if (!body.includes('\\')) return body
  return body.replace(/\\(?:x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|([\s\S]))/g, (m, x?: string, u?: string, big?: string, ch?: string) => {
    const hex = x ?? u ?? big
    if (hex) {
      const code = parseInt(hex, 16)
      return code <= 0x10ffff ? String.fromCodePoint(code) : '\ufffd'
    }
    return ch !== undefined && ch in ESCAPES ? ESCAPES[ch] : (ch ?? m)
  })
}

const INT = /^-?(?:0|[1-9]\d*)$/
const FLOAT = /^-?(?:0|[1-9]\d*)\.\d+$/

/** Core-schema scalars, but only conversions that lose nothing: `1.10`, `0755` and `1e3` stay strings. */
function resolvePlain(raw: string): YamlValue {
  const s = raw.trim()
  switch (s) {
    case '': case '~': case 'null': case 'Null': case 'NULL': return null
    case 'true': case 'True': case 'TRUE': return true
    case 'false': case 'False': case 'FALSE': return false
  }
  const c = s.charCodeAt(0)
  if (c === 45 || (c >= 48 && c <= 57)) {
    if (INT.test(s)) {
      const n = Number(s)
      if (Number.isSafeInteger(n) && String(n) === s) return n
    } else if (FLOAT.test(s)) {
      const n = Number(s)
      if (String(n) === s) return n
    }
  }
  return s
}

/**
 * Cuts a trailing `# comment`. A quote only opens a quoted scalar at the start of a token, so an apostrophe inside
 * plain text (`it's`) does not hide a comment. `inFlow` is set for continuation lines of a multi-line flow collection.
 */
function stripComment(s: string, inFlow = false): string {
  let quote = ''
  let flow = inFlow ? 1 : 0
  let start = true
  const n = s.length
  for (let i = 0; i < n; i++) {
    const c = s[i]
    if (quote) {
      if (c === '\\' && quote === '"') i++
      else if (c === quote) {
        if (quote === "'" && s[i + 1] === "'") i++
        else {
          quote = ''
          start = false
        }
      }
      continue
    }
    if (c === ' ' || c === '\t') continue
    if (c === '#' && (i === 0 || isSpace(s[i - 1]))) return s.slice(0, i).trimEnd()
    if (start && (c === '"' || c === "'")) {
      quote = c
      continue
    }
    if (start && (c === '&' || c === '!')) {
      while (i + 1 < n && !isSpace(s[i + 1])) i++
      continue
    }
    if (c === '[' || c === '{') {
      if (start || flow > 0) {
        flow++
        start = true
        continue
      }
    } else if (c === ']' || c === '}') {
      if (flow > 0) {
        flow--
        start = false
        continue
      }
    } else if (c === ',') {
      if (flow > 0) {
        start = true
        continue
      }
    } else if (c === ':') {
      if (flow > 0 || i + 1 === n || isSpace(s[i + 1])) {
        start = true
        continue
      }
    } else if ((c === '-' || c === '?') && start && (i + 1 === n || isSpace(s[i + 1]))) continue
    start = false
  }
  return s.trimEnd()
}

/** Tracks bracket depth and an open quote across the lines of a flow collection. */
function scanFlow(s: string, st: { depth: number; quote: string }): void {
  let start = true
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (st.quote) {
      if (c === '\\' && st.quote === '"') i++
      else if (c === st.quote) {
        if (st.quote === "'" && s[i + 1] === "'") i++
        else {
          st.quote = ''
          start = false
        }
      }
      continue
    }
    if (isSpace(c)) continue
    if (start && (c === '"' || c === "'")) st.quote = c
    else if (c === '[' || c === '{') {
      st.depth++
      start = true
    } else if (c === ']' || c === '}') {
      if (st.depth > 0) st.depth--
      if (st.depth === 0) return
      start = false
    } else start = c === ',' || c === ':'
  }
}

/** Index just past any `&anchor` / `!tag` markers starting at `k`, plus the blanks after them. */
function skipMarkers(s: string, k: number): number {
  while (s[k] === '&' || s[k] === '!') {
    let j = k + 1
    while (j < s.length && !isSpace(s[j])) j++
    while (j < s.length && isSpace(s[j])) j++
    k = j
  }
  return k
}

/** Splits `key: rest` (plain or quoted key). Null when the text is not a mapping entry. */
function splitKey(text: string): { key: string; rest: string } | null {
  const c = text[0]
  if (c === '"' || c === "'") {
    const e = findClose(text, 1, c)
    if (e < 0) return null
    let j = e + 1
    while (j < text.length && isSpace(text[j])) j++
    if (text[j] !== ':' || (j + 1 < text.length && !isSpace(text[j + 1]))) return null
    return { key: unquote(text.slice(1, e), c), rest: text.slice(j + 1).trim() }
  }
  if (c === undefined || '[{|>*%@`&!?'.includes(c)) return null
  for (let i = text.indexOf(':'); i >= 0; i = text.indexOf(':', i + 1)) {
    if (i + 1 === text.length || isSpace(text[i + 1])) {
      if (i === 0) return null
      return { key: text.slice(0, i).trimEnd(), rest: text.slice(i + 1).trim() }
    }
  }
  return null
}

/** Reads one flow collection (`[a, b]`, `{a: 1}`) held in a single string. */
class FlowParser {
  private i = 0

  constructor(private readonly s: string, private readonly take: () => boolean) {}

  parse(): YamlValue {
    return this.node(0)
  }

  private ws(): void {
    while (this.i < this.s.length && isSpace(this.s[this.i])) this.i++
  }

  private node(depth: number): YamlValue {
    if (depth > MAX_DEPTH) throw new FlowAbort()
    this.ws()
    this.i = skipMarkers(this.s, this.i)
    const c = this.s[this.i]
    if (c === '[') return this.seq(depth)
    if (c === '{') return this.map(depth)
    if (c === '"' || c === "'") return this.quoted()
    return resolvePlain(this.plain(false))
  }

  private quoted(): string {
    const q = this.s[this.i]
    const e = findClose(this.s, this.i + 1, q)
    const body = e < 0 ? this.s.slice(this.i + 1) : this.s.slice(this.i + 1, e)
    this.i = e < 0 ? this.s.length : e + 1
    return unquote(body, q)
  }

  private plain(isKey: boolean): string {
    const s = this.s
    const start = this.i
    while (this.i < s.length) {
      const c = s[this.i]
      if (c === ',' || c === '[' || c === ']' || c === '{' || c === '}') break
      if (isKey && c === ':') {
        const next = s[this.i + 1]
        if (next === undefined || isSpace(next) || next === ',' || next === '}' || next === ']') break
      }
      this.i++
    }
    return s.slice(start, this.i).trim()
  }

  private isEnd(c: string | undefined): boolean {
    return c === undefined || c === ',' || c === ']' || c === '}'
  }

  private seq(depth: number): YamlValue[] {
    const arr: YamlValue[] = []
    this.i++
    for (;;) {
      this.ws()
      const c = this.s[this.i]
      if (c === undefined) break
      if (c === ']') {
        this.i++
        break
      }
      if (c === ',') {
        this.i++
        continue
      }
      if (!this.take()) {
        this.i = this.s.length
        break
      }
      const start = this.i
      let v = this.node(depth + 1)
      this.ws()
      if (this.s[this.i] === ':' && (this.isEnd(this.s[this.i + 1]) || isSpace(this.s[this.i + 1]))) {
        // `[a: 1]` is a one-entry mapping
        this.i++
        this.ws()
        const pair = newMap()
        pair[String(v)] = this.isEnd(this.s[this.i]) ? null : this.node(depth + 1)
        v = pair
      }
      arr.push(v)
      if (this.i === start) this.i++
    }
    return arr
  }

  private map(depth: number): Dict {
    const obj = newMap()
    this.i++
    for (;;) {
      this.ws()
      const c = this.s[this.i]
      if (c === undefined) break
      if (c === '}') {
        this.i++
        break
      }
      if (c === ',') {
        this.i++
        continue
      }
      if (!this.take()) {
        this.i = this.s.length
        break
      }
      const start = this.i
      const key = c === '"' || c === "'" ? this.quoted() : this.plain(true)
      this.ws()
      let val: YamlValue = null
      if (this.s[this.i] === ':') {
        this.i++
        this.ws()
        if (!this.isEnd(this.s[this.i])) val = this.node(depth + 1)
      }
      obj[key] = val
      if (this.i === start) this.i++
    }
    return obj
  }
}

/** Parses the lines `[start, end)` of one document. */
class DocParser {
  pos: number
  private cache: Line | null = null
  private cachePos = -1
  private entries = 0

  constructor(
    private readonly lines: string[],
    start: number,
    private end: number,
    private readonly marks: Map<string, number> | null
  ) {
    this.pos = start
  }

  /** Next line that carries content, without consuming it. */
  peek(): Line | null {
    if (this.cachePos === this.pos && this.cache) return this.cache
    while (this.pos < this.end) {
      const raw = this.lines[this.pos]
      let i = 0
      while (raw.charCodeAt(i) === 32) i++
      const c = raw.charCodeAt(i)
      const skip = Number.isNaN(c) || c === 35 || c === 9 || (i === 0 && c === 37)
      if (!skip) {
        const text = stripComment(raw.slice(i))
        if (text !== '') {
          this.cache = { indent: i, text, no: this.pos + 1 }
          this.cachePos = this.pos
          return this.cache
        }
      }
      this.pos++
    }
    return null
  }

  private take(): boolean {
    if (++this.entries <= MAX_ENTRIES) return true
    this.end = this.pos
    this.cachePos = -1
    return false
  }

  private mark(prefix: string, no: number): void {
    if (this.marks && !this.marks.has(prefix)) this.marks.set(prefix, no)
  }

  private skipFrom(indent: number): void {
    for (let l = this.peek(); l && l.indent >= indent; l = this.peek()) this.pos++
  }

  node(minIndent: number, depth: number, prefix: string): YamlValue | undefined {
    const l = this.peek()
    if (!l || l.indent < minIndent) return undefined
    if (depth > MAX_DEPTH) {
      this.skipFrom(l.indent)
      return undefined
    }
    if (isSeqItem(l.text)) return this.seq(l.indent, depth, prefix)
    if (splitKey(l.text)) return this.map(l.indent, depth, prefix)
    this.pos++
    return this.value(l.text, minIndent - 1, depth, prefix, false)
  }

  private map(indent: number, depth: number, prefix: string): Dict {
    const obj = newMap()
    for (;;) {
      const l = this.peek()
      if (!l || l.indent < indent) break
      if (l.indent > indent) {
        this.pos++
        continue
      }
      if (isSeqItem(l.text)) break
      const kv = splitKey(l.text)
      if (!kv) {
        this.pos++
        continue
      }
      if (!this.take()) break
      this.pos++
      const childPrefix = prefix + SEP_KEY + kv.key
      this.mark(childPrefix, l.no)
      obj[kv.key] = this.value(kv.rest, indent, depth, childPrefix, true)
    }
    return obj
  }

  private seq(indent: number, depth: number, prefix: string): YamlValue[] {
    const arr: YamlValue[] = []
    for (;;) {
      const l = this.peek()
      if (!l || l.indent < indent) break
      if (l.indent > indent) {
        this.pos++
        continue
      }
      if (!isSeqItem(l.text)) break
      if (!this.take()) break
      const childPrefix = prefix + SEP_IDX + arr.length
      this.mark(childPrefix, l.no)
      let k = 1
      while (k < l.text.length && isSpace(l.text[k])) k++
      k = skipMarkers(l.text, k)
      const rest = l.text.slice(k)
      let v: YamlValue
      if (rest === '') {
        this.pos++
        const n = this.peek()
        v = n && n.indent > indent ? (this.node(indent + 1, depth + 1, childPrefix) ?? null) : null
      } else if (isSeqItem(rest) || splitKey(rest)) {
        // `- name: x` and `- - a`: re-read this line as if the item's content started at its own column
        this.lines[this.pos] = ' '.repeat(indent + k) + this.lines[this.pos].slice(indent + k)
        this.cachePos = -1
        v = this.node(indent + k, depth + 1, childPrefix) ?? null
      } else {
        this.pos++
        v = this.value(rest, indent, depth, childPrefix, false)
      }
      arr.push(v)
    }
    return arr
  }

  /** The value after `key:` or `- `. `parentIndent` is the indentation of the key or dash. */
  private value(text: string, parentIndent: number, depth: number, prefix: string, inMap: boolean): YamlValue {
    const rest = text.slice(skipMarkers(text, 0))
    if (rest === '') {
      const n = this.peek()
      if (!n) return null
      if (n.indent > parentIndent) return this.node(parentIndent + 1, depth + 1, prefix) ?? null
      if (inMap && n.indent === parentIndent && isSeqItem(n.text)) return this.seq(parentIndent, depth + 1, prefix)
      return null
    }
    const c = rest[0]
    if ((c === '|' || c === '>') && /^[|>][+-]?[1-9]?[+-]?$/.test(rest)) return this.block(rest, parentIndent)
    if (c === '[' || c === '{') return this.flow(rest, parentIndent)
    if (c === '"' || c === "'") return this.quoted(rest, parentIndent)
    if (c === '*') return rest
    let out = rest
    for (let n = this.peek(); n && n.indent > parentIndent; n = this.peek()) {
      out += ' ' + n.text
      this.pos++
    }
    return resolvePlain(out)
  }

  private block(header: string, parentIndent: number): string {
    const literal = header[0] === '|'
    const chomp = header.includes('-') ? '-' : header.includes('+') ? '+' : ''
    const digit = /[1-9]/.exec(header)
    let blockIndent = digit ? Math.max(parentIndent, 0) + Number(digit[0]) : -1
    const out: string[] = []
    let p = this.pos
    while (p < this.end) {
      const raw = this.lines[p]
      let i = 0
      while (raw.charCodeAt(i) === 32) i++
      if (i >= raw.length) {
        out.push('')
        p++
        continue
      }
      if (blockIndent < 0) {
        if (i <= parentIndent) break
        blockIndent = i
      } else if (i < blockIndent) break
      out.push(raw.slice(blockIndent))
      p++
    }
    this.pos = p
    let trailing = 0
    while (trailing < out.length && out[out.length - 1 - trailing] === '') trailing++
    const body = out.slice(0, out.length - trailing)
    if (body.length === 0) return ''
    const text = literal ? body.join('\n') : fold(body)
    return text + (chomp === '-' ? '' : chomp === '+' ? '\n'.repeat(trailing + 1) : '\n')
  }

  private flow(first: string, parentIndent: number): YamlValue {
    const st = { depth: 0, quote: '' }
    scanFlow(first, st)
    let text = first
    const cap = parentIndent < 0 ? MAX_ROOT_FLOW_LINES : MAX_CONTINUATION
    for (let joined = 1; (st.depth > 0 || st.quote) && joined < cap && this.pos < this.end; joined++) {
      const raw = this.lines[this.pos]
      const t = raw.trim()
      if (t !== '' && indentOf(raw) <= parentIndent) break
      this.pos++
      if (t === '') continue
      const seg = st.quote ? t : stripComment(t, true)
      if (seg === '') continue
      text += ' ' + seg
      scanFlow(seg, st)
    }
    try {
      return new FlowParser(text, () => this.take()).parse()
    } catch (e) {
      if (e instanceof FlowAbort) return text
      throw e
    }
  }

  private quoted(first: string, parentIndent: number): string {
    const q = first[0]
    let e = findClose(first, 1, q)
    if (e >= 0) return unquote(first.slice(1, e), q)
    // the scalar continues on the following, more indented lines; line breaks fold into spaces
    let body = first.slice(1)
    for (let joined = 0; e < 0 && joined < MAX_CONTINUATION && this.pos < this.end; joined++) {
      const raw = this.lines[this.pos]
      const t = raw.trim()
      if (t !== '' && indentOf(raw) <= parentIndent) break
      this.pos++
      e = t === '' ? -1 : findClose(t, 0, q)
      const piece = e >= 0 ? t.slice(0, e) : t
      body += t === '' ? '\n' : (body.endsWith('\n') ? '' : ' ') + piece
    }
    return unquote(body, q)
  }
}

function indentOf(raw: string): number {
  let i = 0
  while (raw.charCodeAt(i) === 32) i++
  return i
}

/** Folds a `>` block: single line breaks become spaces, blank lines stay, more-indented lines keep their breaks. */
function fold(lines: string[]): string {
  let out = ''
  let blanks = 0
  let prevMore = false
  let have = false
  for (const line of lines) {
    if (line === '') {
      blanks++
      continue
    }
    const more = isSpace(line[0])
    if (!have) out = '\n'.repeat(blanks) + line
    else if (more || prevMore) out += '\n'.repeat(blanks + 1) + line
    else out += blanks > 0 ? '\n'.repeat(blanks) + line : ' ' + line
    blanks = 0
    prevMore = more
    have = true
  }
  return out
}

function hasContent(lines: string[], start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const t = lines[i].trim()
    if (t !== '' && t[0] !== '#' && t[0] !== '%') return true
  }
  return false
}

function splitDocs(lines: string[]): Array<{ start: number; end: number }> {
  const docs: Array<{ start: number; end: number }> = []
  let start = 0
  for (let i = 0; i < lines.length; i++) {
    const s = lines[i]
    const marker = s.startsWith('---') ? 3 : s.startsWith('...') ? 3 : 0
    if (!marker || (s.length > 3 && !isSpace(s[3]))) continue
    docs.push({ start, end: i })
    const rest = s[0] === '-' ? s.slice(3).trim() : ''
    if (rest !== '' && rest[0] !== '#') {
      lines[i] = rest
      start = i
    } else start = i + 1
  }
  docs.push({ start, end: lines.length })
  return docs.filter((d) => hasContent(lines, d.start, d.end))
}

function mergeRoot(root: YamlValue | undefined, next: YamlValue | undefined): YamlValue | undefined {
  if (root === undefined) return next
  if (next === undefined) return root
  if (Array.isArray(root) && Array.isArray(next)) return root.concat(next)
  if (root && next && typeof root === 'object' && typeof next === 'object' && !Array.isArray(root) && !Array.isArray(next)) {
    for (const k of Object.keys(next)) root[k] = next[k]
  }
  return root
}

function parseDoc(lines: string[], start: number, end: number, marks: Map<string, number> | null): YamlValue {
  const p = new DocParser(lines, start, end, marks)
  let root: YamlValue | undefined
  for (let l = p.peek(); l; l = p.peek()) {
    const before = p.pos
    if (marks && !marks.has('')) marks.set('', l.no)
    if (/^(?:[&!]\S*\s*)+$/.test(l.text)) p.pos++
    else root = mergeRoot(root, p.node(0, 0, ''))
    if (p.pos === before) p.pos++
  }
  return root === undefined ? null : root
}

function parseAll(text: string, withLines: boolean): { docs: YamlValue[]; marks: Array<Map<string, number>> } {
  const docs: YamlValue[] = []
  const marks: Array<Map<string, number>> = []
  try {
    const src = (text.length > MAX_CHARS ? text.slice(0, MAX_CHARS) : text).replace(/^\ufeff/, '')
    const lines = src.split('\n')
    for (let i = 0; i < lines.length; i++) if (lines[i].endsWith('\r')) lines[i] = lines[i].slice(0, -1)
    for (const d of splitDocs(lines)) {
      const m = withLines ? new Map<string, number>() : null
      let value: YamlValue = null
      try {
        value = parseDoc(lines, d.start, d.end, m)
      } catch {
        // a document the reader cannot handle is reported as empty rather than failing the whole file
      }
      docs.push(value)
      if (m) marks.push(m)
    }
  } catch {
    // nothing sensible to return for text that cannot even be split into lines
  }
  return { docs, marks }
}

/** Best-effort YAML subset parser. One entry per document (`---` separated). Never throws; unparseable regions are skipped. */
export function parseYaml(text: string): YamlValue[] {
  return parseAll(text, false).docs
}

function keyOf(path: ReadonlyArray<string | number>, n: number): string {
  let k = ''
  for (let i = 0; i < n; i++) k += typeof path[i] === 'number' ? SEP_IDX + path[i] : SEP_KEY + path[i]
  return k
}

/**
 * Like `parseYaml`, plus where things sit. `lineOf(doc, path)` is the 1-based line where the key (or sequence item) at
 * that path first appears; when the path is not found (for example, inside a flow collection) the nearest ancestor's
 * line is returned, and 0 when nothing matches.
 */
export function parseYamlWithLines(text: string): { docs: YamlValue[]; lineOf: (docIndex: number, path: Array<string | number>) => number } {
  const { docs, marks } = parseAll(text, true)
  return {
    docs,
    lineOf: (docIndex, path) => {
      const m = marks[docIndex]
      if (!m) return 0
      for (let n = path.length; n >= 0; n--) {
        const line = m.get(keyOf(path, n))
        if (line !== undefined) return line
      }
      return 0
    }
  }
}
