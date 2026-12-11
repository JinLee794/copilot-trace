// The centre of the Architecture tab. It reads the `archMap` slice of the store and hands everything to `MapScene`, which
// draws the map from props alone so that other views can embed it.
import { useMemo, type ReactElement } from 'react'
import { crowded, findDistricts } from '@core/arch/districts'
import { WORKTREE_HEAD } from '@core/gitTypes'
import { shortSha } from '@core/pr'
import { native } from '../bridge'
import { chooseMapRepository, pickMap, retryMap, setDistrictOpen, setGroup, setLens, setReach, setTilt, toggleQuality } from '../mapActions'
import { showPrDialog } from '../prActions'
import { useTrace } from '../store'
import { LensNote, MapScene, MapToolbar } from './MapScene'
import { useOverlay } from './model'

/* ---------------------------------------------------------------- states that have no scene yet */

function Skeleton(): ReactElement {
  return (
    <div className="skeleton" aria-hidden="true">
      {[78, 64, 88, 52, 70, 60].map((w, i) => (
        <span key={i} style={{ width: `${w}%` }} />
      ))}
    </div>
  )
}

function MapState(): ReactElement {
  const status = useTrace((s) => s.archMap.status)
  const error = useTrace((s) => s.archMap.error)
  const handle = useTrace((s) => s.handle)
  const prOpened = useTrace((s) => s.pr.opened)
  // Choosing another repository would detach the map from the pinned revision; a pull request is re-opened instead.
  const canChoose = native !== null && handle !== null && prOpened === null

  if (prOpened && status === 'no-repo') {
    const { architecture, key, headSha } = prOpened.snapshot
    return (
      <div className="empty-state">
        <h2>The architecture map needs a local clone</h2>
        <p>{architecture.note ?? `The map reads the files of ${key} at ${shortSha(headSha)} from a clone on this computer.`}</p>
        <p>The changed files, the change brief and the review threads do not need one; diffs come from GitHub.</p>
        <div className="state-actions">
          <button type="button" className="button" onClick={showPrDialog}>
            Choose a local clone…
          </button>
        </div>
      </div>
    )
  }
  if (status === 'no-repo') {
    return (
      <div className="empty-state">
        <h2>No repository to map</h2>
        <p>
          {native
            ? 'This session did not record a working folder inside a Git repository that still exists on this computer.'
            : 'Reading a repository needs the desktop app.'}
        </p>
        {canChoose && (
          <div className="state-actions">
            <button type="button" className="button" onClick={() => void chooseMapRepository()}>
              Choose repository…
            </button>
          </div>
        )}
      </div>
    )
  }
  if (status === 'error') {
    return (
      <div className="empty-state">
        <h2>The repository could not be analyzed</h2>
        <p role="alert">{error ?? 'Something went wrong while reading the repository.'}</p>
        <div className="state-actions">
          <button type="button" className="button" onClick={() => void retryMap()}>
            Try again
          </button>
          {canChoose && (
            <button type="button" className="button" onClick={() => void chooseMapRepository()}>
              Choose repository…
            </button>
          )}
        </div>
      </div>
    )
  }
  return (
    <div className="empty-state" aria-busy="true">
      <Skeleton />
      <h2>{status === 'loading' ? 'Reading and analyzing the repository' : 'Finding the repository'}</h2>
      <p role="status">The files are read from Git and analyzed on this computer. Nothing is run, and nothing leaves it.</p>
    </div>
  )
}

/* ---------------------------------------------------------------- the stage */

export function MapStage(): ReactElement {
  const status = useTrace((s) => s.archMap.status)
  const map = useTrace((s) => s.archMap.map)
  const lens = useTrace((s) => s.archMap.lens)
  const tilt = useTrace((s) => s.archMap.tilt)
  const quality = useTrace((s) => s.archMap.showQuality)
  const pick = useTrace((s) => s.archMap.pick)
  const trace = useTrace((s) => s.archMap.reach)
  const error = useTrace((s) => s.archMap.error)
  const shown = useTrace((s) => s.archMap.shown)
  const group = useTrace((s) => s.archMap.group)
  const open = useTrace((s) => s.archMap.open)
  const overlay = useOverlay()
  const prMode = useTrace((s) => s.pr.opened !== null)
  const ready = map !== null && (status === 'ready' || status === 'loading' || status === 'error')
  const notice = status === 'error' ? `${error ?? 'The repository could not be read again.'} The map below is still ${shown === WORKTREE_HEAD ? 'the working tree' : shown !== '' ? shown : 'the last one that was read'}.` : null

  // Folders fold by themselves when the picture is crowded, and the person can switch that either way.
  const districts = useMemo(() => (map ? findDistricts(map) : []), [map])
  const folding = map !== null && districts.length > 0 && (group ?? crowded(map, districts))
  const openSet = useMemo(() => new Set(open), [open])
  const fold = useMemo(() => (folding ? { open: openSet, onOpen: setDistrictOpen } : null), [folding, openSet])
  const grouping = useMemo(
    () =>
      districts.length === 0
        ? null
        : {
            on: folding,
            open: folding ? districts.filter((d) => openSet.has(d.id)).map((d) => ({ id: d.id, name: d.name })) : [],
            onToggle: () => setGroup(!folding),
            onFold: (id: string) => setDistrictOpen(id, false)
          },
    [districts, folding, openSet]
  )

  return (
    <section className="stage map-stage" aria-label="Architecture map">
      {ready ? (
        <MapScene
          map={map}
          overlay={overlay}
          lens={lens}
          tilt={tilt}
          showQuality={quality}
          pick={pick}
          reach={trace}
          fold={fold}
          onPick={pickMap}
          busy={status === 'loading'}
          notice={notice}
          pullRequest={prMode}
          toolbar={(camera) => (
            <>
              <MapToolbar
                map={map}
                lens={lens}
                tilt={tilt}
                showQuality={quality}
                reach={trace}
                camera={camera}
                grouping={grouping}
                pullRequest={prMode}
                onLens={setLens}
                onTilt={setTilt}
                onToggleQuality={toggleQuality}
                onClearReach={() => setReach(null)}
              />
              <LensNote lens={lens} overlay={overlay} pullRequest={prMode} />
            </>
          )}
        />
      ) : (
        <MapState />
      )}
    </section>
  )
}
