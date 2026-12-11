// Turns any failure from the session or Git services into the plain ApiResult error the page shows. Shared by the
// Electron IPC handlers and the Copilot canvas bridge so both report the same codes and the same path-free messages.
import type { ApiError } from '../core/api'
import { redactHome } from '../core/paths'
import { PrError } from '../core/pr'
import { GitError } from './git'
import { friendlyError } from './sessions'

const GIT_MESSAGES: Partial<Record<string, string>> = {
  'git-missing': 'Git was not found on this computer, so the final-changes view is unavailable.',
  'not-a-repo': 'That folder is not inside a Git repository.',
  'unknown-token': 'That repository or comparison is no longer open. Select the repository again.',
  'unknown-file': 'That file is not part of this comparison.'
}

export function apiError(error: unknown): ApiError {
  if (error instanceof GitError) return { code: error.code, message: GIT_MESSAGES[error.code] ?? redactHome(error.message).slice(0, 300) }
  // PrError messages are written for the person; they carry no paths, only a short redacted excerpt of what gh said.
  if (error instanceof PrError) return { code: error.code, message: redactHome(error.message).slice(0, 300) }
  const e = friendlyError(error)
  return { code: e.code, message: e.message }
}

export function failure(error: unknown): { ok: false; error: ApiError } {
  return { ok: false, error: apiError(error) }
}
