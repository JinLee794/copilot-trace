// Renderer side of the story dialogue: which line the playhead shows, when playback pauses for one, and opening the
// recorded message behind a line. Picking the lines is pure (core/dialogue).
import { buildDialogue, dialogueStops, lineAt, type DialogueLine } from '@core/dialogue'
import type { Track } from '@core/playback'
import type { TraceStep } from '@core/types'
import { pause } from './playhead'
import { getState, setState, useTrace } from './store'

const cache = new WeakMap<readonly TraceStep[], DialogueLine[]>()
const NONE: DialogueLine[] = []

export function dialogueOf(steps: readonly TraceStep[]): DialogueLine[] {
  let lines = cache.get(steps)
  if (!lines) cache.set(steps, (lines = buildDialogue(steps)))
  return lines
}

export function useDialogue(): DialogueLine[] {
  const steps = useTrace((s) => s.session?.steps)
  return steps ? dialogueOf(steps) : NONE
}

/**
 * The recorded step the dialogue reads at a playhead position. Usually the visible step; at the last position, the end
 * of the log, so a closing message recorded after the last visible step still gets its turn.
 */
export function dialogueStepAt(order: readonly number[], stepCount: number, pos: number): number | null {
  if (order.length === 0) return null
  return pos >= order.length - 1 ? stepCount - 1 : (order[pos] ?? null)
}

/** The line at the playhead, for a visible order. */
export function useLineAt(order: readonly number[]): DialogueLine | null {
  const lines = useDialogue()
  const count = useTrace((s) => s.session?.steps.length ?? 0)
  const pos = useTrace((s) => s.pos)
  return lineAt(lines, dialogueStepAt(order, count, pos))
}

/** Whether arriving at a line pauses playback, from the setting and the camera. */
export function pausesAtDialogue(): boolean {
  const { dialoguePause, cameraMode, tab, reviewCenter } = getState()
  if (dialoguePause === 'never') return false
  if (dialoguePause === 'always') return true
  return cameraMode === 'follow' && !(tab === 'changes' && reviewCenter === 'board')
}

/** The playback track, also stopping where a line begins when the setting asks for it. The setting is read on arrival. */
export function withDialogueStops(track: Track, steps: readonly TraceStep[], order: readonly number[]): Track {
  const stops = dialogueStops(dialogueOf(steps), order)
  if (stops.size === 0) return track
  return { ...track, stop: (pos) => track.stop(pos) || (stops.has(pos) && pausesAtDialogue()) }
}

/** Shows the recorded message behind a line in the inspector, on the Process tab. Replies may be filtered out there. */
export function openDialogueEvidence(step: number): void {
  pause()
  setState({ tab: 'process', evidenceStep: step, evidenceOpen: true })
}
