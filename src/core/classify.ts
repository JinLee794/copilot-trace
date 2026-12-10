// Maps a recorded tool call to a display step. Pure and defensive: arguments come from an untrusted log
// and may have any shape. Nothing here executes or fetches anything named in the log.
import type { StepKind } from './types'
import { diffStats, splitLines } from './diff'
import { basename } from './paths'
import { clip, firstLine, plainTitle, redactText } from './sanitize'

export interface ToolCall {
  name: string
  args: unknown
  mcpServer?: string
  toolTitle?: string
}

export interface PerFile {
  path: string
  add: number
  del: number
}

export interface Classified {
  kind: StepKind
  op: string
  title: string
  detail?: string
  /** Raw paths as recorded; the importer relativises them. */
  paths: string[]
  housekeeping: boolean
  lines?: { add: number; del: number }
  perFile?: PerFile[]
  choices?: string[]
  skillName?: string
  agentType?: string
  command?: string
}

type Rec = Record<string, unknown>

const READ = new Set([
  'view',
  'read',
  'read_file',
  'readfile',
  'view_file',
  'open_file',
  'cat',
  'ls',
  'list_dir',
  'list_directory'
])
const EDIT = new Set([
  'edit',
  'create',
  'write',
  'write_file',
  'writefile',
  'create_file',
  'edit_file',
  'update_file',
  'delete_file',
  'str_replace',
  'str_replace_editor',
  'str_replace_based_edit_tool',
  'apply_patch',
  'applypatch',
  'multi_edit',
  'multiedit',
  'insert',
  'replace_in_file'
])
const SHELL = new Set([
  'bash',
  'powershell',
  'pwsh',
  'shell',
  'sh',
  'cmd',
  'terminal',
  'run_command',
  'execute_command',
  'run_terminal_cmd',
  'run_in_terminal',
  'write_bash',
  'write_powershell'
])
const SEARCH = new Set([
  'grep',
  'glob',
  'rg',
  'find',
  'ripgrep',
  'search',
  'file_search',
  'grep_search',
  'codebase_search',
  'semantic_code_search',
  'web_search',
  'web_fetch',
  'fetch',
  'lsp'
])
const AGENT = new Set([
  'task',
  'read_agent',
  'write_agent',
  'list_agents',
  'create_session',
  'send_session_message',
  'open_pr_session',
  'open_issue_session',
  'archive_session',
  'fork_session',
  'get_session',
  'get_sessions_status',
  'list_sessions_and_chats',
  'navigate_to',
  'relay_session_input',
  'answer_session_input',
  'respond_to_session_plan_v2'
])
const ASK = new Set(['ask_user', 'askuser', 'ask_question', 'ask_questions', 'request_user_input'])

/** Chatty bookkeeping tools. Hidden by default, still listed and searchable. */
export const HOUSEKEEPING = new Set([
  'report_intent',
  'update_todo',
  'manage_todo_list',
  'todo_write',
  'store_memory',
  'vote_memory',
  'tool_search_tool',
  'rename_session',
  'rename_branch',
  'sql',
  'session_store_sql',
  'read_bash',
  'list_bash',
  'stop_bash',
  'read_powershell',
  'list_powershell',
  'stop_powershell'
])

export const PATH_KEYS = ['path', 'file_path', 'filePath', 'file', 'filename', 'target_file', 'notebook_path', 'relative_path']
export const OLD_KEYS = ['old_str', 'old_string', 'oldString', 'oldText', 'old_text']
export const NEW_KEYS = ['new_str', 'new_string', 'newString', 'newText', 'new_text']
export const FILE_TEXT_KEYS = ['file_text', 'content', 'contents', 'text', 'file_content']
export const PATCH_KEYS = ['input', 'patch', 'diff']

function asRec(v: unknown): Rec {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : {}
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v : undefined
}

function anyStr(rec: Rec, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = rec[k]
    if (typeof v === 'string') return v
  }
  return undefined
}

function pathArgs(a: Rec, plural = false): string[] {
  const out: string[] = []
  const push = (v: unknown) => {
    if (typeof v === 'string' && v.length > 0 && v.length < 600 && !out.includes(v)) out.push(v)
  }
  for (const k of PATH_KEYS) push(a[k])
  if (plural) {
    const list = a.paths
    if (Array.isArray(list)) for (const v of list.slice(0, 20)) push(v)
    else push(list)
  }
  return out
}

