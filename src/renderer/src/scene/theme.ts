// Colours of the paper world. Hex values are authored in sRGB and drawn as-is (the canvas disables tone mapping).
import type { LaneHue } from '@core/layout'
import type { StepKind } from '@core/types'

export const PAPER = {
  ivory: '#f6efdf',
  paper: '#fbf6ea',
  paperShade: '#efe5cd',
  cardboard: '#d6c6a0',
  ink: '#2a2f45',
  inkSoft: '#5b6080',
  lavender: '#b9b4f5',
  lavenderDeep: '#8f86ee',
  cornflower: '#7f9cf5',
  sage: '#9cc5a1',
  sageDeep: '#5f9d6b',
  amber: '#f2b84b',
  amberDeep: '#c98a14',
  coral: '#ef7a6b',
  coralDeep: '#d9604f'
} as const

export interface LaneColors {
  top: string
  riser: string
  /** Text colour on the lane tab. */
  ink: string
}

export const LANE_COLORS: Record<LaneHue, LaneColors> = {
  sand: { top: '#efe4cc', riser: '#d9c9a6', ink: '#6c5a35' },
  lavender: { top: '#cfcbf7', riser: '#aaa4e8', ink: '#4a4390' },
  cornflower: { top: '#b9cbf8', riser: '#8fa8ec', ink: '#33508f' },
  sage: { top: '#c3dcc5', riser: '#9dbfa1', ink: '#3f6a47' },
  rose: { top: '#f2cfd0', riser: '#dba5a8', ink: '#8a4a4f' },
  butter: { top: '#f3e3b0', riser: '#dcc67f', ink: '#7a6420' }
}

/** Marker colours on the bead strip and the timeline. */
export const KIND_COLOR: Record<StepKind, string> = {
  read: '#7f9cf5',
  edit: '#8f86ee',
  command: '#2a2f45',
  search: '#6fb3c9',
  skill: '#b08fe8',
  input: '#f2b84b',
  prompt: '#6fae7a',
  reply: '#98a0c4',
  error: '#ef7a6b',
  agent: '#98a0c4',
  other: '#98a0c4',
  quiet: '#d9c9a6'
}

export interface Swatch {
  bg: string
  fg: string
}

const EXT_SWATCH: Record<string, Swatch> = {
  ts: { bg: '#5f86e8', fg: '#ffffff' },
  tsx: { bg: '#8f86ee', fg: '#ffffff' },
  js: { bg: '#e0b13f', fg: '#2a2f45' },
  jsx: { bg: '#d9a43a', fg: '#2a2f45' },
  mjs: { bg: '#e0b13f', fg: '#2a2f45' },
  cjs: { bg: '#e0b13f', fg: '#2a2f45' },
  json: { bg: '#4a66b8', fg: '#ffffff' },
  md: { bg: '#6fae7a', fg: '#ffffff' },
  mdx: { bg: '#6fae7a', fg: '#ffffff' },
  css: { bg: '#d4879a', fg: '#ffffff' },
  scss: { bg: '#d4879a', fg: '#ffffff' },
  html: { bg: '#e0805f', fg: '#ffffff' },
  py: { bg: '#5aa0b8', fg: '#ffffff' },
  go: { bg: '#4fb3c0', fg: '#ffffff' },
  rs: { bg: '#b06a4a', fg: '#ffffff' },
  java: { bg: '#c4743f', fg: '#ffffff' },
  cs: { bg: '#7a6fc4', fg: '#ffffff' },
  yml: { bg: '#8a8fb0', fg: '#ffffff' },
  yaml: { bg: '#8a8fb0', fg: '#ffffff' },
  sh: { bg: '#2a2f45', fg: '#e8eaf6' },
  sql: { bg: '#5f9d9d', fg: '#ffffff' }
}

const FALLBACK_SWATCHES: Swatch[] = [
  { bg: '#8a8fb0', fg: '#ffffff' },
  { bg: '#9a8fc4', fg: '#ffffff' },
  { bg: '#7aa0b8', fg: '#ffffff' },
  { bg: '#8fb09a', fg: '#ffffff' }
]

/** Badge colours for a file extension. Unknown extensions get a stable muted colour. */
export function extSwatch(ext: string | undefined): Swatch {
  if (!ext) return { bg: '#a9a3c9', fg: '#ffffff' }
  const known = EXT_SWATCH[ext.toLowerCase()]
  if (known) return known
  let h = 0
  for (let i = 0; i < ext.length; i++) h = (h * 31 + ext.charCodeAt(i)) >>> 0
  return FALLBACK_SWATCHES[h % FALLBACK_SWATCHES.length]
}

export const FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif'
export const MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
