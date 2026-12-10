import { useCallback, useRef, useState, type ReactElement } from 'react'
import { CHIPS } from '@core/filters'
import { plural } from '@core/format'
import { resetFilters, toggleChip, toggleExt, updateFilters } from '../actions'
import { useDerived } from '../derived'
import { KIND_COLOR } from '../scene/theme'
import { useTrace } from '../store'
import { ExtBadge, Glyph } from './glyphs'
import { useDismiss } from './hooks'

function ExtMenu(): ReactElement | null {
  const derived = useDerived()
  const exts = useTrace((s) => s.filters.exts)
  const [open, setOpen] = useState(false)
  const wrap = useRef<HTMLDivElement | null>(null)
  const close = useCallback(() => setOpen(false), [])
  useDismiss(open, close, wrap)
  const list = derived.facets.exts
  if (list.length === 0) return null

  return (
    <div className="menu-wrap" ref={wrap}>
      <button type="button" className="filter-toggle" aria-haspopup="true" aria-expanded={open} aria-pressed={exts.length > 0} onClick={() => setOpen(!open)}>
        <Glyph name="file" size={14} />
        {exts.length === 0 ? 'File types' : `File types · ${exts.length}`}
        <Glyph name="down" size={12} />
      </button>
      {open && (
        <div className="popover ext-menu" role="group" aria-label="File types">
          <p className="setting-note">Keeps steps for the chosen types. Steps with no file type are not affected.</p>
          <ul>
            {list.map(({ ext, count }) => (
              <li key={ext}>
                <button type="button" className="ext-option" aria-pressed={exts.includes(ext)} onClick={() => toggleExt(ext)}>
                  <ExtBadge ext={ext} />
                  <span className="ext-name">.{ext}</span>
                  <span className="count">{count}</span>
                  {exts.includes(ext) && <Glyph name="check" size={14} />}
                </button>
              </li>
            ))}
          </ul>
          {exts.length > 0 && (
            <button type="button" className="link-button" onClick={() => updateFilters({ exts: [] })}>
              Show all types
            </button>
          )}
        </div>
      )}
    </div>
  )
}

export function FilterBar(): ReactElement {
  const derived = useDerived()
  const filters = useTrace((s) => s.filters)
  const { facets } = derived
  const total = derived.steps.length
  const shown = derived.order.length
  const changed =
    filters.failedOnly || filters.query !== '' || filters.exts.length > 0 || filters.showHousekeeping || !filters.showQuiet || CHIPS.some((c) => filters.chips[c.id] !== (c.id !== 'reply'))

  return (
    <div className="filterbar" role="toolbar" aria-label="Filters">
      <div className="chips">
        {CHIPS.map((chip) => {
          const count = facets.chips[chip.id]
          if (count === 0 && !filters.chips[chip.id]) return null
          return (
            <button key={chip.id} type="button" className="chip" aria-pressed={filters.chips[chip.id]} disabled={count === 0} onClick={() => toggleChip(chip.id)}>
              <span className="chip-dot" style={{ background: KIND_COLOR[chip.kinds[0]] }} aria-hidden="true" />
              {chip.label}
              <span className="count">{count}</span>
            </button>
          )
        })}
      </div>
      <div className="filter-extras">
        <button type="button" className="filter-toggle" aria-pressed={filters.failedOnly} disabled={facets.failed === 0} onClick={() => updateFilters({ failedOnly: !filters.failedOnly })}>
          Failed only<span className="count">{facets.failed}</span>
        </button>
        <button type="button" className="filter-toggle" aria-pressed={filters.showQuiet} disabled={facets.quiet === 0} onClick={() => updateFilters({ showQuiet: !filters.showQuiet })}>
          Quiet gaps<span className="count">{facets.quiet}</span>
        </button>
        {facets.housekeeping > 0 && (
          <button type="button" className="filter-toggle" aria-pressed={filters.showHousekeeping} onClick={() => updateFilters({ showHousekeeping: !filters.showHousekeeping })}>
            Housekeeping<span className="count">{facets.housekeeping}</span>
          </button>
        )}
        <ExtMenu />
      </div>
      <div className="filter-status">
        <span className="filter-count" aria-live="off">
          {shown === total ? plural(total, 'step') : `${shown} of ${plural(total, 'step')}`}
        </span>
        {changed && (
          <button type="button" className="link-button" onClick={resetFilters}>
            Clear filters
          </button>
        )}
      </div>
    </div>
  )
}