function safe(text: string, max: number): string {
  return clip(redactText(text), max)
}

function lineRange(a: Rec): string {
  const r = a.view_range ?? a.viewRange ?? a.range
  if (Array.isArray(r) && typeof r[0] === 'number') {
    const end = typeof r[1] === 'number' && r[1] >= 0 ? String(r[1]) : 'end'
    return ` · lines ${r[0]}–${end}`
  }
  return ''
}

export function isHousekeepingTool(name: string): boolean {
  return HOUSEKEEPING.has(name.toLowerCase())
}

export function classifyTool(call: ToolCall): Classified {
  const name = call.name || 'unknown'
  const n = name.toLowerCase()
  const a = asRec(call.args)
  const housekeeping = HOUSEKEEPING.has(n)

  if (ASK.has(n)) return classifyAsk(a)
  if (n === 'skill') {
    const skillName = str(a.skill) ?? str(a.name)
    return {
      kind: 'skill',
      op: 'skill',
      title: skillName ? `Skill: ${safe(skillName, 80)}` : 'Skill invoked',
      paths: [],
      housekeeping: false,
      skillName: skillName ? safe(skillName, 80) : undefined
    }
  }
  if (n === 'str_replace_editor' || n === 'str_replace_based_edit_tool') {
    const command = str(a.command)?.toLowerCase()
    if (command === 'view') return classifyRead('view', a)
    return classifyEdit(command ?? 'edit', a)
  }
  if (READ.has(n)) return classifyRead(n, a)
  if (EDIT.has(n)) return classifyEdit(n, a)
  if (SHELL.has(n) || HOUSEKEEPING_SHELL.has(n)) return classifyShell(n, a, housekeeping)
  if (AGENT.has(n)) return classifyAgent(n, a)
  if (SEARCH.has(n)) return classifySearch(n, a, housekeeping)
  return classifyOther(name, n, a, call, housekeeping)
}

const HOUSEKEEPING_SHELL = new Set(['read_bash', 'list_bash', 'stop_bash', 'read_powershell', 'list_powershell', 'stop_powershell'])

function classifyAsk(a: Rec): Classified {
  const message = str(a.message) ?? str(a.question) ?? str(a.prompt)
  return {
    kind: 'input',
    op: 'question',
    title: message ? safe(plainTitle(message, 120), 140) : 'Question for the user',
    detail: message ? safe(message, 2000) : undefined,
    paths: [],
    housekeeping: false,
    choices: choicesFrom(a.requestedSchema ?? a.schema ?? a.choices ?? a.options)
  }
}

export function choicesFrom(schema: unknown): string[] {
  const out: string[] = []
  const add = (v: unknown) => {
    if (out.length >= 8) return
    const text = typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : undefined
    if (!text) return
    const clean = safe(text.replace(/\s+/g, ' ').trim(), 80)
    if (clean && !out.includes(clean)) out.push(clean)
  }
  const fromSpec = (spec: Rec, depth: number) => {
    if (depth > 2) return
    const alt = Array.isArray(spec.oneOf) ? spec.oneOf : Array.isArray(spec.anyOf) ? spec.anyOf : undefined
    if (alt) {
      for (const o of alt.slice(0, 12)) {
        const r = asRec(o)
        add(r.title ?? r.const ?? r.description)
      }
      return
    }
    if (Array.isArray(spec.enum)) {
      const names = Array.isArray(spec.enumNames) ? spec.enumNames : undefined
      spec.enum.slice(0, 12).forEach((v, i) => add(names?.[i] ?? v))
      return
    }
    if (spec.type === 'boolean') {
      add('Yes')
      add('No')
      return
    }
    if (spec.type === 'array') fromSpec(asRec(spec.items), depth + 1)
  }
  if (Array.isArray(schema)) {
    for (const v of schema.slice(0, 12)) add(asRec(v).title ?? asRec(v).label ?? v)
    return out
  }
  const props = asRec(asRec(schema).properties)
  for (const spec of Object.values(props).slice(0, 12)) fromSpec(asRec(spec), 0)
  return out
}

function classifyRead(op: string, a: Rec): Classified {
  const paths = pathArgs(a, true)
  const primary = paths[0]
  const title = primary ? `Read ${safe(basename(primary), 90)}${lineRange(a)}` : `Read (${op})`
  return { kind: 'read', op, title, paths, housekeeping: false }
}

