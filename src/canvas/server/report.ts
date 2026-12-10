// The page's description of itself, as sent to `api/reportState`. Only known fields of the expected types are kept and
// strings are shortened, so a page cannot grow server memory or smuggle anything into canvas action results.
import type { PanelReport } from '../protocol'

const MAX_TEXT = 200

const text = (value: unknown, fallback = ''): string => (typeof value === 'string' ? value.slice(0, MAX_TEXT) : fallback)
const textOrNull = (value: unknown): string | null => (typeof value === 'string' ? value.slice(0, MAX_TEXT) : null)
const count = (value: unknown): number => (Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : 0)
const countOrNull = (value: unknown): number | null => (Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : null)
const record = (value: unknown): Record<string, unknown> | null => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null)

export function sanitizeReport(raw: unknown): PanelReport | null {
  const r = record(raw)
  if (!r) return null
  const load = record(r.load) ?? {}
  const session = record(r.session)
  const changes = record(r.changes) ?? {}
  const map = record(r.map) ?? {}
  return {
    visible: r.visible === true,
    suspended: r.suspended === true,
    tab: text(r.tab, 'process'),
    centerView: text(r.centerView, 'scene'),
    webgl: r.webgl === true,
    dialog: textOrNull(r.dialog),
    load: { status: text(load.status, 'idle'), ref: textOrNull(load.ref), message: textOrNull(load.message) },
    session: session
      ? {
          ref: textOrNull(session.ref),
          kind: text(session.kind),
          label: text(session.label),
          steps: count(session.steps),
          visibleSteps: count(session.visibleSteps),
          files: count(session.files),
          records: count(session.records)
        }
      : null,
    selected: countOrNull(r.selected),
    playing: r.playing === true,
    scene: text(r.scene, 'allowed'),
    changes: { status: text(changes.status, 'idle'), repo: textOrNull(changes.repo), files: countOrNull(changes.files), error: textOrNull(changes.error) },
    map: { status: text(map.status, 'idle'), repo: textOrNull(map.repo), parts: countOrNull(map.parts), error: textOrNull(map.error) }
  }
}
