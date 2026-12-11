// The right side of the Architecture tab: what the selected part, connection, finding, entry point or interface is,
// why the analysis says so (with the lines it read), and what the session did there. Everything shown is either read
// from the repository by a fixed rule or labelled as a heuristic.
import { useMemo, type ReactElement, type ReactNode } from 'react'
import { findDistricts, type District } from '@core/arch/districts'
import { EDGE_STYLE, LENSES, compact, type ReachDirection } from '@core/arch/scene'
import { TIER_INFO, TIER_ORDER, type ArchEdge, type ArchNode, type CodebaseMap, type Finding } from '@core/arch/types'
import { plural } from '@core/format'
import { openChanges, selectChangedFile } from '../actions'
import { Glyph } from '../components/glyphs'
import { pickMap, setDistrictOpen, setReach } from '../mapActions'
import { useTrace, type MapPick } from '../store'
import { EvidenceList, ProvPill, findingCounts, useOverlay } from './model'
import { PR_LENS } from './MapScene'

const nameOf = (map: CodebaseMap, i: number): string => map.nodes[i]?.name ?? 'unknown'

function Section({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }): ReactElement {
  return (
    <section className="block">
      <h3 className="sec-title">
        <span>{title}</span>
        {aside}
      </h3>
      {children}
    </section>
  )
}

function LinkRow({ onClick, children, selected }: { onClick: () => void; children: ReactNode; selected?: boolean }): ReactElement {
  return (
    <li>
      <button type="button" className="map-link" aria-pressed={selected ?? false} onClick={onClick}>
        {children}
      </button>
    </li>
  )
}

function Head({ title, sub, pills }: { title: string; sub?: string; pills?: ReactNode }): ReactElement {
  return (
    <header className="insp-head">
      <div className="insp-titles">
        <h3 className="insp-title">{title}</h3>
        {sub && <p className="insp-sub">{sub}</p>}
        {pills && <div className="pills map-pills">{pills}</div>}
      </div>
    </header>
  )
}

const Back = ({ onClick }: { onClick: () => void }): ReactElement => (
  <button type="button" className="link-button map-back" onClick={onClick}>
    Back to the overview
  </button>
)

function PartLinks({ map, nodes }: { map: CodebaseMap; nodes: readonly number[] }): ReactElement | null {
  const list = [...new Set(nodes)].filter((n) => map.nodes[n])
  if (list.length === 0) return null
  return (
    <ul className="map-links">
      {list.map((n) => (
        <LinkRow key={n} onClick={() => pickMap({ kind: 'node', index: n })}>
          <span className="map-link-main">{nameOf(map, n)}</span>
          <span className="map-link-sub">{TIER_INFO[map.nodes[n]?.tier ?? 'shared'].label}</span>
        </LinkRow>
      ))}
    </ul>
  )
}

function FindingLinks({ map, indices }: { map: CodebaseMap; indices: readonly number[] }): ReactElement | null {
  if (indices.length === 0) return null
  return (
    <ul className="map-links">
      {indices.map((i) => {
        const f = map.findings[i]
        if (!f) return null
        return (
          <LinkRow key={f.id} onClick={() => pickMap({ kind: 'finding', index: i })}>
            <span className="map-link-main">{f.title}</span>
            <span className="map-badge map-level" data-warn={f.level === 'warn' ? '' : undefined}>
              {f.level === 'warn' ? 'Check' : 'Note'}
            </span>
          </LinkRow>
        )
      })}
    </ul>
  )
}

/* ---------------------------------------------------------------- overview */