function classifyEdit(op: string, a: Rec): Classified {
  const patchText = anyStr(a, PATCH_KEYS)
  if (op.includes('patch') || (patchText && /^\*\*\* (Begin|Update|Add|Delete)|^diff --git|^--- /m.test(patchText.slice(0, 2000)))) {
    const perFile = parsePatch(patchText ?? '')
    const paths = perFile.map((f) => f.path)
    const add = perFile.reduce((s, f) => s + f.add, 0)
    const del = perFile.reduce((s, f) => s + f.del, 0)
    const title =
      perFile.length === 1 ? `Patch ${safe(basename(perFile[0].path), 90)}` : perFile.length > 1 ? `Patch ${perFile.length} files` : 'Apply patch'
    return { kind: 'edit', op: 'patch', title, paths, housekeeping: false, lines: perFile.length ? { add, del } : undefined, perFile }
  }
  const paths = pathArgs(a)
  const primary = paths[0]
  const created = op === 'create' || op === 'create_file' || op === 'write' || op === 'write_file' || op === 'writefile'
  const oldS = anyStr(a, OLD_KEYS)
  const newS = anyStr(a, NEW_KEYS)
  let lines: { add: number; del: number } | undefined
  if (oldS !== undefined || newS !== undefined) {
    lines = diffStats(oldS ?? '', newS ?? '')
  } else {
    const text = anyStr(a, FILE_TEXT_KEYS)
    if (text !== undefined) lines = { add: splitLines(text).length, del: 0 }
  }
  const verb = created ? 'Create' : op === 'delete_file' ? 'Delete' : 'Edit'
  const title = primary ? `${verb} ${safe(basename(primary), 90)}` : `${verb} (${op})`
  const perFile = primary && lines ? [{ path: primary, add: lines.add, del: lines.del }] : undefined
  return { kind: 'edit', op: created ? 'create' : op, title, paths, housekeeping: false, lines, perFile }
}

function classifyShell(n: string, a: Rec, housekeeping: boolean): Classified {
  const command = anyStr(a, ['command', 'cmd', 'script', 'input'])
  const description = str(a.description)
  const aux = n.startsWith('read_') || n.startsWith('stop_') || n.startsWith('list_') || n.startsWith('write_')
  let title: string
  if (aux) {
    const verb = n.startsWith('read_') ? 'Read shell output' : n.startsWith('stop_') ? 'Stop shell' : n.startsWith('list_') ? 'List shells' : 'Send input to shell'
    title = verb
  } else if (description) {
    title = safe(firstLine(description, 110), 130)
  } else if (command) {
    title = safe(firstLine(command, 110), 130)
  } else {
    title = 'Shell command'
  }
  return {
    kind: 'command',
    op: n,
    title,
    detail: command ? safe(command, 1500) : undefined,
    paths: [],
    housekeeping,
    command: command ? safe(command, 600) : undefined
  }
}

function classifySearch(n: string, a: Rec, housekeeping: boolean): Classified {
  const pattern = str(a.pattern) ?? str(a.query) ?? str(a.regex)
  if (n === 'web_fetch' || n === 'fetch') {
    const url = str(a.url)
    return {
      kind: 'search',
      op: n,
      title: url ? `Fetch ${safe(hostAndPath(url), 100)}` : 'Fetch page',
      detail: url ? safe(url, 600) : undefined,
      paths: [],
      housekeeping
    }
  }
  if (n === 'web_search') {
    return { kind: 'search', op: n, title: pattern ? `Web search: ${safe(firstLine(pattern, 100), 120)}` : 'Web search', detail: pattern ? safe(pattern, 800) : undefined, paths: [], housekeeping }
  }
  if (n === 'glob') {
    return { kind: 'search', op: n, title: pattern ? `Find files ${safe(pattern, 90)}` : 'Find files', detail: scopeDetail(a), paths: [], housekeeping }
  }
  if (n === 'lsp') {
    const file = str(a.file)
    const operation = str(a.operation) ?? 'query'
    return { kind: 'search', op: n, title: `LSP ${safe(operation, 30)}${file ? ` · ${safe(basename(file), 60)}` : ''}`, paths: file ? [file] : [], housekeeping }
  }
  return {
    kind: 'search',
    op: n,
    title: pattern ? `Search “${safe(firstLine(pattern, 80), 100)}”` : 'Search',
    detail: scopeDetail(a),
    paths: [],
    housekeeping
  }
}

