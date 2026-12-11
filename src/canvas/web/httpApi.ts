// `window.trace` for the Copilot canvas: the same TraceApi the desktop preload exposes, carried over HTTP to the loopback
// server that served this page. Every call goes to `api/<method>` on this page's own origin and panel path. There is no
// native dialog: choosing a repository opens an in-page list of repositories the server knows about, and logs are
// chosen from the discovered sessions or opened by Copilot.
import type { ApiResult, LoadedSession, LoadProgress, TraceApi } from '@core/api'
import type { RepoInfo } from '@core/gitTypes'
import { CLIENT_HEADER, type ApiMethod, type PanelReport, type RepoChoice } from '../protocol'

export interface CanvasApi extends TraceApi {
  listRepositories(handle: string | null): Promise<ApiResult<RepoChoice[]>>
  openRepository(choice: string, handle: string | null): Promise<ApiResult<RepoInfo>>
  cancelLoad(): Promise<ApiResult<null>>
  reportState(report: PanelReport): Promise<ApiResult<null>>
  /** Asks for, or gives up, one of the live 3D scenes shared by every TRACE panel of this user. */
  sceneSlot(want: boolean): Promise<ApiResult<'granted' | 'queued' | 'released'>>
  /** The id or reference a handle was loaded from, so reports can name what is on screen. */
  refOf(handle: string | null): string | null
  /** The id or reference of the load in progress or last attempted. */
  lastRequested(): string | null
  emitProgress(progress: LoadProgress): void
}

export interface HttpApiOptions {
  /** Absolute URL of this panel's folder, ending in `/`. */
  base: string
  clientId: string
  /** Shows the in-page repository list; resolves with the repository chosen, or null when cancelled. */
  chooseRepository: (handle: string | null) => Promise<ApiResult<RepoInfo | null>>
}

const offline = (): ApiResult<never> => ({
  ok: false,
  error: { code: 'offline', message: 'The TRACE canvas server is not answering. Close the panel and ask Copilot to open it again.' }
})

export function createHttpApi(options: HttpApiOptions): CanvasApi {
  const refs = new Map<string, string>()
  let requested: string | null = null
  const progress = new Set<(p: LoadProgress) => void>()

  async function call<T>(method: ApiMethod, ...args: unknown[]): Promise<ApiResult<T>> {
    try {
      const response = await fetch(new URL(`api/${method}`, options.base), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [CLIENT_HEADER]: options.clientId },
        body: JSON.stringify({ args }),
        cache: 'no-store'
      })
      const type = response.headers.get('content-type') ?? ''
      if (!type.startsWith('application/json')) return offline()
      return (await response.json()) as ApiResult<T>
    } catch {
      return offline()
    }
  }

  return {
    platform: 'canvas',
    listSessions: () => call('listSessions'),
    async loadSession(id) {
      requested = id
      const result = await call<LoadedSession>('loadSession', id)
      if (result.ok) {
        refs.set(result.value.handle, id)
        if (refs.size > 8) refs.delete(refs.keys().next().value as string)
      }
      return result
    },
    async releaseSession(handle) {
      refs.delete(handle)
      await call('releaseSession', handle)
    },
    getEvidence: (handle, list) => call('getEvidence', handle, list),
    onLoadProgress(listener) {
      progress.add(listener)
      return () => {
        progress.delete(listener)
      }
    },
    repoForSession: (handle) => call('repoForSession', handle),
    pickRepo: (handle) => options.chooseRepository(handle),
    compare: (token, base, head) => call('compare', token, base, head),
    fileDiff: (compareId, path) => call('fileDiff', compareId, path),
    fileContent: (compareId, path, side) => call('fileContent', compareId, path, side),
    analyzeCodebase: (token, source) => call('analyzeCodebase', token, source),
    openPullRequest: (reference, localRepoToken) => call('openPullRequest', reference, localRepoToken),
    checkPullRequest: (snapshotId) => call('checkPullRequest', snapshotId),
    repinPullRequest: (snapshotId) => call('repinPullRequest', snapshotId),
    loadPrFeedback: (snapshotId, stream, cursor) => call('loadPrFeedback', snapshotId, stream, cursor),
    getPrDetail: (snapshotId, kind, id) => call('getPrDetail', snapshotId, kind, id),
    async closePullRequest(snapshotId) {
      await call('closePullRequest', snapshotId)
    },
    listRepositories: (handle) => call('listRepositories', handle),
    openRepository: (choice, handle) => call('openRepository', choice, handle),
    cancelLoad: () => call('cancelLoad'),
    reportState: (report) => call('reportState', report),
    sceneSlot: (want) => call('sceneSlot', want),
    refOf: (handle) => (handle === null ? null : (refs.get(handle) ?? null)),
    lastRequested: () => requested,
    emitProgress(p) {
      for (const listener of progress) listener(p)
    }
  }
}