function Overview({ map }: { map: CodebaseMap }): ReactElement {
  const query = useTrace((s) => s.archMap.query)
  const lens = useTrace((s) => s.archMap.lens)
  const q = query.trim().toLowerCase()
  const seams = useMemo(
    () =>
      map.interfaces
        .map((s, index) => ({ s, index }))
        .filter(({ s }) => q === '' || s.name.toLowerCase().includes(q) || s.kind.includes(q))
        .sort((a, b) => Number(a.s.status === 'matched') - Number(b.s.status === 'matched') || a.index - b.index),
    [map, q]
  )
  const warnings = map.findings.filter((f) => f.level === 'warn').length
  const prMode = useTrace((s) => s.pr.opened !== null)
  const lensInfo = prMode && lens === 'session' ? PR_LENS : LENSES.find((l) => l.id === lens)

  return (
    <>
      <Head
        title={map.repoName}
        sub={`${plural(map.nodes.length, 'part')} in ${plural(map.tiers.length, 'tier')} · ${plural(map.edges.length, 'connection')} · ${plural(map.entries.length, 'entry point')}`}
      />
      <p className="note">
        Select a block, a connection, or a row on the left to see what it is and which lines of code say so. {lensInfo ? `${lensInfo.label}: ${lensInfo.blurb}` : ''}
      </p>
      {map.findings.length > 0 && (
        <Section title="Findings" aside={<span className="panel-meta">{warnings > 0 ? `${warnings} to check` : 'notes only'}</span>}>
          <FindingLinks
            map={map}
            indices={map.findings
              .map((_, i) => i)
              .sort((a, b) => Number(map.findings[b]?.level === 'warn') - Number(map.findings[a]?.level === 'warn') || a - b)
              .slice(0, 8)}
          />
          {map.findings.length > 8 && <p className="note">The Findings list on the left has all {map.findings.length}.</p>}
        </Section>
      )}
      <Section title="Seams between parts" aside={<ProvPill value="derived" />}>
        {seams.length === 0 ? (
          <p className="note">{map.interfaces.length === 0 ? 'No IPC channels, HTTP routes, sockets or exposed objects were found.' : `No seam matches “${query.trim()}”.`}</p>
        ) : (
          <ul className="map-links">
            {seams.slice(0, 40).map(({ s, index }) => (
              <LinkRow key={s.id} onClick={() => pickMap({ kind: 'interface', index })}>
                <span className="map-link-main map-mono">{s.name}</span>
                <span className="map-badge map-level" data-warn={s.status === 'matched' ? undefined : ''}>
                  {s.status === 'matched' ? s.kind : s.status === 'no-provider' ? 'No provider' : 'No consumer'}
                </span>
              </LinkRow>
            ))}
          </ul>
        )}
        {seams.length > 40 && <p className="note">Showing 40 of {seams.length}. Use the search field to narrow the list.</p>}
      </Section>
      <Section title="Tiers" aside={<ProvPill value="heuristic" />}>
        <dl className="map-defs">
          {TIER_ORDER.filter((t) => map.tiers.includes(t)).map((t) => (
            <div key={t}>
              <dt>{TIER_INFO[t].label}</dt>
              <dd>{TIER_INFO[t].blurb}</dd>
            </div>
          ))}
        </dl>
        <p className="note">Tiers are guessed from folder names, imports and what runs where. They place the blocks; they are not a verdict on the design.</p>
      </Section>
    </>
  )
}

/* ---------------------------------------------------------------- a part */

function Reach({ node }: { node: number }): ReactElement {
  const trace = useTrace((s) => s.archMap.reach)
  const options: ReadonlyArray<{ d: ReachDirection; label: string }> = [
    { d: 'down', label: 'What it uses' },
    { d: 'up', label: 'What uses it' },
    { d: 'both', label: 'Both' }
  ]
  return (
    <div className="segmented" role="group" aria-label="Trace connections">
      {options.map((o) => {
        const on = trace?.node === node && trace.direction === o.d
        return (
          <button key={o.d} type="button" aria-pressed={on} onClick={() => setReach(on ? null : node, o.d)}>
            {o.label}
          </button>
        )
      })}
    </div>
  )
}

function Connections({ map, node }: { map: CodebaseMap; node: number }): ReactElement {
  const pick = useTrace((s) => s.archMap.pick)
  const rows = useMemo(
    () =>
      map.edges
        .map((e, index) => ({ e, index }))
        .filter(({ e }) => e.from === node || e.to === node)
        .sort((a, b) => b.e.weight - a.e.weight),
    [map, node]
  )
  if (rows.length === 0) return <p className="note">Nothing in the analyzed code connects to this part.</p>
  return (
    <ul className="map-links">
      {rows.slice(0, 30).map(({ e, index }) => {
        const out = e.from === node
        return (
          <LinkRow key={e.id} selected={pick?.kind === 'edge' && pick.index === index} onClick={() => pickMap({ kind: 'edge', index })}>
            <span className="map-link-main">
              <span aria-hidden="true">{out ? '→' : '←'}</span> {nameOf(map, out ? e.to : e.from)}
              <span className="sr-only">{out ? ', it uses' : ', uses it'}</span>
            </span>
            <span className="map-link-sub">
              {EDGE_STYLE[e.kind].label}
              {e.weight > 1 ? ` · ${e.weight}` : ''}
            </span>
          </LinkRow>
        )
      })}
      {rows.length > 30 && <li className="note">Showing the 30 strongest of {rows.length}.</li>}
    </ul>
  )
}

