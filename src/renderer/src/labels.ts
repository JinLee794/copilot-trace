// Words the interface uses for steps. Kept in one place so the scene, lists, timeline and inspector agree.
import type { Provenance, StepKind, StepStatus, TraceStep } from '@core/types'

export const KIND_LABEL: Record<StepKind, string> = {
  read: 'Read',
  edit: 'Edit',
  command: 'Command',
  search: 'Search',
  skill: 'Skill',
  input: 'Input',
  prompt: 'Prompt',
  reply: 'Reply',
  error: 'Error',
  agent: 'Agent',
  other: 'Event',
  quiet: 'Quiet'
}

export const STATUS_LABEL: Record<StepStatus, string> = {
  ok: 'Completed',
  failed: 'Failed',
  unfinished: 'Unfinished',
  info: 'Info'
}

export const PROVENANCE_LABEL: Record<Provenance, string> = {
  recorded: 'Recorded',
  derived: 'Derived',
  heuristic: 'Heuristic'
}

export const PROVENANCE_HELP: Record<Provenance, string> = {
  recorded: 'Read directly from the log.',
  derived: 'Computed from recorded fields by a fixed rule.',
  heuristic: 'A guess from wording or timing. It can be wrong.'
}

/** Short action name for breadcrumbs and tooltips. */
export function stepLabel(step: TraceStep): string {
  switch (step.kind) {
    case 'read':
      return 'Read file'
    case 'edit':
      return step.op === 'create' ? 'Create file' : 'Edit file'
    case 'input':
      return step.op === 'question' ? 'Input requested' : step.op === 'interrupt' ? 'Stopped by user' : 'Input'
    case 'quiet':
      return 'Quiet interval'
    case 'prompt':
      return 'Your prompt'
    case 'reply':
      return 'Copilot reply'
    default:
      return KIND_LABEL[step.kind]
  }
}
