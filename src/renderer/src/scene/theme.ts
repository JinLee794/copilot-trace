// Colours of the paper world, in a light and a dark scheme. Hex values are authored in sRGB and drawn as-is (the canvas
// disables tone mapping).
//
// The shell and the SVG/HTML overlays take their colours from CSS custom properties (styles/base.css, `light-dark()`).
// The canvas painters and the three.js scene cannot read those cheaply per draw, so the same palette lives here as plain
// data. `applyPalette` swaps the values inside the exported objects in place, so every module that imported PAPER or
// LANE_COLORS sees the new scheme on its next paint without re-importing or re-creating anything. tests/theme.test.ts
// keeps the two copies from drifting apart.
import type { LaneHue } from '@core/layout'
import type { StepKind } from '@core/types'

export type Scheme = 'light' | 'dark'

export interface PaperColors {
  /** The tabletop under the diorama. Equal to --stage in base.css. */
  ground: string
  /** Cut white paper: the avatar's ring, the island edge. */
  paper: string
  paperShade: string
  cardboard: string
  /** Ink on paper. The same in both schemes, because the cards stay paper. */
  ink: string
  inkSoft: string
  /** Card stock: gradient, fibres, die-cut outline, and the tint of a quiet card. */
  cardTop: string
  cardBottom: string
  cardFibre: string
  cardEdge: string
  cardQuiet: string
  /** Cast shadows, as an `r, g, b` triple so a painter can choose the alpha. */
  shadow: string
  /** The thread through the scene: route, beads, selection ring. */
  accent: string
  accentDeep: string
  ringGlow: string
  /** The hover ring. */
  denim: string
  denimGlow: string
  stripe: string
  /** Pass / fail marks on cards. */
  pass: string
  fail: string
  danger: string
  /** The question flag and the barrier. */
  flag: string
  flagFold: string
  barrier: string
  barrierStripe: string
  /** Quiet-gap cards. */
  quietStripe: string
  quietDash: string
  /** A label laid over paper. */
  label: string
  pillIdle: string
  pillRetry: string
  pillRetryInk: string
  pillFix: string
  pillFixInk: string
  /** The avatar. */
  avatarShadow: string
  avatarHeadTop: string
  avatarHeadBottom: string
  avatarVisor: string
  avatarEar: string
  avatarTear: string
  /** Grain flecks on the tabletop, as an `r, g, b` triple. */
  fleck: string
}

const SHARED = {
  ink: '#2b221a',
  inkSoft: '#5d534a',
  accentDeep: '#a94620',
  pass: '#235a37',
  fail: '#932927',
  danger: '#a62a2b',
  flag: '#efc25b',
  flagFold: '#d9a63a',
  barrier: '#f4ecd8',
  barrierStripe: '#c4623a',
  quietStripe: 'rgba(160, 138, 96, 0.35)',
  quietDash: '#a58f5f',
  label: 'rgba(251, 246, 234, 0.92)',
  pillIdle: '#e9e3d2',
  pillRetry: '#f1c3a8',
  pillRetryInk: '#6f2d15',
  pillFix: '#c9e3cc',
  pillFixInk: '#2f6a3a',
  avatarShadow: 'rgba(40, 28, 18, 0.32)',
  avatarHeadTop: '#3b342d',
  avatarHeadBottom: '#241f1a',
  avatarVisor: '#17120e',
  avatarEar: '#6e9bd0',
  avatarTear: '#8fc0f2'
} as const

const LIGHT: PaperColors = {
  ...SHARED,
  ground: '#f8f0db',
  paper: '#faf6ea',
  paperShade: '#eee6d0',
  cardboard: '#d7caa6',
  cardTop: '#fdfaf1',
  cardBottom: '#f0e7d2',
  cardFibre: 'rgba(120, 96, 56, 0.1)',
  cardEdge: 'rgba(90, 70, 40, 0.22)',
  cardQuiet: 'rgba(240, 228, 200, 0.65)',
  shadow: '70, 52, 30',
  accent: '#c4623a',
  ringGlow: 'rgba(169, 70, 32, 0.8)',
  denim: '#4273b0',
  denimGlow: 'rgba(66, 115, 176, 0.7)',
  stripe: '#e0b49b',
  fleck: '120, 96, 60'
}

