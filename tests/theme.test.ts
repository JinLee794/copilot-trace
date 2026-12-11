// The colour themes: the stylesheet tokens and the canvas palette must stay in step, both schemes must stay readable,
// no purple may creep back in, and the Light / Dark / System setting must resolve, persist and apply as the Display menu says.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  applyPalette,
  blendOver,
  CARD_KIND,
  CHIP_ALPHA,
  contrastRatio,
  currentScheme,
  LANE_COLORS,
  LANE_PALETTES,
  PALETTES,
  PAPER,
  readableOn,
  rgbToHex,
  type Scheme
} from '../src/renderer/src/scene/theme'
import { loadTheme, parseTheme, resolveScheme, saveTheme, THEME_KEY } from '../src/renderer/src/themeSetting'

const root = fileURLToPath(new URL('..', import.meta.url))
const read = (path: string): string => readFileSync(join(root, path), 'utf8')

function walk(dir: string, found: string[] = []): string[] {
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`
    if (entry.isDirectory()) walk(path, found)
    else if (/\.(css|ts|tsx|html)$/.test(entry.name)) found.push(path)
  }
  return found
}

const STYLE_DIR = 'src/renderer/src/styles'
const cssFiles = [...readdirSync(join(root, STYLE_DIR)).filter((f) => f.endsWith('.css')).map((f) => `${STYLE_DIR}/${f}`), 'src/canvas/web/canvas.css']
const sourceFiles = [...walk('src/renderer'), ...walk('src/canvas/web')]

// ---------------------------------------------------------------- reading the tokens

const base = read(`${STYLE_DIR}/base.css`)
const rootBlock = /^:root\s*\{([\s\S]*?)^\}/m.exec(base)?.[1] ?? ''
const declared = new Map<string, string>()
for (const m of rootBlock.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) declared.set(m[1], m[2].trim())

const PAIR = /^light-dark\(\s*(#[0-9a-f]{6})\s*,\s*(#[0-9a-f]{6})\s*\)$/i
const HEX = /^#[0-9a-f]{6}$/i

/** A token's [light, dark] values. A theme-independent token (printed on paper) gives the same colour twice. */
function token(name: string): [string, string] {
  const value = declared.get(name)
  if (value === undefined) throw new Error(`${name} is not declared in base.css`)
  const pair = PAIR.exec(value)
  if (pair) return [pair[1].toLowerCase(), pair[2].toLowerCase()]
  if (HEX.test(value)) return [value.toLowerCase(), value.toLowerCase()]
  throw new Error(`${name} is neither a light-dark pair nor one colour: ${value}`)
}
const at = (name: string, scheme: Scheme): string => token(name)[scheme === 'light' ? 0 : 1]
const SCHEMES: Scheme[] = ['light', 'dark']

// ---------------------------------------------------------------- the stylesheet

describe('theme tokens', () => {
  it('resolves every var() in the stylesheets to a declared custom property', () => {
    const known = new Set<string>()
    for (const file of cssFiles) for (const m of read(file).matchAll(/(--[a-z0-9-]+)\s*:/g)) known.add(m[1])
    // Properties a component sets inline for its own subtree.
    for (const file of sourceFiles.filter((f) => /\.tsx?$/.test(f))) for (const m of read(file).matchAll(/['"`](--[a-z0-9-]+)/g)) known.add(m[1])
    const missing: string[] = []
    for (const file of cssFiles) {
      for (const m of read(file).matchAll(/var\(\s*(--[a-z0-9-]+)/g)) if (!known.has(m[1])) missing.push(`${file}: ${m[1]}`)
    }
    expect(missing).toEqual([])
  })

  it('gives every step kind a colour pair in both themes', () => {
    for (const kind of Object.keys(CARD_KIND)) {
      const [light, dark] = token(`--k-${kind}`)
      expect(light, kind).not.toBe(dark)
    }
  })

  it('keeps no purple, violet or indigo in the product palette', () => {
    const purple: string[] = []
    for (const file of sourceFiles) {
      for (const m of read(file).matchAll(/#[0-9a-fA-F]{6}\b/g)) {
        const { chroma, hue } = oklch(m[0])
        if (chroma > 0.03 && hue >= 270 && hue <= 340) purple.push(`${file}: ${m[0]}`)
      }
    }
    expect(purple).toEqual([])
  })
})

