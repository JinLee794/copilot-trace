// Finds the links in a pull-request-level comment that name one of the pull request's changed files. Pure and conservative:
// a link counts only when it is an explicit https link into this pull request's own repositories and the file it names is
// exactly one of the changed files, by path (a permalink to a file at a commit) or by the SHA-256 of the path (the anchor
// GitHub puts on a file in a commit's diff). Prose is never read: a path written in a sentence or a table cell, a branch
// link, the mutable "Files changed" tab, an anchor that matches no changed path and a link into another repository all
// stay unplaced. Nothing here reads a commit, so a mention says where a comment pointed, never that what it said is true.
import { PR_LIMITS, type PrFileMention } from './pr'

export interface MentionContext {
  /** Lower-case host of the pull request; a link must use exactly this host. */
  host: string
  /** Lower-case `owner/repo` names a link may point into: the base repository and, for a fork, the head repository. */
  repos: ReadonlySet<string>
  /** The pull request's number, for `/pull/N/commits/<sha>` links. */
  prNumber: number
  /** Names a link may use (current paths and, for renames, previous ones) mapped to the changed file they belong to. */
  paths: ReadonlyMap<string, string>
  /** The SHA-256 (hex) of a name in `paths`, which is how GitHub names a file in a diff anchor, mapped to that name. */
  hashes: ReadonlyMap<string, string>
}

export interface MentionInput {
  host: string
  repos: readonly string[]
  prNumber: number
  files: readonly { path: string; oldPath?: string }[]
  /** Hex SHA-256 of the UTF-8 text. The caller supplies it so this module stays free of Node and DOM APIs. */
  sha256: (text: string) => string
}

/**
 * A name that belongs to two different changed files (a file renamed away and another created under its old name, say)
 * could mean either, so it is left out and links that use it stay unplaced.
 */
export function buildMentionContext(input: MentionInput): MentionContext {
  const owners = new Map<string, Set<string>>()
  const claim = (name: string, path: string): void => {
    const known = owners.get(name)
    if (known) known.add(path)
    else owners.set(name, new Set([path]))
  }
  for (const file of input.files) {
    claim(file.path, file.path)
    if (file.oldPath) claim(file.oldPath, file.path)
  }
  const paths = new Map<string, string>()
  const hashes = new Map<string, string>()
  for (const [name, who] of owners) {
    if (who.size !== 1) continue
    paths.set(name, [...who][0])
    hashes.set(input.sha256(name), name)
  }
  return { host: input.host.toLowerCase(), repos: new Set(input.repos.map((repo) => repo.toLowerCase())), prNumber: input.prNumber, paths, hashes }
}

export interface Mentions {
  mentions: PrFileMention[]
  /** Verifiable links beyond `PR_LIMITS.maxMentions`. */
  omitted: number
}