const DARK: PaperColors = {
  ...SHARED,
  ground: '#2b241d',
  paper: '#e7dfcb',
  paperShade: '#d0c3a7',
  cardboard: '#a38f70',
  cardTop: '#efe7d6',
  cardBottom: '#dcd1b6',
  cardFibre: 'rgba(120, 96, 56, 0.1)',
  cardEdge: 'rgba(60, 44, 24, 0.3)',
  cardQuiet: 'rgba(214, 200, 170, 0.65)',
  shadow: '0, 0, 0',
  accent: '#e5905a',
  ringGlow: 'rgba(229, 144, 90, 0.85)',
  denim: '#79b0e8',
  denimGlow: 'rgba(121, 176, 232, 0.7)',
  stripe: '#8a5a3f',
  fleck: '0, 0, 0'
}

export interface LaneColors {
  top: string
  riser: string
  /** Text colour on the lane tab. */
  ink: string
}

const LANES: Record<Scheme, Record<LaneHue, LaneColors>> = {
  light: {
    sand: { top: '#ebe2cd', riser: '#d5c8a8', ink: '#5f5132' },
    clay: { top: '#f7d0be', riser: '#e4ac93', ink: '#6f341f' },
    denim: { top: '#c5d8ed', riser: '#9ab8d7', ink: '#274367' },
    sage: { top: '#c6dfca', riser: '#9dc3a3', ink: '#37593e' }
  },
  dark: {
    sand: { top: '#4c4232', riser: '#3a3122', ink: '#e0d3b7' },
    clay: { top: '#633c2e', riser: '#4b2c21', ink: '#f3d0b9' },
    denim: { top: '#3a4f65', riser: '#283a4c', ink: '#c9daeb' },
    sage: { top: '#39553f', riser: '#263f2b', ink: '#c6dfca' }
  }
}

export const PALETTES: Record<Scheme, PaperColors> = { light: LIGHT, dark: DARK }
export const LANE_PALETTES = LANES

/** The live palette. Mutated in place by applyPalette. */
export const PAPER: PaperColors = { ...LIGHT }

export const LANE_COLORS: Record<LaneHue, LaneColors> = {
  sand: { ...LANES.light.sand },
  clay: { ...LANES.light.clay },
  denim: { ...LANES.light.denim },
  sage: { ...LANES.light.sage }
}

let current: Scheme = 'light'

export function currentScheme(): Scheme {
  return current
}

/** Switch the scene palette. Cheap: it only rewrites strings; the scene decides what to repaint. */
export function applyPalette(scheme: Scheme): void {
  current = scheme
  Object.assign(PAPER, PALETTES[scheme])
  for (const hue of Object.keys(LANE_COLORS) as LaneHue[]) Object.assign(LANE_COLORS[hue], LANES[scheme][hue])
}

/** What a step looks like printed on a card. One set for both schemes: the paper is always light, so the ink is always dark. */
export const CARD_KIND: Record<StepKind, string> = {
  read: '#3a6aa7',
  edit: '#a94620',
  command: '#2b221a',
  search: '#1d777b',
  skill: '#9a5575',
  input: '#8b5f00',
  prompt: '#397949',
  reply: '#5d534a',
  error: '#b63132',
  agent: '#5d534a',
  other: '#766d62',
  quiet: '#766d62'
}

