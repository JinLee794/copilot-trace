// The left side of the Architecture tab: which repository and which state of it is being read, what the analysis
// covered, and three lists (parts, findings, entry points) that select the same things the scene draws.
import { useMemo, type ReactElement } from 'react'
import { TIER_INFO, TIER_ORDER, type CodebaseMap } from '@core/arch/types'
import { compact } from '@core/arch/scene'
import { plural } from '@core/format'
import { WORKTREE_HEAD } from '@core/gitTypes'
import { shortSha } from '@core/pr'
import { native } from '../bridge'
import { RefOptions } from '../components/ChangesView'
import { chooseMapRepository, pickMap, retryMap, setMapList, setMapSource } from '../mapActions'
import { useTrace, type MapList, type MapPick } from '../store'
import { findingCounts } from './model'

const ROW_CAP = 300

const LISTS: ReadonlyArray<{ id: MapList; label: string }> = [
  { id: 'parts', label: 'Parts' },
  { id: 'findings', label: 'Findings' },
  { id: 'entries', label: 'Entries' }
]

const same = (a: MapPick | null, kind: MapPick['kind'], index: number): boolean => a !== null && a.kind === kind && a.index === index

function Row({ selected, onClick, children }: { selected: boolean; onClick: () => void; children: React.ReactNode }): ReactElement {
  return (
    <li>
      <button type="button" className="map-row" aria-pressed={selected} onClick={onClick}>
        {children}
      </button>
    </li>
  )
}

function Parts({ map, query }: { map: CodebaseMap; query: string }): ReactElement {
  const pick = useTrace((s) => s.archMap.pick)
  const counts = useMemo(() => findingCounts(map), [map])
  const groups = useMemo(() => {
    const q = query.trim().toLowerCase()
    return TIER_ORDER.map((tier) => ({
      tier,
      items: map.nodes
        .map((n, index) => ({ n, index }))
        .filter(({ n }) => n.tier === tier && (q === '' || n.name.toLowerCase().includes(q) || n.subtitle.toLowerCase().includes(q) || (n.dir ?? '').toLowerCase().includes(q)))
    })).filter((g) => g.items.length > 0)
  }, [map, query])

  if (groups.length === 0) return <p className="empty-note">{query.trim() ? `No part matches “${query.trim()}”.` : 'No parts were found.'}</p>
  return (
    <>
      {groups.map(({ tier, items }) => (
        <section key={tier} className="map-group" aria-label={TIER_INFO[tier].label}>
          <h3 className="map-group-head" title={TIER_INFO[tier].blurb}>
            {TIER_INFO[tier].label}
            <span>{items.length}</span>
          </h3>
          <ul className="map-rows">
            {items.map(({ n, index }) => {
              const c = counts[index] ?? { warn: 0, all: 0 }
              return (
                <Row key={n.id} selected={same(pick, 'node', index)} onClick={() => pickMap({ kind: 'node', index })}>
                  <span className="map-row-main">
                    <span className="map-row-title">{n.name}</span>
                    <span className="map-row-sub">{n.kind === 'component' ? `${plural(n.files, 'file')} · ${compact(n.loc)} lines` : n.subtitle}</span>
                  </span>
                  {c.all > 0 && (
                    <span className="map-badge" data-warn={c.warn > 0 ? '' : undefined} title={plural(c.all, 'finding')}>
                      {c.all}
                      <span className="sr-only"> {c.all === 1 ? 'finding' : 'findings'}</span>
                    </span>
                  )}
                </Row>
              )
            })}
          </ul>
        </section>
      ))}
    </>
  )
}

function Findings({ map, query }: { map: CodebaseMap; query: string }): ReactElement {
  const pick = useTrace((s) => s.archMap.pick)
  const rows = useMemo(() => {
    const q = query.trim().toLowerCase()
    return map.findings
      .map((f, index) => ({ f, index }))
      .filter(({ f }) => q === '' || f.title.toLowerCase().includes(q) || f.detail.toLowerCase().includes(q) || f.kind.includes(q))
      .sort((a, b) => Number(b.f.level === 'warn') - Number(a.f.level === 'warn') || a.index - b.index)
  }, [map, query])

  if (map.findings.length === 0) return <p className="empty-note">The analysis found nothing to flag. That is not a promise that nothing is wrong: it only looks at structure.</p>
  if (rows.length === 0) return <p className="empty-note">No finding matches “{query.trim()}”.</p>
  return (
    <ul className="map-rows">
      {rows.slice(0, ROW_CAP).map(({ f, index }) => (
        <Row key={f.id} selected={same(pick, 'finding', index)} onClick={() => pickMap({ kind: 'finding', index })}>
          <span className="map-row-main">
            <span className="map-row-title">{f.title}</span>
            <span className="map-row-sub">{f.detail}</span>
          </span>
          <span className="map-badge map-level" data-warn={f.level === 'warn' ? '' : undefined}>
            {f.level === 'warn' ? 'Check' : 'Note'}
          </span>
        </Row>
      ))}
      {rows.length > ROW_CAP && <li className="note">Showing the first {ROW_CAP} of {rows.length}. Use the search field to narrow the list.</li>}
    </ul>
  )
}