function Activity({ map, node, index }: { map: CodebaseMap; node: ArchNode; index: number }): ReactElement | null {
  const overlay = useOverlay()
  const pullRequest = useTrace((s) => s.pr.opened !== null)
  const a = overlay?.nodes[index]
  if (!overlay || !a) return null
  const files = node.fileIds
    .map((id) => ({ id, path: map.files[id]?.path ?? '', act: overlay.files.get(id) }))
    .filter((f) => f.act && (f.act.reads + f.act.edits + f.act.failures > 0 || f.act.change))
  if (a.touchedFiles === 0 && a.changedFiles === 0) return null
  const open = async (path: string): Promise<void> => {
    await openChanges()
    selectChangedFile(path)
  }
  return (
    <Section title={pullRequest ? 'In this pull request' : 'In this session'} aside={<ProvPill value={pullRequest ? 'derived' : 'recorded'} />}>
      {pullRequest ? (
        <p className="note">
          {plural(a.changedFiles, 'changed file')} here: <span className="add">+{a.added}</span> <span className="del">−{a.removed}</span>. GitHub lists the changed files of the pinned revision; they are matched to this part by file path.
        </p>
      ) : (
        <>
          <p className="note">
            {a.touchedFiles > 0
              ? `${plural(a.touchedFiles, 'file')} here ${a.touchedFiles === 1 ? 'was' : 'were'} touched: ${plural(a.edits, 'edit')}, ${plural(a.reads, 'read')}, ${a.failures} failed.`
              : 'No recorded step touched a file here.'}{' '}
            Steps are matched to this part by file path.
          </p>
          {a.changedFiles > 0 && (
            <p className="note">
              {plural(a.changedFiles, 'file')} in the final changes: <span className="add">+{a.added}</span> <span className="del">−{a.removed}</span>
            </p>
          )}
        </>
      )}
      {files.length > 0 && (
        <ul className="map-links">
          {files.slice(0, 12).map(({ id, path, act }) => (
            <li key={id} className="map-file">
              <code title={path}>{path}</code>
              <span className="map-link-sub">
                {pullRequest ? (act?.change?.status ?? '') : act && act.edits > 0 ? 'edited' : act && act.reads > 0 ? 'read' : ''}
                {act && act.failures > 0 ? ' · failed' : ''}
              </span>
              {act?.change && (
                <button type="button" className="link-button" onClick={() => void open(act.change?.path ?? path)}>
                  Open in Final changes
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </Section>
  )
}

function Part({ map, index }: { map: CodebaseMap; index: number }): ReactElement {
  const n = map.nodes[index] as ArchNode
  const counts = useMemo(() => findingCounts(map), [map])
  const mine = map.findings.map((f, i) => ({ f, i })).filter(({ f }) => f.nodes.includes(index))
  const largest = n.fileIds.slice(0, 8).map((id) => map.files[id]).filter((f): f is NonNullable<typeof f> => f !== undefined)

  return (
    <>
      <Head
        title={n.name}
        sub={n.subtitle}
        pills={
          <>
            <span className="tag">{TIER_INFO[n.tier].label}</span>
            {n.kind !== 'component' && <span className="tag">{n.kind === 'infra' ? `Infrastructure${n.infraKind ? ` · ${n.infraKind}` : ''}` : `Outside the repository${n.externalCategory ? ` · ${n.externalCategory}` : ''}`}</span>}
            {n.runtime && <span className="tag">{n.runtime === 'browser' ? 'Runs in the browser' : n.runtime === 'node' ? 'Runs on a server or desktop host' : 'Runs in both'}</span>}
          </>
        }
      />
      <Reach node={index} />

      <Section title="Why this tier" aside={<ProvPill value="heuristic" />}>
        <p className="note">{n.tierConfidence === 'high' ? 'Strong signals.' : n.tierConfidence === 'medium' ? 'Some signals agree.' : 'Weak signals. Treat this placement as a guess.'}</p>
        {n.tierWhy.length > 0 && (
          <ul className="map-bullets">
            {n.tierWhy.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        )}
      </Section>

      {n.kind === 'component' && (
        <Section title="Size" aside={<ProvPill value="derived" />}>
          <dl className="map-facts">
            <div>
              <dt>Files</dt>
              <dd>{n.files}</dd>
            </div>
            <div>
              <dt>Lines</dt>
              <dd>{compact(n.loc)}</dd>
            </div>
            <div>
              <dt>Used by</dt>
              <dd>{plural(n.fanIn, 'part')}</dd>
            </div>
            <div>
              <dt>Uses</dt>
              <dd>{plural(n.fanOut, 'part')}</dd>
            </div>
            <div>
              <dt>Tests</dt>
              <dd>{n.testFiles === null ? 'none in repo' : plural(n.testFiles, 'file')}</dd>
            </div>
            <div>
              <dt>Languages</dt>
              <dd>{n.langs.join(', ') || 'unknown'}</dd>
            </div>
          </dl>
        </Section>
      )}

      {n.detail.length > 0 && (
        <Section title="Details" aside={<ProvPill value="derived" />}>
          <ul className="map-bullets">
            {n.detail.map((d) => (
              <li key={d}>{d}</li>
            ))}
          </ul>
        </Section>
      )}

      <Activity map={map} node={n} index={index} />

      {(counts[index]?.all ?? 0) > 0 && (
        <Section title="Findings">
          <FindingLinks map={map} indices={mine.map(({ i }) => i)} />
        </Section>
      )}

      {n.entryIds.length > 0 && (
        <Section title="Entry points" aside={<ProvPill value="derived" />}>
          <ul className="map-links">
            {n.entryIds.map((id) => {
              const e = map.entries[id]
              if (!e) return null
              return (
                <LinkRow key={e.id} onClick={() => pickMap({ kind: 'entry', index: id })}>
                  <span className="map-link-main">{e.label}</span>
                  <span className="map-link-sub">{e.kind}</span>
                </LinkRow>
              )
            })}
          </ul>
        </Section>
      )}

      <Section title="Connections" aside={<ProvPill value="derived" />}>
        <Connections map={map} node={index} />
      </Section>

      {n.packages.length > 0 && (
        <Section title="Packages it imports" aside={<ProvPill value="derived" />}>
          <p className="map-chips">
            {n.packages.slice(0, 10).map((p) => (
              <span key={p.name} className="tag" title={plural(p.files, 'file')}>
                {p.name}
              </span>
            ))}
          </p>
        </Section>
      )}

      {largest.length > 0 && (
        <Section title="Largest files">
          <ul className="map-links">
            {largest.map((f) => (
              <li key={f.path} className="map-file">
                <code title={f.path}>{f.path}</code>
                <span className="map-link-sub">{compact(f.loc)} lines</span>
              </li>
            ))}
          </ul>
        </Section>
      )}
    </>
  )
}

/* ---------------------------------------------------------------- a connection */

function Connection({ map, index }: { map: CodebaseMap; index: number }): ReactElement {
  const e = map.edges[index] as ArchEdge
  const style = EDGE_STYLE[e.kind]
  return (
    <>
      <Head title={`${nameOf(map, e.from)} → ${nameOf(map, e.to)}`} sub={style.label} pills={<ProvPill value={e.provenance} />} />
      <p className="note">{style.blurb}</p>
      <Section title="Between">
        <PartLinks map={map} nodes={[e.from, e.to]} />
      </Section>
      <Section title="What travels along it">
        <p className="note">
          {plural(e.weight, 'link')} behind this line{e.typeOnly ? ', all type-only imports, which ship no code' : ''}.
        </p>
        {e.labels.length > 0 && (
          <p className="map-chips">
            {e.labels.map((l) => (
              <span key={l} className="tag map-mono">
                {l}
              </span>
            ))}
          </p>
        )}
      </Section>
      {e.findings.length > 0 && (
        <Section title="Findings">
          <FindingLinks map={map} indices={e.findings} />
        </Section>
      )}
      <Section title="Lines that say so">
        <EvidenceList items={e.evidence} />
        {e.weight > e.evidence.length && <p className="note">A sample. {plural(e.weight, 'link')} in all.</p>}
      </Section>
    </>
  )
}

/* ---------------------------------------------------------------- a finding */

const KIND_HELP: Record<Finding['kind'], string> = {
  cycle: 'Parts that import each other, directly or through others. Changes in one can ripple to the rest.',
  layer: 'A part reaches into a tier that, by the usual layering, should not depend on it.',
  runtime: 'Code meant for the browser reaches code that needs Node or the desktop host, or the reverse.',
  unresolved: 'A relative import that points at nothing in the repository.',
  hotspot: 'A part, or file, that is far larger than its neighbours. Size alone is not a defect.',
  untested: 'No test file imports anything in this part. Tests may exist in a way the analysis cannot see.',
  unreferenced: 'Nothing in the analyzed code imports this file, and it is not an entry point.',
  'no-provider': 'A channel or route is used, but no handler for it was found.',
  'no-consumer': 'A channel or route is handled, but nothing was found that calls it.',
  'infra-ref': 'A build or deploy file points at a path or file that is not in the repository.'
}

function FindingView({ map, index }: { map: CodebaseMap; index: number }): ReactElement {
  const f = map.findings[index] as Finding
  return (
    <>
      <Head
        title={f.title}
        sub={f.level === 'warn' ? 'Worth checking' : 'For context'}
        pills={
          <>
            <ProvPill value={f.provenance} />
            <span className="tag">{f.kind}</span>
          </>
        }
      />
      <p className="body-text">{f.detail}</p>
      <p className="note">{KIND_HELP[f.kind]} This is a structural observation, not a score of quality or risk.</p>
      {f.nodes.length > 0 && (
        <Section title="Parts involved">
          <PartLinks map={map} nodes={f.nodes} />
        </Section>
      )}
      {f.edges.length > 0 && (
        <Section title="Connections involved">
          <ul className="map-links">
            {f.edges.slice(0, 12).map((i) => {
              const e = map.edges[i]
              if (!e) return null
              return (
                <LinkRow key={e.id} onClick={() => pickMap({ kind: 'edge', index: i })}>
                  <span className="map-link-main">
                    {nameOf(map, e.from)} → {nameOf(map, e.to)}
                  </span>
                  <span className="map-link-sub">{EDGE_STYLE[e.kind].label}</span>
                </LinkRow>
              )
            })}
          </ul>
        </Section>
      )}
      <Section title="Lines that say so">
        <EvidenceList items={f.evidence} empty={f.files.length > 0 ? 'See the files below.' : undefined} />
        {f.files.length > 0 && (
          <ul className="map-links">
            {f.files.slice(0, 10).map((id) => (
              <li key={id} className="map-file">
                <code title={map.files[id]?.path}>{map.files[id]?.path}</code>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </>
  )
}

/* ---------------------------------------------------------------- an entry point, a seam */

function EntryView({ map, index }: { map: CodebaseMap; index: number }): ReactElement {
  const e = map.entries[index]
  if (!e) return <p className="note">That entry point is no longer in the map.</p>
  return (
    <>
      <Head title={e.label} sub={e.kind} pills={<ProvPill value={e.provenance} />} />
      <p className="body-text">{e.why}</p>
      <Section title="Where">
        <EvidenceList items={[{ path: e.path, line: e.line, text: '', role: e.kind }]} />
      </Section>
      {e.node >= 0 && (
        <Section title="Held by">
          <PartLinks map={map} nodes={[e.node]} />
        </Section>
      )}
    </>
  )
}

function SeamView({ map, index }: { map: CodebaseMap; index: number }): ReactElement {
  const s = map.interfaces[index]
  if (!s) return <p className="note">That seam is no longer in the map.</p>
  const status =
    s.status === 'matched' ? 'Both sides were found in this repository.' : s.status === 'no-provider' ? 'Something uses this, but no handler was found.' : 'A handler exists, but nothing was found that uses it.'
  return (
    <>
      <Head title={s.name} sub={s.kind} pills={<ProvPill value={s.status === 'matched' ? 'derived' : 'heuristic'} />} />
      <p className="note">{status}</p>
      {s.status !== 'matched' && <p className="note">That nothing was found is an absence in the text that was read. A name built at run time, or a handler in another repository, would not show up here.</p>}
      <Section title="Provided by">
        <PartLinks map={map} nodes={s.providerNodes} />
        <EvidenceList items={s.providers} empty="No handler was found." />
      </Section>
      <Section title="Used by">
        <PartLinks map={map} nodes={s.consumerNodes} />
        <EvidenceList items={s.consumers} empty="No caller was found." />
      </Section>
    </>
  )
}

/** A folder of parts, drawn as one block while it is folded. */
function DistrictView({ map, index }: { map: CodebaseMap; index: number }): ReactElement {
  const districts = useMemo(() => findDistricts(map), [map])
  const open = useTrace((s) => s.archMap.open)
  const d = districts[index] as District
  const parts = d.nodes.map((i) => map.nodes[i] as ArchNode)
  const files = parts.reduce((s, n) => s + n.files, 0)
  const loc = parts.reduce((s, n) => s + n.loc, 0)
  const nodes = new Set(d.nodes)
  const mine = map.findings.map((f, i) => ({ f, i })).filter(({ f }) => f.nodes.some((n) => nodes.has(n)))
  const isOpen = open.includes(d.id)

  return (
    <>
      <Head
        title={d.name}
        sub={`${plural(parts.length, 'part')} in ${d.path}`}
        pills={
          <>
            <span className="tag">{TIER_INFO[d.tier].label}</span>
            <span className="tag">Folder of parts</span>
          </>
        }
      />
      <p className="note">These parts sit in one folder, so the map draws them as one block and adds up their connections to the rest. Open the district to see each part.</p>
      <div className="state-actions">
        <button type="button" className="button" onClick={() => setDistrictOpen(d.id, !isOpen)}>
          {isOpen ? 'Fold into one block' : 'Open its parts'}
        </button>
      </div>

      <Section title="Size" aside={<ProvPill value="derived" />}>
        <dl className="map-facts">
          <div>
            <dt>Parts</dt>
            <dd>{parts.length}</dd>
          </div>
          <div>
            <dt>Files</dt>
            <dd>{files}</dd>
          </div>
          <div>
            <dt>Lines</dt>
            <dd>{compact(loc)}</dd>
          </div>
          <div>
            <dt>Findings</dt>
            <dd>{mine.length}</dd>
          </div>
        </dl>
      </Section>

      <Section title="Parts">
        <PartLinks map={map} nodes={d.nodes} />
      </Section>

      {mine.length > 0 && (
        <Section title="Findings" aside={<ProvPill value="derived" />}>
          <FindingLinks map={map} indices={mine.map(({ i }) => i)} />
        </Section>
      )}
    </>
  )
}

/* ---------------------------------------------------------------- the panel */

function titleFor(map: CodebaseMap | null, pick: MapPick | null): string {
  if (!map || !pick) return 'Inspector'
  switch (pick.kind) {
    case 'node':
      return 'Part'
    case 'edge':
      return 'Connection'
    case 'finding':
      return 'Finding'
    case 'entry':
      return 'Entry point'
    case 'interface':
      return 'Seam'
    case 'district':
      return 'Folder'
  }
}

export function MapRight(): ReactElement {
  const map = useTrace((s) => s.archMap.map)
  const pick = useTrace((s) => s.archMap.pick)
  const districts = useMemo(() => (map ? findDistricts(map) : []), [map])

  let body: ReactElement
  if (!map) {
    body = <p className="empty-note">The parts, their connections and the lines that show them appear here once the repository has been analyzed.</p>
  } else if (!pick) {
    body = <Overview map={map} />
  } else {
    const gone = (list: readonly unknown[]): boolean => list[pick.index] === undefined
    const missing =
      (pick.kind === 'node' && gone(map.nodes)) ||
      (pick.kind === 'edge' && gone(map.edges)) ||
      (pick.kind === 'finding' && gone(map.findings)) ||
      (pick.kind === 'district' && gone(districts))
    body = (
      <>
        <Back onClick={() => pickMap(null)} />
        {missing ? (
          <p className="note">That item is not in the current map.</p>
        ) : pick.kind === 'node' ? (
          <Part map={map} index={pick.index} />
        ) : pick.kind === 'edge' ? (
          <Connection map={map} index={pick.index} />
        ) : pick.kind === 'finding' ? (
          <FindingView map={map} index={pick.index} />
        ) : pick.kind === 'entry' ? (
          <EntryView map={map} index={pick.index} />
        ) : pick.kind === 'district' ? (
          <DistrictView map={map} index={pick.index} />
        ) : (
          <SeamView map={map} index={pick.index} />
        )}
      </>
    )
  }

  return (
    <section className="panel inspector map-right" aria-label="Inspector">
      <div className="panel-head">
        <h2>{titleFor(map, pick)}</h2>
        {pick && (
          <button type="button" className="icon-button" aria-label="Clear the selection" onClick={() => pickMap(null)}>
            <Glyph name="close" size={16} />
          </button>
        )}
      </div>
      <div className="inspector-scroll" key={pick ? `${pick.kind}:${pick.index}` : 'overview'}>
        {body}
      </div>
    </section>
  )
}