function scopeDetail(a: Rec): string | undefined {
  const parts: string[] = []
  const scope = Array.isArray(a.paths) ? a.paths.filter((p) => typeof p === 'string').slice(0, 5).join(', ') : str(a.paths) ?? str(a.path)
  if (scope) parts.push(`in ${scope}`)
  const glob = str(a.glob) ?? str(a.include)
  if (glob) parts.push(`glob ${glob}`)
  const type = str(a.type)
  if (type) parts.push(`type ${type}`)
  return parts.length ? safe(parts.join(' · '), 400) : undefined
}

function hostAndPath(url: string): string {
  const m = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)([^?#]*)/i.exec(url.trim())
  if (!m) return firstLine(url, 80)
  const host = m[1].replace(/^[^@]*@/, '')
  const path = m[2] && m[2] !== '/' ? m[2] : ''
  return `${host}${path.length > 50 ? `${path.slice(0, 49)}…` : path}`
}

function classifyAgent(n: string, a: Rec): Classified {
  if (n === 'task') {
    const label = str(a.description) ?? str(a.name) ?? 'Sub-agent'
    const prompt = str(a.prompt)
    return {
      kind: 'agent',
      op: 'task',
      title: `Agent: ${safe(plainTitle(label, 90), 110)}`,
      detail: prompt ? safe(prompt, 800) : undefined,
      paths: [],
      housekeeping: false,
      agentType: str(a.agent_type)
    }
  }
  const nice = n.replace(/_/g, ' ')
  return { kind: 'agent', op: n, title: nice.charAt(0).toUpperCase() + nice.slice(1), paths: [], housekeeping: n.startsWith('get_') || n.startsWith('list_') || n === 'navigate_to' }
}

function classifyOther(name: string, n: string, a: Rec, call: ToolCall, housekeeping: boolean): Classified {
  if (n === 'task_complete') {
    const summary = str(a.summary)
    return { kind: 'other', op: 'complete', title: summary ? `Task complete: ${safe(plainTitle(summary, 100), 120)}` : 'Task complete', detail: summary ? safe(summary, 1500) : undefined, paths: [], housekeeping: false }
  }
  if (n === 'report_intent') {
    const intent = str(a.intent)
    return { kind: 'other', op: n, title: intent ? `Intent: ${safe(intent, 100)}` : 'Report intent', paths: [], housekeeping }
  }
  const searchy = /search|find|query|lookup/i.test(name) && !housekeeping
  const lead = ['query', 'url', 'path', 'name', 'title', 'message', 'description', 'prompt', 'summary']
    .map((k) => str(a[k]))
    .find((v): v is string => !!v)
  const label = call.toolTitle ? safe(call.toolTitle, 60) : safe(name, 60)
  const argPreview = Object.keys(a).length ? safe(JSON.stringify(a), 500) : undefined
  return {
    kind: searchy ? 'search' : 'other',
    op: n,
    title: lead ? `${label}: ${safe(firstLine(lead, 80), 100)}` : label,
    detail: argPreview,
    paths: [],
    housekeeping
  }
}

/** Per-file line counts from an `apply_patch` style envelope or a unified diff. */
export function parsePatch(text: string): PerFile[] {
  const out: PerFile[] = []
  let cur: PerFile | undefined
  const lines = text.slice(0, 400_000).split(/\r?\n/)
  const envelope = lines.some((l) => l.startsWith('*** Update File:') || l.startsWith('*** Add File:') || l.startsWith('*** Delete File:'))
  for (const line of lines) {
    if (envelope) {
      const m = /^\*\*\* (?:Update|Add|Delete) File:\s*(.+)$/.exec(line)
      if (m) {
        cur = { path: m[1].trim(), add: 0, del: 0 }
        out.push(cur)
        continue
      }
      if (line.startsWith('***')) continue
      if (!cur) continue
      if (line.startsWith('+')) cur.add++
      else if (line.startsWith('-')) cur.del++
    } else {
      const m = /^\+\+\+ (?:b\/)?(.+?)(?:\t.*)?$/.exec(line)
      if (m && m[1] !== '/dev/null') {
        cur = { path: m[1].trim(), add: 0, del: 0 }
        out.push(cur)
        continue
      }
      if (line.startsWith('--- ') || line.startsWith('diff ') || line.startsWith('index ')) continue
      if (!cur) continue
      if (line.startsWith('+')) cur.add++
      else if (line.startsWith('-')) cur.del++
    }
  }
  return out.slice(0, 200)
}