/** The same hues pulled halfway to ink, for the small label text on a card (the kind colour is the pill's tint). */
export const CARD_KIND_INK: Record<StepKind, string> = {
  read: '#334661',
  edit: '#6a341d',
  command: '#2b221a',
  search: '#244d4b',
  skill: '#633c48',
  input: '#5b410d',
  prompt: '#324e32',
  reply: '#443b32',
  error: '#712a26',
  agent: '#443b32',
  other: '#51483e',
  quiet: '#51483e'
}

export interface Swatch {
  bg: string
  fg: string
}

const WHITE = '#ffffff'
const BADGE_INK = '#221811'

function channel(v: number): number {
  const c = v / 255
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

function luminance(hex: string): number {
  const n = parseInt(hex.slice(1), 16)
  return 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255)
}

/** WCAG contrast ratio of two #rrggbb colours. */
export function contrastRatio(a: string, b: string): number {
  const la = luminance(a)
  const lb = luminance(b)
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

/** White or near-black text, whichever reads better on a fill. */
export function readableOn(fill: string): string {
  return contrastRatio(WHITE, fill) >= contrastRatio(BADGE_INK, fill) ? WHITE : BADGE_INK
}

/** How opaque a step chip is painted on the timeline: a question chip is a little more transparent than the rest. */
export const CHIP_ALPHA = { fill: 0.94, question: 0.9 } as const

/** The #rrggbb that `fg` painted at `alpha` over `bg` comes out as. */
export function blendOver(fg: string, bg: string, alpha: number): string {
  const a = parseInt(fg.slice(1), 16)
  const b = parseInt(bg.slice(1), 16)
  const mixed = [16, 8, 0].map((shift) => Math.round(((a >> shift) & 255) * alpha + ((b >> shift) & 255) * (1 - alpha)))
  return `#${mixed.map((v) => v.toString(16).padStart(2, '0')).join('')}`
}

/** The #rrggbb of a computed `rgb()` or `rgba()` colour, as the browser reports a resolved colour; null for any other syntax. */
export function rgbToHex(css: string): string | null {
  const m = /^rgba?\(\s*(\d+(?:\.\d+)?)[\s,]+(\d+(?:\.\d+)?)[\s,]+(\d+(?:\.\d+)?)/.exec(css.trim())
  if (!m) return null
  return `#${[m[1], m[2], m[3]].map((v) => Math.round(Number(v)).toString(16).padStart(2, '0')).join('')}`
}

const swatch = (bg: string): Swatch => ({ bg, fg: readableOn(bg) })

const EXT_BG: Record<string, string> = {
  ts: '#3a6aa7',
  tsx: '#2b7f9c',
  js: '#e7c952',
  jsx: '#e3ad4b',
  mjs: '#e7c952',
  cjs: '#e7c952',
  json: '#436590',
  md: '#519160',
  mdx: '#519160',
  css: '#d58d9d',
  scss: '#d58d9d',
  html: '#ba4e25',
  py: '#4a8b9a',
  go: '#42a3a8',
  rs: '#93573b',
  java: '#a65c20',
  cs: '#647c36',
  yml: '#787165',
  yaml: '#787165',
  sh: '#362c24',
  sql: '#367c78'
}

const EXT_SWATCH: Record<string, Swatch> = Object.fromEntries(Object.entries(EXT_BG).map(([ext, bg]) => [ext, swatch(bg)]))

const FALLBACK_SWATCHES: Swatch[] = ['#787165', '#a9767f', '#698ca0', '#799673'].map(swatch)

const NO_EXT = swatch('#979188')

/** Badge colours for a file extension. Unknown extensions get a stable muted colour. */
export function extSwatch(ext: string | undefined): Swatch {
  if (!ext) return NO_EXT
  const known = EXT_SWATCH[ext.toLowerCase()]
  if (known) return known
  let h = 0
  for (let i = 0; i < ext.length; i++) h = (h * 31 + ext.charCodeAt(i)) >>> 0
  return FALLBACK_SWATCHES[h % FALLBACK_SWATCHES.length]
}

export const FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif'
export const MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
