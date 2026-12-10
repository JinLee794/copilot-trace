// Owns everything the renderer can ask about sessions. The renderer receives opaque handles; the paths stay here.
import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import type { LoadedSession, LoadProgress, SessionList } from '../core/api'
import { redactHome } from '../core/paths'
import type { RawEvidence } from '../core/types'
import { defaultSessionRoot, discoverSessions, eventsPathFor, readWorkspaceInfo, SESSION_ID, type WorkspaceInfo } from './discovery'
import { readEvidence } from './evidenceReader'
import type { ImportedFile, ImportRequest } from './importFile'

export type ParseFn = (request: ImportRequest, onProgress?: (progress: LoadProgress) => void, signal?: AbortSignal) => Promise<ImportedFile>

export class ServiceError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
  }
}

interface Entry {
  path: string
  size: number
  mtimeMs: number
  info: WorkspaceInfo
}

const MAX_OPEN_SESSIONS = 8

/** Turns a low-level failure into a message that explains the situation without leaking absolute paths. */
export function friendlyError(error: unknown): ServiceError {
  if (error instanceof ServiceError) return error
  const code = typeof error === 'object' && error !== null && 'code' in error ? String((error as { code: unknown }).code) : ''
  switch (code) {
    case 'ENOENT':
      return new ServiceError('not-found', 'That file no longer exists.')
    case 'EACCES':
    case 'EPERM':
      return new ServiceError('denied', 'TRACE is not allowed to read that file.')
    case 'EISDIR':
      return new ServiceError('not-a-file', 'That is a folder, not a log file.')
    case 'aborted':
      return new ServiceError('aborted', 'Import cancelled.')
  }
  const message = error instanceof Error ? error.message : String(error)
  return new ServiceError(code || 'failed', redactHome(message).slice(0, 300))
}

export class SessionService {
  private readonly entries = new Map<string, Entry>()
  private active?: AbortController

  constructor(
    private readonly parse: ParseFn,
    private readonly root: () => string = defaultSessionRoot
  ) {}

  list(): Promise<SessionList> {
    return discoverSessions(this.root())
  }

  async loadById(id: unknown, onProgress?: (progress: LoadProgress) => void): Promise<LoadedSession> {
    const path = typeof id === 'string' ? eventsPathFor(this.root(), id) : null
    if (path === null || typeof id !== 'string' || !SESSION_ID.test(id)) throw new ServiceError('bad-id', 'That is not a valid session id.')
    return this.loadPath(path, onProgress)
  }

  async loadPath(path: string, onProgress?: (progress: LoadProgress) => void): Promise<LoadedSession> {
    try {
      const info = await stat(path)
      if (!info.isFile()) throw new ServiceError('not-a-file', 'That is not a file.')
    } catch (error) {
      throw friendlyError(error)
    }
    const workspace = await readWorkspaceInfo(dirname(path))
    this.active?.abort()
    const controller = new AbortController()
    this.active = controller
    try {
      const label = `${basename(dirname(path))}/${basename(path)}`
      const imported = await this.parse({ path, label, cwd: workspace.cwd }, onProgress, controller.signal)
      const handle = randomUUID()
      this.entries.set(handle, { path, size: imported.size, mtimeMs: imported.mtimeMs, info: workspace })
      for (const oldest of this.entries.keys()) {
        if (this.entries.size <= MAX_OPEN_SESSIONS) break
        this.entries.delete(oldest)
      }
      return { handle, session: imported.session, repoHint: Boolean(workspace.gitRoot ?? workspace.cwd) }
    } catch (error) {
      throw friendlyError(error)
    } finally {
      if (this.active === controller) this.active = undefined
    }
  }

  release(handle: unknown): void {
    if (typeof handle === 'string') this.entries.delete(handle)
  }

  async evidence(handle: unknown, refs: unknown): Promise<RawEvidence[]> {
    const entry = this.require(handle)
    try {
      return await readEvidence(entry, refs)
    } catch (error) {
      throw friendlyError(error)
    }
  }

  /** Where the session was working, for the Git view. Never sent to the renderer. */
  repoCandidate(handle: unknown): { dir: string; cwd: string | null } | null {
    if (typeof handle !== 'string') return null
    const entry = this.entries.get(handle)
    const dir = entry?.info.gitRoot ?? entry?.info.cwd
    return dir ? { dir, cwd: entry?.info.cwd ?? null } : null
  }

  private require(handle: unknown): Entry {
    const entry = typeof handle === 'string' ? this.entries.get(handle) : undefined
    if (!entry) throw new ServiceError('unknown-handle', 'That session is no longer open.')
    return entry
  }
}
