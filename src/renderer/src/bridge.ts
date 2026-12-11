// Bridge to the privileged side. In the desktop app `window.trace` is the preload API; in a plain browser (e.g. the Vite
// dev server) only the bundled fictional demo is available. Everything the page reads from disk goes through here.
import type { ApiResult, LoadedSession, TraceApi } from '@core/api'
import type { RawEvidence, RawRef } from '@core/types'
import { buildDemoSession, demoEvidence } from '@demo/buildDemo'
import { demoGit, type GitApi } from '@demo/demoGit'
import { getState } from './store'

export const native: TraceApi | null = typeof window !== 'undefined' ? (window.trace ?? null) : null

export const failure = (code: string, message: string): ApiResult<never> => ({ ok: false, error: { code, message } })

export function loadDemoSession(): LoadedSession {
  return { handle: 'demo', session: buildDemoSession(), repoHint: true }
}

export async function fetchEvidence(handle: string | null, refs: RawRef[]): Promise<ApiResult<RawEvidence[]>> {
  if (handle === null) return { ok: true, value: demoEvidence(refs) }
  if (!native) return failure('no-bridge', 'The desktop bridge is not available.')
  return native.getEvidence(handle, refs)
}

/** Git comparison API for the loaded session: the in-memory demo, the real read-only service, or nothing. */
export function gitFor(handle: string | null): GitApi | null {
  return handle === null ? demoGit : native
}

/**
 * Like `gitFor`, but a pull request revision is always read through the main process, whatever session is loaded.
 * `id` is a comparison id (`ChangeSet.compareId`) or a repository token that belongs to the opened pull request.
 */
export function gitForPullRequest(handle: string | null, id: string): GitApi | null {
  const opened = getState().pr.opened
  if (opened && (id === opened.changes.compareId || id === opened.repo.token)) return native
  return gitFor(handle)
}
