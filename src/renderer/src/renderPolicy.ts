// How much drawing the host can afford. The desktop app keeps the defaults; an embedding host (the Copilot canvas) caps
// pixel density and frame rate, suspends drawing while its panel is hidden, and shares a small number of live 3D scenes
// between all of its panels, so a view may have to list its steps until a scene is free.
import { useEffect } from 'react'
import { create } from 'zustand'

export interface RenderPolicy {
  /** Upper bound on device pixels per CSS pixel for the 3D scene and the timeline. */
  maxDpr: number
  /** Frames per second while playing or animating the camera. 0 means the display rate. */
  maxFps: number
  /** True while the view is not visible: nothing is drawn and playback is paused. */
  suspended: boolean
  /**
   * Whether the 3D scene may be mounted: `allowed`; `waiting` for the host's answer; or `queued` because the host's live
   * scenes are all in use, in which case the steps are listed until one is free.
   */
  scene: 'allowed' | 'waiting' | 'queued'
  /** How many places would mount the 3D scene now if allowed. A host that shares scenes asks for one while this is > 0. */
  sceneDemand: number
}

export const DEFAULT_POLICY: RenderPolicy = { maxDpr: 2, maxFps: 0, suspended: false, scene: 'allowed', sceneDemand: 0 }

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

/** Registers a place that would draw the 3D scene while `wants` is true. */
export function useSceneDemand(wants: boolean): void {
  useEffect(() => {
    if (!wants) return
    useRenderPolicy.setState((p) => ({ sceneDemand: p.sceneDemand + 1 }))
    return () => useRenderPolicy.setState((p) => ({ sceneDemand: Math.max(0, p.sceneDemand - 1) }))
  }, [wants])
}

/** Milliseconds between frames under the cap, or 0 when uncapped. */
export function minFrameGapMs(): number {
  const fps = renderPolicy().maxFps
  return fps > 0 ? 1000 / fps : 0
}
