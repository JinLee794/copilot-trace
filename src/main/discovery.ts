// Finds Copilot session logs on disk. Only metadata is read: file size and time, plus a few flat fields of workspace.yaml.
// Nothing is opened for writing and no log content is read here.
import { open, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename as nodeBasename, dirname, join } from 'node:path'
import { redactHome } from '../core/paths'
import { parseFlatYaml } from '../core/yaml'
import type { SessionSummary } from '../core/types'

export const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
export const MAX_LISTED_SESSIONS = 250
const WORKSPACE_FILE_LIMIT = 16 * 1024
const STAT_CONCURRENCY = 64
const YAML_CONCURRENCY = 16

export function defaultSessionRoot(): string {
  const override = process.env.TRACE_SESSION_ROOT
  return override && override.trim() !== '' ? override : join(homedir(), '.copilot', 'session-state')
}

export interface WorkspaceInfo {
  name?: string
  cwd?: string
  gitRoot?: string
  repository?: string
  branch?: string
  createdAt?: number
  updatedAt?: number
}

export interface DiscoveredList {
  rootLabel: string
  total: number
  sessions: SessionSummary[]
}

export function eventsPathFor(root: string, id: string): string | null {
  return SESSION_ID.test(id) ? join(root, id, 'events.jsonl') : null
}

/** Reads the few scalar fields of `<dir>/workspace.yaml`. Missing or unreadable files give an empty result. */
export async function readWorkspaceInfo(dir: string): Promise<WorkspaceInfo> {
  let text = ''
  try {
    const handle = await open(join(dir, 'workspace.yaml'), 'r')
    try {
      const buffer = Buffer.alloc(WORKSPACE_FILE_LIMIT)
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
      text = buffer.subarray(0, bytesRead).toString('utf8')
    } finally {
      await handle.close()
    }
  } catch {
    return {}
  }
  const yaml = parseFlatYaml(text)
  const time = (value: string | undefined): number | undefined => {
    if (!value) return undefined
    const ms = Date.parse(value)
    return Number.isFinite(ms) ? ms : undefined
  }
  return {
    name: yaml.name || undefined,
    cwd: yaml.cwd || undefined,
    gitRoot: yaml.git_root || undefined,
    repository: yaml.repository || undefined,
    branch: yaml.branch || undefined,
    createdAt: time(yaml.created_at),
    updatedAt: time(yaml.updated_at)
  }
}

export function summaryTitle(id: string, info: WorkspaceInfo): string {
  const name = info.name?.replace(/\s+/g, ' ').trim()
  if (name) return name.slice(0, 120)
  const folder = info.cwd ? nodeBasename(info.cwd) : ''
  return folder ? `${folder} · ${id.slice(0, 8)}` : `Session ${id.slice(0, 8)}`
}

async function mapLimit<T, R>(items: readonly T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++
      results[index] = await task(items[index])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

/** The most recently modified sessions under `root`, newest first. Counts the rest but does not describe them. */
export async function discoverSessions(root: string, limit = MAX_LISTED_SESSIONS): Promise<DiscoveredList> {
  const rootLabel = redactHome(root)
  let names: string[]
  try {
    names = (await readdir(root, { withFileTypes: true })).filter((e) => e.isDirectory() && SESSION_ID.test(e.name)).map((e) => e.name)
  } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : ''
    if (code === 'ENOENT' || code === 'ENOTDIR') return { rootLabel, total: 0, sessions: [] }
    throw error
  }

  const stats = await mapLimit(names, STAT_CONCURRENCY, async (id) => {
    try {
      const info = await stat(join(root, id, 'events.jsonl'))
      return info.isFile() ? { id, size: info.size, mtimeMs: info.mtimeMs } : null
    } catch {
      return null
    }
  })
  const withEvents = stats.filter((s): s is { id: string; size: number; mtimeMs: number } => s !== null)
  withEvents.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const recent = withEvents.slice(0, Math.max(1, limit))

  const sessions = await mapLimit(recent, YAML_CONCURRENCY, async ({ id, size, mtimeMs }): Promise<SessionSummary> => {
    const info = await readWorkspaceInfo(join(root, id))
    return {
      id,
      title: summaryTitle(id, info),
      workspaceName: info.cwd ? nodeBasename(info.cwd) : undefined,
      createdAt: info.createdAt,
      updatedAt: info.updatedAt ?? mtimeMs,
      bytes: size,
      hasEvents: true
    }
  })
  return { rootLabel, total: withEvents.length, sessions }
}

/** The directory that holds a session log, for reading its workspace.yaml. */
export function sessionDirOf(eventsPath: string): string {
  return dirname(eventsPath)
}
