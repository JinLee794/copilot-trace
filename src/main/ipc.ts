// IPC surface. Every handler checks who is asking, validates its arguments and answers with a plain ApiResult.
// No handler accepts a file-system path from the renderer.
import { dialog, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import type { AnalyzeInput, CodebaseMap } from '../core/arch/types'
import { CHANNELS, type ApiResult, type LoadedSession } from '../core/api'
import type { RepoInfo } from '../core/gitTypes'
import type { PrOpened } from '../core/pr'
import { analyzeInWorker } from './analysis'
import { failure } from './apiErrors'
import { defaultSessionRoot } from './discovery'
import { GitError, GitService } from './git'
import { GhCliTransport } from './github'
import { PrService } from './pr'
import type { SessionService } from './sessions'

export function registerIpc(
  window: () => BrowserWindow | null,
  sessions: SessionService,
  git = new GitService(),
  analyze: (input: AnalyzeInput) => Promise<CodebaseMap> = analyzeInWorker,
  pr: PrService = new PrService({ transport: new GhCliTransport(), git })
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
  // A pull-request comparison or repository is answered by the pull-request service; anything else by Git.
  handle(CHANNELS.fileDiff, (id, path) => (pr.ownsCompare(id) ? pr.diff(id, path) : git.diff(id as string, path as string)))
  handle(CHANNELS.fileContent, (id, path, side) => (pr.ownsCompare(id) ? pr.content(id, path, side) : git.content(id as string, path as string, side as 'base' | 'head')))

  // The same map requested twice at once is computed once.
  const running = new Map<string, Promise<CodebaseMap>>()
  handle(CHANNELS.analyzeCodebase, (token, source) => {
    const key = `${String(token)}\0${String(source)}`
    let job = running.get(key)
    if (job === undefined) {
      const input = pr.ownsRepo(token) ? pr.snapshotInput(token, source) : git.snapshot(token as string, source as string)
      job = input.then(analyze).finally(() => running.delete(key))
      running.set(key, job)
    }
    return job
  })

  // Pull-request review reads GitHub through `gh` and never writes to it. Opening the same pull request twice at once
  // is read once.
  const opening = new Map<string, Promise<PrOpened>>()
  handle(CHANNELS.openPullRequest, (reference, localToken) => {
    const text = typeof reference === 'string' ? reference : ''
    const token = typeof localToken === 'string' ? localToken : null
    const key = `${text}\0${token ?? ''}`
    let job = opening.get(key)
    if (job === undefined) {
      job = pr.open(text, token).finally(() => opening.delete(key))
      opening.set(key, job)
    }
    return job
  })
  handle(CHANNELS.checkPullRequest, (id) => pr.check(id))
  handle(CHANNELS.repinPullRequest, (id) => pr.repin(id))
  handle(CHANNELS.loadPrFeedback, (id, stream, cursor) => pr.feedback(id, stream, cursor))
  handle(CHANNELS.getPrDetail, (id, kind, item) => pr.detail(id, kind, item))
  handle(CHANNELS.closePullRequest, async (id) => pr.close(typeof id === 'string' ? id : ''))
}
