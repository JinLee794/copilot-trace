// The colour theme setting: Light, Dark, or follow the operating system. Everything here runs without a document, so it
// can be tested directly; applyTheme.ts is what puts a setting into effect.
import type { Scheme } from './scene/theme'

export type ThemeSetting = 'system' | 'light' | 'dark'

export const THEME_KEY = 'trace.theme'

export const THEME_OPTIONS: ReadonlyArray<{ id: ThemeSetting; label: string }> = [
  { id: 'system', label: 'System' },
  { id: 'light', label: 'Light' },
  { id: 'dark', label: 'Dark' }
]

/** Anything but an explicit Light or Dark means System, so a missing or damaged stored value is harmless. */
export function parseTheme(value: unknown): ThemeSetting {
  return value === 'light' || value === 'dark' ? value : 'system'
}

export function resolveScheme(setting: ThemeSetting, systemDark: boolean): Scheme {
  if (setting === 'system') return systemDark ? 'dark' : 'light'
  return setting
}

type Store = Pick<Storage, 'getItem' | 'setItem'>

function defaultStore(): Store | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    // Reading `localStorage` throws when storage is blocked for the origin.
    return undefined
  }
}

/** The saved setting. Storage is per origin, so a canvas served from a new local port starts from System again. */
export function loadTheme(store: Store | undefined = defaultStore()): ThemeSetting {
  try {
    return parseTheme(store?.getItem(THEME_KEY))
  } catch {
    return 'system'
  }
}

export function saveTheme(setting: ThemeSetting, store: Store | undefined = defaultStore()): void {
  try {
    store?.setItem(THEME_KEY, setting)
  } catch {
    // A full or blocked store only means the choice is not remembered next time.
  }
}