function Entries({ map, query }: { map: CodebaseMap; query: string }): ReactElement {
  const pick = useTrace((s) => s.archMap.pick)
  const rows = useMemo(() => {
    const q = query.trim().toLowerCase()
    return map.entries
      .map((e, index) => ({ e, index }))
      .filter(({ e }) => q === '' || e.label.toLowerCase().includes(q) || e.path.toLowerCase().includes(q) || e.kind.includes(q))
  }, [map, query])

  if (map.entries.length === 0) return <p className="empty-note">No entry points were recognised: no main script, server, command, container or workflow.</p>
  if (rows.length === 0) return <p className="empty-note">No entry point matches “{query.trim()}”.</p>
  return (
    <ul className="map-rows">
      {rows.slice(0, ROW_CAP).map(({ e, index }) => (
        <Row key={e.id} selected={same(pick, 'entry', index)} onClick={() => pickMap({ kind: 'entry', index })}>
          <span className="map-row-main">
            <span className="map-row-title">{e.label}</span>
            <span className="map-row-sub">
              {e.path}
              {e.line > 0 ? `:${e.line}` : ''}
            </span>
          </span>
          <span className="map-badge map-level">{e.kind}</span>
        </Row>
      ))}
      {rows.length > ROW_CAP && <li className="note">Showing the first {ROW_CAP} of {rows.length}. Use the search field to narrow the list.</li>}
    </ul>
  )
}

export function MapLeft(): ReactElement {
  const state = useTrace((s) => s.archMap)
  const handle = useTrace((s) => s.handle)
  const prOpened = useTrace((s) => s.pr.opened)
  const { status, repo, source, map, list, query } = state
  const canChoose = native !== null && handle !== null
  const busy = status === 'locating' || status === 'loading'

  const counts: Record<MapList, number> = { parts: map?.nodes.length ?? 0, findings: map?.findings.length ?? 0, entries: map?.entries.length ?? 0 }
  const langs = map ? map.stats.langs.slice(0, 4).map((l) => l.lang).join(', ') : ''

  return (
    <section className="panel map-left" aria-label="Parts, findings and entry points">
      <div className="panel-head">
        <h2>Architecture</h2>
        {map && <span className="panel-meta">{plural(map.nodes.length, 'part')}</span>}
      </div>
      <div className="map-body" aria-busy={busy}>
        {prOpened ? (
          // The map reads the pinned head commit of the pull request: there is no other state to choose.
          <div className="map-source">
            <p className="pr-map-source">
              <strong>{prOpened.snapshot.key}</strong>, read at head {shortSha(prOpened.snapshot.headSha)}
            </p>
            {repo && (
              <div className="map-source-actions">
                <button type="button" className="link-button" disabled={busy} onClick={() => void retryMap()}>
                  Analyze again
                </button>
              </div>
            )}
          </div>
        ) : (
          repo && (
            <div className="map-source">
              <label className="range-field">
                <span>Read</span>
                <select value={source} onChange={(e) => setMapSource(e.target.value)} disabled={busy}>
                  {(repo.dirty || source === WORKTREE_HEAD) && <option value={WORKTREE_HEAD}>{repo.dirty ? 'Working tree (uncommitted)' : 'Working tree'}</option>}
                  <RefOptions refs={repo.refs} current={source} />
                </select>
              </label>
              <div className="map-source-actions">
                <button type="button" className="link-button" disabled={busy} onClick={() => void retryMap()}>
                  Analyze again
                </button>
                {canChoose && (
                  <button type="button" className="link-button" disabled={busy} onClick={() => void chooseMapRepository()}>
                    Use a different repository…
                  </button>
                )}
              </div>
            </div>
          )
        )}

        {!map && (
          <p className="empty-note" role="status">
            {status === 'no-repo'
              ? prOpened
                ? 'The architecture map needs a local clone of this repository.'
                : 'No repository was found for this session.'
              : status === 'error'
                ? 'The repository could not be analyzed.'
                : 'Reading the repository…'}
          </p>
        )}

        {map && (
          <>
            <p className="map-stats">
              <strong>{map.repoName}</strong> · {plural(map.stats.analyzed, 'file')} read · {compact(map.stats.loc)} lines{langs ? ` · ${langs}` : ''}
            </p>
            <div className="segmented map-lists" role="group" aria-label="List">
              {LISTS.map((l) => (
                <button key={l.id} type="button" aria-pressed={list === l.id} onClick={() => setMapList(l.id)}>
                  {l.label} <span className="map-count">{counts[l.id]}</span>
                </button>
              ))}
            </div>
            <div className="map-list">
              {list === 'parts' && <Parts map={map} query={query} />}
              {list === 'findings' && <Findings map={map} query={query} />}
              {list === 'entries' && <Entries map={map} query={query} />}
            </div>
            <div className="map-foot note">
              {map.notes.length > 0 && (
                <ul>
                  {map.notes.map((n) => (
                    <li key={n}>{n}</li>
                  ))}
                </ul>
              )}
              <p>
                Imports, routes and channels are read from the code. Which tier a part sits in, and how the front and back are told apart, is a heuristic and is labelled so. Nothing is run.
              </p>
            </div>
          </>
        )}
      </div>
    </section>
  )
}
