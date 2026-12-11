import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import { formatDateTime } from '@core/format'
import { openChanges, setTheme, updateFilters } from '../actions'
import { native } from '../bridge'
import { openMap, setMapQuery } from '../mapActions'
import { showPrDialog } from '../prActions'
import { setState, useTrace, type MotionSetting } from '../store'
import { THEME_OPTIONS } from '../themeSetting'
import { Glyph, HeadMark } from './glyphs'
import { useDismiss } from './hooks'

const MOTION: ReadonlyArray<{ id: MotionSetting; label: string }> = [
  { id: 'system', label: 'System' },
  { id: 'reduce', label: 'Reduced' },
  { id: 'full', label: 'Full' }
]

function SearchField(): ReactElement {
  const tab = useTrace((s) => s.tab)
  const stored = useTrace((s) => (s.tab === 'changes' ? s.changesQuery : s.tab === 'map' ? s.archMap.query : s.filters.query))
  const [draft, setDraft] = useState(stored)
  const input = useRef<HTMLInputElement | null>(null)
  const label = tab === 'changes' ? 'Filter changed files' : tab === 'map' ? 'Filter parts, findings and entry points' : 'Search steps, files and commands'

  // A reset or a new session changes the stored value from outside; keep the box in step with it.
  useEffect(() => setDraft(stored), [stored])

  useEffect(() => {
    if (draft === stored) return
    const timer = window.setTimeout(() => {
      const current = useTrace.getState().tab
      if (current === 'changes') setState({ changesQuery: draft })
      else if (current === 'map') setMapQuery(draft)
      else updateFilters({ query: draft })
    }, 140)
    return () => window.clearTimeout(timer)
  }, [draft, stored])

  return (
    <div className="search">
      <Glyph name="search" size={15} />
      <input
        ref={input}
        id="trace-search"
        type="search"
        value={draft}
        placeholder={label}
        aria-label={label}
        spellCheck={false}
        autoComplete="off"
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            setDraft('')
            input.current?.blur()
          }
        }}
      />
      <kbd aria-hidden="true">/</kbd>
    </div>
  )
}

function Segmented<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: ReadonlyArray<{ id: T; label: string }>; onChange: (id: T) => void }): ReactElement {
  return (
    <div className="setting" role="group" aria-label={label}>
      <span className="setting-label">{label}</span>
      <div className="segmented">
        {options.map((o) => (
          <button key={o.id} type="button" aria-pressed={value === o.id} onClick={() => onChange(o.id)}>
            {o.label}
          </button>
        ))}
      </div>
    </div>
  )
}

function SettingsMenu(): ReactElement {
  const [open, setOpen] = useState(false)
  const wrap = useRef<HTMLDivElement | null>(null)
  const close = useCallback(() => setOpen(false), [])
  useDismiss(open, close, wrap)
  const centerView = useTrace((s) => s.centerView)
  const theme = useTrace((s) => s.theme)
  const motion = useTrace((s) => s.motion)
  const dialoguePause = useTrace((s) => s.dialoguePause)
  const perfHud = useTrace((s) => s.perfHud)

  return (
    <div className="menu-wrap" ref={wrap}>
      <button type="button" className="icon-button" aria-label="Display settings" aria-haspopup="true" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Glyph name="sliders" size={18} />
      </button>
      {open && (
        <div className="popover settings" role="group" aria-label="Display settings">
          <Segmented label="Theme" value={theme} options={THEME_OPTIONS} onChange={setTheme} />
          <Segmented
            label="Center view"
            value={centerView}
            options={[
              { id: 'scene', label: 'Diorama' },
              { id: 'list', label: 'Flat list' }
            ]}
            onChange={(id) => setState({ centerView: id })}
          />
          <Segmented label="Motion" value={motion} options={MOTION} onChange={(id) => setState({ motion: id })} />
          <Segmented
            label="Pause at dialogue"
            value={dialoguePause}
            options={[
              { id: 'follow', label: 'In Follow' },
              { id: 'always', label: 'Always' },
              { id: 'never', label: 'Never' }
            ]}
            onChange={(id) => setState({ dialoguePause: id })}
          />
          <div className="setting" role="group" aria-label="Render statistics">
            <span className="setting-label">Render statistics</span>
            <div className="segmented">
              <button type="button" aria-pressed={!perfHud} onClick={() => setState({ perfHud: false })}>
                Hidden
              </button>
              <button type="button" aria-pressed={perfHud} onClick={() => setState({ perfHud: true })}>
                Shown
              </button>
            </div>
          </div>
          <p className="setting-note">Theme and Motion: System follows your operating system. Reduced motion stops the avatar bobbing, makes the camera cut instead of glide and shows dialogue without typing.</p>
          <p className="setting-note">Dialogue shows recorded messages only. Which Copilot messages get a box is a heuristic, marked on each one.</p>
        </div>
      )}
    </div>
  )
}

export function TopBar(): ReactElement {
  const session = useTrace((s) => s.session)
  const tab = useTrace((s) => s.tab)
  const pr = useTrace((s) => s.pr.opened)
  const demo = session?.source.kind === 'demo'
  const started = session?.meta.startedAt
  const name = session ? (demo ? (session.meta.workspaceName ?? 'Demo session') : (session.meta.workspaceName ?? session.source.label)) : 'No session'

  return (
    <header className="topbar" data-platform={native?.platform ?? 'web'}>
      <div className="brand">
        <HeadMark size={28} />
        <span className="brand-name">TRACE</span>
      </div>
      <button type="button" className="session-button" aria-haspopup="dialog" onClick={() => setState({ dialog: 'sessions' })}>
        <span className="session-name">{name}</span>
        {demo ? <span className="tag tag-demo">Fictional demo</span> : started ? <span className="session-when">{formatDateTime(started)}</span> : null}
        <Glyph name="down" size={14} />
      </button>
      <SearchField />
      <nav className="tabs" aria-label="Views">
        <button type="button" aria-current={tab === 'process' ? 'page' : undefined} onClick={() => setState({ tab: 'process' })}>
          Process
        </button>
        <button type="button" aria-current={tab === 'changes' ? 'page' : undefined} onClick={() => void openChanges()}>
          Final changes
        </button>
        <button type="button" aria-current={tab === 'map' ? 'page' : undefined} onClick={() => void openMap()}>
          Architecture
        </button>
      </nav>
      <div className="topbar-tools">
        <button
          type="button"
          className="pr-open"
          aria-haspopup="dialog"
          aria-label={pr ? `Pull request ${pr.snapshot.key} is open. Open another pull request` : 'Open a pull request'}
          data-open={pr ? '' : undefined}
          onClick={showPrDialog}
        >
          <Glyph name="repo" size={15} />
          <span className="pr-open-label">{pr ? `PR #${pr.snapshot.ref.number}` : 'Pull request'}</span>
        </button>
        <SettingsMenu />
        <button type="button" className="icon-button" aria-label="Keyboard shortcuts and definitions" onClick={() => setState({ dialog: 'help' })}>
          <Glyph name="question" size={18} />
        </button>
      </div>
    </header>
  )
}
