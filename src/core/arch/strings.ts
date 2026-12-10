// A line-level guard for detectors that read code with regular expressions: is a match really code, or is it text
// inside a quoted string? Test fixtures and sample files embed source as strings ("const r = require('./x')"), and those
// must not become imports, routes or calls on the map.
//
// It looks only at the line the match is on. A string that opened on an earlier line (a multi-line template literal) is
// the caller's business; the import reader already blanks those.

export interface QuoteOptions {
  /** `#` starts a comment (Python, Ruby, shell). */
  hash?: boolean
}

/** True when `index` of `line` lies inside a `'...'`, `"..."` or backtick string that started earlier on the same line. */
export function insideQuotes(line: string, index: number, options: QuoteOptions = {}): boolean {
  let quote = ''
  const end = Math.min(index, line.length)
  for (let i = 0; i < end; i++) {
    const c = line.charCodeAt(i)
    if (quote !== '') {
      if (c === 92) i++
      else if (line[i] === quote) quote = ''
      continue
    }
    if (c === 34 || c === 39 || c === 96) quote = line[i] as string
    else if (c === 47 && line.charCodeAt(i + 1) === 47) return false
    else if (c === 35 && options.hash) return false
  }
  return quote !== ''
}
