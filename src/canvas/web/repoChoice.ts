// The pending "Choose repository…" request. The renderer awaits `pickRepo`; the canvas resolves it from the in-page
// list instead of a native folder dialog. Kept free of renderer imports so it can load before the bridge does.
import type { ApiResult } from '@core/api'
import type { RepoInfo } from '@core/gitTypes'

export interface RepoChoiceRequest {
  handle: string | null
  resolve: (result: ApiResult<RepoInfo | null>) => void
}

let current: RepoChoiceRequest | null = null
const listeners = new Set<() => void>()

const notify = (): void => {
  for (const fn of listeners) fn()
}

export function requestRepoChoice(handle: string | null): Promise<ApiResult<RepoInfo | null>> {
  // A second request replaces the first, which resolves as cancelled.
  current?.resolve({ ok: true, value: null })
  return new Promise((resolve) => {
    current = { handle, resolve }
    notify()
  })
}

export function currentRepoChoice(): RepoChoiceRequest | null {
  return current
}

export function settleRepoChoice(result: ApiResult<RepoInfo | null>): void {
  const request = current
  current = null
  notify()
  request?.resolve(result)
}

export function subscribeRepoChoice(fn: () => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}
