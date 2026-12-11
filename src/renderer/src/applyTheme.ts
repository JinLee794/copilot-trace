// Puts the colour theme into effect: the attribute the stylesheets follow and the palette the canvas painters read.
// These are the only theme functions that touch the document; the setting itself is in themeSetting.ts.
import { applyPalette, type Scheme } from './scene/theme'
import { resolveScheme, type ThemeSetting } from './themeSetting'

export function systemPrefersDark(): boolean {
  return typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-color-scheme: dark)').matches
}

/**
 * Switches the document and the painters to a setting and returns the scheme now showing. CSS follows `data-scheme`
 * (the tokens are `light-dark()` pairs); the canvas and WebGL painters read palette objects, which are switched in place.
 */
export function applyThemeSetting(setting: ThemeSetting): Scheme {
  const scheme = resolveScheme(setting, systemPrefersDark())
  document.documentElement.dataset.scheme = scheme
  applyPalette(scheme)
  return scheme
}
