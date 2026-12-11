// Global keyboard shortcuts. A control that already uses a key (a slider's arrows, a list's arrows, Space on a button)
// handles it first and marks the event as handled, so this only sees keys nothing else wanted.
import { cycleTimelineGroup, jumpNotable, setCameraMode, toggleFollow, toggleTimelineFocus } from './actions'
import { typingTarget } from './components/hooks'
import { cycleSpeed, playhead, seekPos, stepBy, togglePlay } from './playhead'
import { getState, setState } from './store'

const SPACE_OWNERS = 'button, a, summary, [role="slider"], [role="option"], [role="switch"], [role="radio"], [role="tab"], [role="treeitem"], [role="combobox"]'

export function installShortcuts(): () => void {
  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return
    if (typingTarget(e.target) || getState().dialog) return
    // The Architecture tab has no timeline: playback keys do nothing there, and the map handles its own arrows and zoom.
    if (getState().tab === 'map' && e.key !== '/' && e.key !== '?') return
    const target = e.target instanceof Element ? e.target : null

    const run = (fn: () => void): void => {
      e.preventDefault()
      fn()
    }

    switch (e.key) {
      case ' ':
        if (target?.closest(SPACE_OWNERS)) return
        run(togglePlay)
        return
      case 'ArrowLeft':
        run(() => stepBy(e.shiftKey ? -5 : -1))
        return
      case 'ArrowRight':
        run(() => stepBy(e.shiftKey ? 5 : 1))
        return
      case 'Home':
        run(() => seekPos(0))
        return
      case 'End':
        run(() => seekPos(playhead.order.length - 1))
        return
      case 'j':
      case 'J':
        run(() => jumpNotable(-1))
        return
      case 'k':
      case 'K':
        run(() => jumpNotable(1))
        return
      case 'f':
      case 'F':
        run(toggleFollow)
        return
      case 'g':
      case 'G':
        run(cycleTimelineGroup)
        return
      case 'c':
      case 'C':
        run(toggleTimelineFocus)
        return
      case '1':
        run(() => setCameraMode('overview'))
        return
      case '2':
        run(() => setCameraMode('follow'))
        return
      case '3':
        run(() => setCameraMode('inspect'))
        return
      case '[':
        run(() => cycleSpeed(-1))
        return
      case ']':
        run(() => cycleSpeed(1))
        return
      case 'e':
      case 'E':
        run(() => setState({ evidenceOpen: !getState().evidenceOpen }))
        return
      case '/':
        run(() => document.getElementById('trace-search')?.focus())
        return
      case '?':
        run(() => setState({ dialog: 'help' }))
        return
      case 'Escape':
        if (playhead.playing) run(togglePlay)
        return
      default:
    }
  }
  window.addEventListener('keydown', onKeyDown)
  return () => window.removeEventListener('keydown', onKeyDown)
}
