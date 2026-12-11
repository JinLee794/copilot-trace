import { contextBridge, ipcRenderer } from 'electron'
import { CHANNELS, type LoadProgress, type TraceApi } from '../core/api'

const call = <T>(channel: string, ...args: unknown[]): Promise<T> => ipcRenderer.invoke(channel, ...args) as Promise<T>

const api: TraceApi = {
  platform: process.platform,
  listSessions: () => call(CHANNELS.listSessions),
  loadSession: (id) => call(CHANNELS.loadSession, id),
  pickEventsFile: () => call(CHANNELS.pickEventsFile),
  releaseSession: (handle) => call(CHANNELS.releaseSession, handle),
  getEvidence: (handle, refs) => call(CHANNELS.getEvidence, handle, refs),
  onLoadProgress: (listener) => {
    const wrapped = (_event: unknown, progress: LoadProgress): void => listener(progress)
    ipcRenderer.on(CHANNELS.loadProgress, wrapped)
    return () => {
      ipcRenderer.removeListener(CHANNELS.loadProgress, wrapped)
    }
  },
  repoForSession: (handle) => call(CHANNELS.repoForSession, handle),
  pickRepo: (handle) => call(CHANNELS.pickRepo, handle),
  compare: (token, base, head) => call(CHANNELS.compare, token, base, head),
  fileDiff: (compareId, path) => call(CHANNELS.fileDiff, compareId, path),
  fileContent: (compareId, path, side) => call(CHANNELS.fileContent, compareId, path, side),
  analyzeCodebase: (token, source) => call(CHANNELS.analyzeCodebase, token, source),
  openPullRequest: (reference, localRepoToken) => call(CHANNELS.openPullRequest, reference, localRepoToken),
  checkPullRequest: (snapshotId) => call(CHANNELS.checkPullRequest, snapshotId),
  repinPullRequest: (snapshotId) => call(CHANNELS.repinPullRequest, snapshotId),
  loadPrFeedback: (snapshotId, stream, cursor) => call(CHANNELS.loadPrFeedback, snapshotId, stream, cursor),
  getPrDetail: (snapshotId, kind, id) => call(CHANNELS.getPrDetail, snapshotId, kind, id),
  closePullRequest: async (snapshotId) => {
    await call(CHANNELS.closePullRequest, snapshotId)
  }
}

contextBridge.exposeInMainWorld('trace', api)
