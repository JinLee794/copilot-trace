// How much drawing the host can afford. The desktop app keeps the defaults; an embedding host (the Copilot canvas) caps
// pixel density and frame rate, and suspends drawing while its panel is hidden.
import { create } from 'zustand'

export interface RenderPolicy {
  /** Upper bound on device pixels per CSS pixel for the 3D scene and the timeline. */
  maxDpr: number
  /** Frames per second while playing or animating the camera. 0 means the display rate. */
  maxFps: number
  /** True while the view is not visible: nothing is drawn and playback is paused. */
  suspended: boolean
}

export const DEFAULT_POLICY: RenderPolicy = { maxDpr: 2, maxFps: 0, suspended: false }

export const useRenderPolicy = create<RenderPolicy>(() => ({ ...DEFAULT_POLICY }))

export const renderPolicy = (): RenderPolicy => useRenderPolicy.getState()

export function setRenderPolicy(patch: Partial<RenderPolicy>): void {
  const next = { ...patch }
  if (next.maxDpr !== undefined) next.maxDpr = Math.max(1, next.maxDpr)
  if (next.maxFps !== undefined) next.maxFps = Math.max(0, next.maxFps)
  useRenderPolicy.setState(next)
}

/** Device pixel ratio to draw at, within the policy. */
export function cappedDpr(): number {
  const ratio = typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1
  return Math.min(renderPolicy().maxDpr, ratio)
}

/** Milliseconds between frames under the cap, or 0 when uncapped. */
export function minFrameGapMs(): number {
  const fps = renderPolicy().maxFps
  return fps > 0 ? 1000 / fps : 0
}
