// Reads the flat `key: value` lines of a workspace.yaml. Nested blocks, lists and block scalars are skipped on
// purpose: only a few scalar fields are needed and nothing in the file is ever interpreted as more than text.

const LINE = /^([A-Za-z0-9_.-]{1,64}):(?:[ \t]+(.*))?$/

export function parseFlatYaml(text: string, maxValueChars = 400): Record<string, string> {
  const out: Record<string, string> = Object.create(null)
  for (const raw of text.split(/\r?\n/)) {
    if (raw === '' || /^\s/.test(raw) || raw.startsWith('#') || raw.startsWith('-')) continue
    const match = LINE.exec(raw)
    if (!match) continue
    const key = match[1]
    if (key in out) continue
    let value = (match[2] ?? '').trim()
    if (/^[|>][+-]?$/.test(value)) continue
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      try {
        value = String(JSON.parse(value))
      } catch {
        value = value.slice(1, -1)
      }
    } else if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
      value = value.slice(1, -1).replace(/''/g, "'")
    } else {
      value = value.replace(/\s+#.*$/, '')
    }
    out[key] = value.slice(0, maxValueChars)
  }
  return out
}