const MAX_URL = 800
const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i
/** `#L12`, `#L12-L18`, with GitHub's optional `C3` column marks. */
const BLOB_LINES = /^L(\d{1,7})(?:C\d{1,5})?(?:-L(\d{1,7})(?:C\d{1,5})?)?$/
/** `#diff-<sha256 of the path>`, then optionally `R157` or `L12-R20`: a side letter and a line, and a second one for a range. */
const DIFF_ANCHOR = /^diff-([0-9a-fA-F]{64})(?:([LR])(\d{1,7})(?:-([LR])(\d{1,7}))?)?$/
/** What ends a link in prose and markup: white space, angle brackets, a double quote or a backtick. */
const ENDS_LINK = /[\s<>"`]/
const TRAILING_PUNCTUATION = '.,;:!?'

interface Lines {
  side: 'LEFT' | 'RIGHT' | null
  line: number | null
  endLine: number | null
}

const NO_LINES: Lines = { side: null, line: null, endLine: null }

function span(side: Lines['side'], from: number, to: number | null): Lines {
  if (from < 1) return NO_LINES
  if (to === null || to === from) return { side, line: from, endLine: null }
  return to > from ? { side, line: from, endLine: to } : NO_LINES
}

/**
 * Every `https://` occurrence read up to the character that ends a link. A `)` that closes a markdown link or a
 * parenthesis around the link ends it; one that matches a `(` inside the link (a Next.js `(group)` folder) does not.
 */
function* links(text: string): Generator<string> {
  const start = /https:\/\//gi
  for (let hit = start.exec(text); hit !== null; hit = start.exec(text)) {
    const limit = Math.min(text.length, hit.index + MAX_URL + 1)
    let depth = 0
    let end = hit.index
    for (; end < limit; end++) {
      const ch = text[end]
      if (ENDS_LINK.test(ch)) break
      if (ch === '(') depth += 1
      else if (ch === ')') {
        if (depth === 0) break
        depth -= 1
      } else if (ch === ']' && text[end + 1] === '(') break
    }
    while (end > hit.index && TRAILING_PUNCTUATION.includes(text[end - 1])) end -= 1
    yield text.slice(hit.index, end)
  }
}

function decodeName(segments: readonly string[]): string | null {
  if (segments.length === 0) return null
  const decoded: string[] = []
  for (const segment of segments) {
    let text: string
    try {
      text = decodeURIComponent(segment)
    } catch {
      return null
    }
    if (text === '' || text.includes('/')) return null
    decoded.push(text)
  }
  return decoded.join('/')
}

function blobMention(href: string, parts: readonly string[], fragment: string, ctx: MentionContext): PrFileMention | null {
  const commitSha = parts[4]
  if (!FULL_SHA.test(commitSha)) return null
  const name = decodeName(parts.slice(5))
  const path = name === null ? undefined : ctx.paths.get(name)
  if (name === null || path === undefined) return null
  const found = BLOB_LINES.exec(fragment)
  const lines = found ? span(null, Number(found[1]), found[2] === undefined ? null : Number(found[2])) : NO_LINES
  return { url: href, kind: 'blob', commitSha: commitSha.toLowerCase(), path, previousPath: path === name ? null : name, ...lines }
}

function commitMention(href: string, parts: readonly string[], fragment: string, ctx: MentionContext): PrFileMention | null {
  let commitSha: string | undefined
  let rest: readonly string[]
  if (parts[3] === 'commit') {
    commitSha = parts[4]
    rest = parts.slice(5)
  } else if (parts[3] === 'pull' && parts[4] === String(ctx.prNumber) && parts[5] === 'commits') {
    commitSha = parts[6]
    rest = parts.slice(7)
  } else return null
  if (commitSha === undefined || !FULL_SHA.test(commitSha) || rest.length > 1 || (rest.length === 1 && rest[0] !== '')) return null
  const anchor = DIFF_ANCHOR.exec(fragment)
  if (anchor === null) return null
  const name = ctx.hashes.get(anchor[1].toLowerCase())
  const path = name === undefined ? undefined : ctx.paths.get(name)
  if (name === undefined || path === undefined) return null
  // A range that starts on one side and ends on the other has no single line to name.
  const lines =
    anchor[2] === undefined || (anchor[4] !== undefined && anchor[4] !== anchor[2])
      ? NO_LINES
      : span(anchor[2] === 'L' ? 'LEFT' : 'RIGHT', Number(anchor[3]), anchor[5] === undefined ? null : Number(anchor[5]))
  return { url: href, kind: 'commit-diff', commitSha: commitSha.toLowerCase(), path, previousPath: path === name ? null : name, ...lines }
}

function toMention(raw: string, ctx: MentionContext): PrFileMention | null {
  if (raw.length > MAX_URL) return null
  let url: URL
  try {
    url = new URL(raw.replace(/&amp;/g, '&'))
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.port !== '' || url.hostname !== ctx.host || url.href.length > MAX_URL) return null
  const parts = url.pathname.split('/')
  if (parts.length < 5 || parts[0] !== '' || !ctx.repos.has(`${parts[1]}/${parts[2]}`.toLowerCase())) return null
  const fragment = url.hash.startsWith('#') ? url.hash.slice(1) : ''
  return parts[3] === 'blob' ? blobMention(url.href, parts, fragment, ctx) : commitMention(url.href, parts, fragment, ctx)
}

/** The distinct file links in `text`, at most `PR_LIMITS.maxMentions`, in the order the text has them. */
export function extractMentions(text: string, ctx: MentionContext): Mentions {
  const mentions: PrFileMention[] = []
  const seen = new Set<string>()
  let omitted = 0
  for (const raw of links(text.slice(0, PR_LIMITS.bodyChars))) {
    const mention = toMention(raw, ctx)
    if (mention === null || seen.has(mention.url)) continue
    seen.add(mention.url)
    if (mentions.length < PR_LIMITS.maxMentions) mentions.push(mention)
    else omitted += 1
  }
  return { mentions, omitted }
}
