// Small stroked glyphs. One component, one table of paths: the app has no icon font and loads nothing from the network.
import type { ReactElement } from 'react'
import type { StepKind } from '@core/types'
import { extSwatch } from '../scene/theme'

const PATHS = {
  play: 'M8 5.5v13l11-6.5z',
  pause: 'M8.5 5.5v13M15.5 5.5v13',
  prev: 'M6 5.5v13M19 6v12L9 12z',
  next: 'M18 5.5v13M5 6v12l10-6z',
  left: 'M14.5 5.5L8 12l6.5 6.5',
  right: 'M9.5 5.5L16 12l-6.5 6.5',
  down: 'M5.5 9.5L12 16l6.5-6.5',
  up: 'M5.5 14.5L12 8l6.5 6.5',
  search: 'M11 4.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zM16 16l4.5 4.5',
  folder: 'M3.5 7.5a2 2 0 0 1 2-2H10l2 2.5h6.5a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z',
  file: 'M6.5 3.5h7l4.5 4.5v11.5a1 1 0 0 1-1 1H6.5a1 1 0 0 1-1-1v-15a1 1 0 0 1 1-1zM13.5 3.5V8H18',
  flag: 'M6 21V4M6 5h11l-2.5 3.5L17 12H6',
  sliders: 'M4 7h9M17 7h3M4 17h3M11 17h9M13 4.5v5M7 14.5v5',
  close: 'M6 6l12 12M18 6L6 18',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  pencil: 'M4 20l1-4.5L16.5 4a2 2 0 0 1 3 3L8 18.5zM14.5 6l3.5 3.5',
  eye: 'M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12zM12 9.2a2.8 2.8 0 1 0 0 5.6 2.8 2.8 0 0 0 0-5.6z',
  terminal: 'M5 7.5l5 4.5-5 4.5M12.5 17h6.5',
  question: 'M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17zM9.6 9.6a2.5 2.5 0 1 1 3.6 2.2c-.8.5-1.2 1-1.2 1.8M12 16.6v.1',
  copy: 'M9 8.5h10v11H9zM5.5 15.5v-11h10',
  spark: 'M12 3.5l1.8 5.2L19 10.5l-5.2 1.8L12 17.5l-1.8-5.2L5 10.5l5.2-1.8zM18.5 16.5v3M17 18h3',
  list: 'M9 6.5h11M9 12h11M9 17.5h11M4.5 6.5h.1M4.5 12h.1M4.5 17.5h.1',
  cube: 'M12 3l8 4.5v9L12 21l-8-4.5v-9zM12 12l8-4.5M12 12v9M12 12L4 7.5',
  external: 'M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5',
  link: 'M10.2 13.8a3.6 3.6 0 0 0 5.1 0l3.4-3.4a3.6 3.6 0 0 0-5.1-5.1l-1.1 1.1M13.8 10.2a3.6 3.6 0 0 0-5.1 0l-3.4 3.4a3.6 3.6 0 0 0 5.1 5.1l1.1-1.1',
  alert: 'M12 4l9 16H3zM12 10v4.5M12 17.4v.1',
  info: 'M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17zM12 11v5.5M12 7.8v.1',
  stop: 'M8.5 4h7l4.5 4.5v7L15.5 20h-7L4 15.5v-7z',
  clock: 'M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17zM12 7.5V12l3 2',
  bubble: 'M5 5h14a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-7l-4.5 3.5V16H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z',
  dot: 'M12 10.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z',
  repo: 'M6 4.5h11a1 1 0 0 1 1 1V19H7.5A1.5 1.5 0 0 1 6 17.5zM6 17.5A1.5 1.5 0 0 1 7.5 16H18M10 8h4',
  plus: 'M12 5.5v13M5.5 12h13',
  minus: 'M5.5 12h13',
  fit: 'M4.5 9V4.5H9M15 4.5h4.5V9M19.5 15v4.5H15M9 19.5H4.5V15',
  undo: 'M9.5 5.5L4.5 10.5l5 5M4.5 10.5H14a5.5 5.5 0 0 1 0 11h-3'
} as const

export type GlyphName = keyof typeof PATHS

const FILLED = new Set<GlyphName>(['play', 'dot'])

export function Glyph({ name, size = 16, title }: { name: GlyphName; size?: number; title?: string }): ReactElement {
  const filled = FILLED.has(name)
  return (
    <svg
      className="glyph"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={filled ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth={filled ? 1.4 : 1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden={title ? undefined : true}
      role={title ? 'img' : undefined}
      aria-label={title}
    >
      <path d={PATHS[name]} />
    </svg>
  )
}

const KIND_GLYPH: Record<StepKind, GlyphName> = {
  read: 'file',
  edit: 'pencil',
  command: 'terminal',
  search: 'search',
  skill: 'spark',
  input: 'flag',
  prompt: 'bubble',
  reply: 'bubble',
  error: 'alert',
  agent: 'cube',
  other: 'dot',
  quiet: 'clock'
}

export const kindGlyph = (kind: StepKind): GlyphName => KIND_GLYPH[kind]

/** Coloured extension badge, the same colours the scene's file cards use. */
export function ExtBadge({ ext }: { ext?: string }): ReactElement {
  const swatch = extSwatch(ext)
  return (
    <span className="ext-badge" style={{ background: swatch.bg, color: swatch.fg }} aria-hidden="true">
      {ext ? ext.slice(0, 4) : '·'}
    </span>
  )
}

/** The TRACE mark: an original flat goggles-faced head, the same character that flies through the scene. Its own ivory edge and plate make it read on either theme. */
export function HeadMark({ size = 28 }: { size?: number }): ReactElement {
  return (
    <svg className="head-mark" width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
      <circle cx="16" cy="3.6" r="1.8" fill="#efc25b" />
      <path d="M16 5.4V8" stroke="#4f82bd" strokeWidth="1.6" strokeLinecap="round" />
      <rect x="0.8" y="14" width="4.4" height="7.4" rx="2.2" fill="#4f82bd" />
      <rect x="26.8" y="14" width="4.4" height="7.4" rx="2.2" fill="#4f82bd" />
      <rect x="3.5" y="7.5" width="25" height="19.5" rx="9.5" fill="#2f2923" stroke="#faf6ea" strokeWidth="1.2" />
      <rect x="7" y="11" width="18" height="12.5" rx="6.2" fill="#faf6ea" />
      <circle cx="12.2" cy="17" r="2.5" fill="#2f2923" />
      <circle cx="19.8" cy="17" r="2.5" fill="#2f2923" />
      <circle cx="12.9" cy="16.2" r="0.8" fill="#faf6ea" />
      <circle cx="20.5" cy="16.2" r="0.8" fill="#faf6ea" />
    </svg>
  )
}