describe('canvas palette', () => {
  afterEach(() => applyPalette('light'))

  it('matches the stylesheet where both draw the same thing', () => {
    for (const scheme of SCHEMES) {
      expect(PALETTES[scheme].ground, `${scheme} ground`).toBe(at('--stage', scheme))
      expect(PALETTES[scheme].paper, `${scheme} paper`).toBe(at('--paper', scheme))
      expect(PALETTES[scheme].ink, `${scheme} ink`).toBe(at('--paper-ink', scheme))
      expect(PALETTES[scheme].inkSoft, `${scheme} soft ink`).toBe(at('--paper-ink-soft', scheme))
      expect(PALETTES[scheme].flag, `${scheme} flag`).toBe(at('--flag', scheme))
    }
  })

  it('draws the lane beds in the stylesheet colours', () => {
    const stage = read(`${STYLE_DIR}/stage.css`)
    const lane = new Map<string, [string, string]>()
    for (const m of stage.matchAll(/(--lane-[a-z]+-(?:top|riser|ink)):\s*light-dark\((#[0-9a-f]{6}),\s*(#[0-9a-f]{6})\)/gi)) lane.set(m[1], [m[2].toLowerCase(), m[3].toLowerCase()])
    for (const scheme of SCHEMES) {
      for (const [hue, colors] of Object.entries(LANE_PALETTES[scheme])) {
        for (const part of ['top', 'riser', 'ink'] as const) {
          expect(colors[part], `${scheme} ${hue} ${part}`).toBe(lane.get(`--lane-${hue}-${part}`)?.[scheme === 'light' ? 0 : 1])
        }
      }
    }
  })

  it('switches in place, so a painter that already holds PAPER sees the new scheme', () => {
    const paper = PAPER
    const sand = LANE_COLORS.sand
    applyPalette('dark')
    expect(currentScheme()).toBe('dark')
    expect(PAPER).toBe(paper)
    expect(PAPER).toEqual(PALETTES.dark)
    expect(LANE_COLORS.sand).toBe(sand)
    expect(LANE_COLORS.sand).toEqual(LANE_PALETTES.dark.sand)
    applyPalette('light')
    expect(PAPER).toEqual(PALETTES.light)
    expect(LANE_COLORS.clay).toEqual(LANE_PALETTES.light.clay)
  })
})

// ---------------------------------------------------------------- contrast

describe('readability in both themes', () => {
  const SURFACES = ['--well', '--desk', '--panel', '--raised', '--selected', '--stage']
  const floor = (fg: string, bg: string, scheme: Scheme, min: number): void => {
    expect(contrastRatio(at(fg, scheme), at(bg, scheme)), `${scheme}: ${fg} on ${bg}`).toBeGreaterThanOrEqual(min)
  }

  it('keeps body text at 4.5:1 or better on every surface', () => {
    for (const scheme of SCHEMES) {
      for (const surface of SURFACES) {
        floor('--text', surface, scheme, 4.5)
        floor('--muted', surface, scheme, 4.5)
      }
      for (const surface of ['--desk', '--panel', '--raised', '--stage']) floor('--faint', surface, scheme, 4.5)
    }
  })

  it('keeps action and meaning colours readable as text on the panels', () => {
    for (const scheme of SCHEMES) {
      for (const surface of ['--desk', '--panel', '--raised']) {
        for (const name of ['--accent', '--good', '--amber', '--danger', '--denim', '--sage', '--renamed']) floor(name, surface, scheme, 4.5)
      }
      floor('--on-accent', '--accent', scheme, 4.5)
    }
  })

  it('keeps the focus ring at 3:1 against every surface, and the edge of a field against the panels it sits on', () => {
    for (const scheme of SCHEMES) {
      for (const surface of SURFACES) floor('--focus', surface, scheme, 3)
      for (const surface of ['--desk', '--panel', '--raised']) floor('--field-edge', surface, scheme, 3)
    }
  })

  it('keeps ink readable on the paper, which stays light in both themes', () => {
    for (const scheme of SCHEMES) {
      floor('--paper-ink', '--paper', scheme, 7)
      floor('--paper-ink-soft', '--paper', scheme, 4.5)
      floor('--accent-ink', '--paper', scheme, 4.5)
      floor('--paper-fail', '--paper', scheme, 4.5)
      floor('--paper-ink', '--flag', scheme, 7)
      floor('--paper-ink', '--flag-warn', scheme, 4.5)
    }
  })

  it('reads the chip text on every step-kind colour at 4.5:1, on the chip as painted over its lane', () => {
    for (const scheme of SCHEMES) {
      const lane = at('--well', scheme)
      // A quiet step is a dashed outline with no text, so it has no chip text to read.
      for (const kind of Object.keys(CARD_KIND).filter((k) => k !== 'quiet')) {
        const fill = at(`--k-${kind}`, scheme)
        // A chip is painted translucent; a question chip (an input step) a little more so.
        const alpha = kind === 'input' ? CHIP_ALPHA.question : CHIP_ALPHA.fill
        expect(contrastRatio(readableOn(fill), blendOver(fill, lane, alpha)), `${scheme}: ${kind}`).toBeGreaterThanOrEqual(4.5)
      }
    }
  })

  it('blends a colour over another as the canvas does', () => {
    expect(blendOver('#ffffff', '#000000', 0.5)).toBe('#808080')
    expect(blendOver('#c4623a', '#e4dfd5', 1)).toBe('#c4623a')
    expect(blendOver('#c4623a', '#e4dfd5', 0)).toBe('#e4dfd5')
  })
})

describe('rgbToHex', () => {
  it('reads the computed colours a browser reports', () => {
    expect(rgbToHex('rgb(169, 70, 32)')).toBe('#a94620')
    expect(rgbToHex('rgba(229, 144, 90, 0.5)')).toBe('#e5905a')
    expect(rgbToHex('rgb(0 0 0)')).toBe('#000000')
  })
  it('declines anything else', () => {
    expect(rgbToHex('color(srgb 0.1 0.2 0.3)')).toBeNull()
    expect(rgbToHex('')).toBeNull()
  })
})

// ---------------------------------------------------------------- the setting

describe('theme setting', () => {
  it('treats anything but an explicit Light or Dark as System', () => {
    expect(parseTheme('light')).toBe('light')
    expect(parseTheme('dark')).toBe('dark')
    for (const value of ['system', 'Dark', '', null, undefined, 3, {}]) expect(parseTheme(value)).toBe('system')
  })

  it('follows the operating system only for System', () => {
    expect(resolveScheme('system', true)).toBe('dark')
    expect(resolveScheme('system', false)).toBe('light')
    expect(resolveScheme('light', true)).toBe('light')
    expect(resolveScheme('dark', false)).toBe('dark')
  })

  it('remembers the choice and tolerates storage that is missing or broken', () => {
    const data = new Map<string, string>()
    const store = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) }
    saveTheme('dark', store)
    expect(data.get(THEME_KEY)).toBe('dark')
    expect(loadTheme(store)).toBe('dark')
    data.set(THEME_KEY, 'solarized')
    expect(loadTheme(store)).toBe('system')

    const broken = {
      getItem: () => {
        throw new Error('blocked')
      },
      setItem: () => {
        throw new Error('full')
      }
    }
    expect(loadTheme(broken)).toBe('system')
    expect(() => saveTheme('light', broken)).not.toThrow()
    expect(loadTheme(undefined)).toBe('system')
  })
})

// ---------------------------------------------------------------- colour maths

function oklch(hex: string): { chroma: number; hue: number } {
  const n = parseInt(hex.slice(1), 16)
  const lin = (v: number): number => {
    const c = v / 255
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(lin)
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s
  const bb = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s
  return { chroma: Math.hypot(a, bb), hue: ((Math.atan2(bb, a) * 180) / Math.PI + 360) % 360 }
}
