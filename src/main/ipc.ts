// IPC surface. Every handler checks who is asking, validates its arguments and answers with a plain ApiResult.
// No handler accepts a file-system path from the renderer.
import { dialog, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import type { AnalyzeInput, CodebaseMap } from '../core/arch/types'
import { CHANNELS, type ApiResult, type LoadedSession } from '../core/api'
import type { RepoInfo } from '../core/gitTypes'
import { redactHome } from '../core/paths'
import { analyzeInWorker } from './analysis'
import { defaultSessionRoot } from './discovery'
import { GitError, GitService } from './git'
import { friendlyError, type SessionService } from './sessions'

const GIT_MESSAGES: Partial<Record<string, string>> = {
  'git-missing': 'Git was not found on this computer, so the final-changes view is unavailable.',
  'not-a-repo': 'That folder is not inside a Git repository.',
  'unknown-token': 'That repository or comparison is no longer open. Select the repository again.',
  'unknown-file': 'That file is not part of this comparison.'
}

function failure(error: unknown): { ok: false; error: { code: string; message: string } } {
  if (error instanceof GitError) {
    return { ok: false, error: { code: error.code, message: GIT_MESSAGES[error.code] ?? redactHome(error.message).slice(0, 300) } }
  }
  const e = friendlyError(error)
  return { ok: false, error: { code: e.code, message: e.message } }
}

export function registerIpc(
  window: () => BrowserWindow | null,
  sessions: SessionService,
  git = new GitService(),
  analyze: (input: AnalyzeInput) => Promise<CodebaseMap> = analyzeInWorker
): void {
  const trusted = (event: IpcMainInvokeEvent): boolean => {
    const win = window()
    return win !== null && !win.isDestroyed() && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame
  }

  const handle = <T>(channel: string, run: (...args: unknown[]) => Promise<T>): void => {
    ipcMain.handle(channel, async (event, ...args): Promise<ApiResult<T>> => {
      if (!trusted(event)) return { ok: false, error: { code: 'forbidden', message: 'Request rejected.' } }
      try {
        return { ok: true, value: await run(...args) }
      } catch (error) {
        return failure(error)
      }
    })
  }

  const progress = (event: IpcMainInvokeEvent) => (p: unknown): void => {
    if (!event.sender.isDestroyed()) event.sender.send(CHANNELS.loadProgress, p)
  }

  // Test and automation hooks: an environment variable set by whoever launched the app stands in for a native dialog.
  const pickFile = async (): Promise<string | null> => {
    const preset = process.env.TRACE_E2E_FILE
    if (preset) return preset
    const win = window()
    const options: Electron.OpenDialogOptions = {
      title: 'Open a Copilot session log',
      defaultPath: defaultSessionRoot(),
      properties: ['openFile'],
      filters: [
        { name: 'Copilot session log', extensions: ['jsonl'] },
        { name: 'All files', extensions: ['*'] }
      ]
    }
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0]
  }

  const pickFolder = async (): Promise<string | null> => {
    const preset = process.env.TRACE_E2E_REPO
    if (preset) return preset
    const win = window()
    const options: Electron.OpenDialogOptions = { title: 'Choose a Git repository', properties: ['openDirectory'] }
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0]
  }

  const openRepo = async (dir: string, cwd: string | null): Promise<RepoInfo> => git.openRepo(dir, cwd)

  ipcMain.handle(CHANNELS.loadSession, async (event, id: unknown): Promise<ApiResult<LoadedSession>> => {
    if (!trusted(event)) return { ok: false, error: { code: 'forbidden', message: 'Request rejected.' } }
    try {
      return { ok: true, value: await sessions.loadById(id, progress(event)) }
    } catch (error) {
      return failure(error)
    }
  })

  ipcMain.handle(CHANNELS.pickEventsFile, async (event): Promise<ApiResult<LoadedSession | null>> => {
    if (!trusted(event)) return { ok: false, error: { code: 'forbidden', message: 'Request rejected.' } }
    try {
      const path = await pickFile()
      if (path === null) return { ok: true, value: null }
      return { ok: true, value: await sessions.loadPath(path, progress(event)) }
    } catch (error) {
      return failure(error)
    }
  })

  handle(CHANNELS.listSessions, () => sessions.list())
  handle(CHANNELS.releaseSession, async (h) => sessions.release(h))
  handle(CHANNELS.getEvidence, (h, refs) => sessions.evidence(h, refs))

  handle(CHANNELS.repoForSession, async (h) => {
    const candidate = sessions.repoCandidate(h)
    if (!candidate) return null
    try {
      return await openRepo(candidate.dir, candidate.cwd)
    } catch (error) {
      // A recorded working directory that is gone or is not a repository simply means there is nothing to offer.
      if (error instanceof GitError && error.code === 'not-a-repo') return null
      throw error
    }
  })

  handle(CHANNELS.pickRepo, async (h) => {
    const dir = await pickFolder()
    if (dir === null) return null
    return openRepo(dir, sessions.repoCandidate(h)?.cwd ?? null)
  })

  handle(CHANNELS.compare, (token, base, head) => git.compare(token as string, base as string, head as string))
  handle(CHANNELS.fileDiff, (id, path) => git.diff(id as string, path as string))
  handle(CHANNELS.fileContent, (id, path, side) => git.content(id as string, path as string, side as 'base' | 'head'))

  // The same map requested twice at once is computed once.
  const running = new Map<string, Promise<CodebaseMap>>()
  handle(CHANNELS.analyzeCodebase, (token, source) => {
    const key = `${String(token)}\0${String(source)}`
    let job = running.get(key)
    if (job === undefined) {
      job = git
        .snapshot(token as string, source as string)
        .then(analyze)
        .finally(() => running.delete(key))
      running.set(key, job)
    }
    return job
  })
}
