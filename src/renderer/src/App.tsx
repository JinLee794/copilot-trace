import { useEffect, type ReactElement } from 'react'
import { native } from './bridge'
import { MapLeft } from './arch/MapLeft'
import { MapRight } from './arch/MapRight'
import { MapStage } from './arch/MapStage'
import { ChangesLeft, ChangesRight } from './components/ChangesView'
import { Dialogs } from './components/Dialogs'
import { ErrorBoundary } from './components/ErrorBoundary'
import { FilterBar } from './components/FilterBar'
import { Inspector } from './components/Inspector'
import { LeftPanel } from './components/LeftPanel'
import { Announcer, StatusBar } from './components/StatusBar'
import { TopBar } from './components/TopBar'
import { Transport } from './components/Transport'
import { useDerived } from './derived'
import { configurePlayhead } from './playhead'
import { withDialogueStops } from './dialogue'
import { PrBanner } from './pr/PrBanner'
import { ReviewStage } from './review/ReviewBoard'
import { useReviewModel } from './review/model'
import { Stage } from './scene/Stage'
import { installShortcuts } from './shortcuts'
import { getState, reducedMotion, setState, useTrace } from './store'
import { applyThemeSetting } from './applyTheme'

export function App(): ReactElement {
  const derived = useDerived()
  const tab = useTrace((s) => s.tab)
  const reviewCenter = useTrace((s) => s.reviewCenter)
  const review = useReviewModel(tab === 'changes')
  const motion = useTrace((s) => s.motion)
  const theme = useTrace((s) => s.theme)
  const prOpen = useTrace((s) => s.pr.opened !== null)

  // CSS reads one attribute, whether the preference came from the setting or from the operating system.
  useEffect(() => {
    const query = window.matchMedia('(prefers-reduced-motion: reduce)')
    const apply = (): void => {
      document.documentElement.dataset.motion = reducedMotion(motion) ? 'reduce' : 'full'
    }
    apply()
    query.addEventListener('change', apply)
    return () => query.removeEventListener('change', apply)
  }, [motion])

  // The same for the theme: the attribute and the painters' palette change together, then the store tells the canvases.
  useEffect(() => {
    const query = window.matchMedia('(prefers-color-scheme: dark)')
    const apply = (): void => {
      const scheme = applyThemeSetting(theme)
      if (scheme !== getState().scheme) setState({ scheme })
    }
    apply()
    query.addEventListener('change', apply)
    return () => query.removeEventListener('change', apply)
  }, [theme])

  // Child effects run first, so the timeline is already subscribed when the playhead announces the new order.
  useEffect(() => {
    configurePlayhead(derived.steps, derived.order, withDialogueStops(derived.track, derived.steps, derived.order))
  }, [derived])

  useEffect(() => installShortcuts(), [])

  useEffect(
    () =>
      native?.onLoadProgress((progress) => {
        const load = getState().load
        if (load.status === 'loading') setState({ load: { ...load, ...progress } })
      }),
    []
  )

  return (
    <div className="app" data-platform={native?.platform ?? 'web'} data-tab={tab} data-pr={prOpen && tab !== 'process' ? '' : undefined}>
      <TopBar />
      {tab === 'process' && <FilterBar />}
      {tab !== 'process' && <PrBanner />}
      <main className="workspace">
        {tab === 'process' ? <LeftPanel derived={derived} /> : tab === 'map' ? <MapLeft /> : <ChangesLeft />}
        {tab === 'map' ? (
          <ErrorBoundary
            fallback={(error, reset) => (
              <section className="stage map-stage" aria-label="Architecture map">
                <div className="empty-state" role="alert">
                  <h2>The architecture map stopped working</h2>
                  <p>{error.message}</p>
                  <div className="state-actions">
                    <button type="button" className="button" onClick={reset}>
                      Try again
                    </button>
                  </div>
                </div>
              </section>
            )}
          >
            <MapStage />
          </ErrorBoundary>
        ) : (
          <ErrorBoundary
            fallback={(error, reset) => (
              <section className="stage stage-failed" aria-label="Session scene">
                <div className="empty-state" role="alert">
                  <h2>The scene stopped working</h2>
                  <p>{error.message}</p>
                  <div className="state-actions">
                    <button type="button" className="button" onClick={reset}>
                      Try again
                    </button>
                    <button
                      type="button"
                      className="button"
                      onClick={() => {
                        setState({ centerView: 'list' })
                        reset()
                      }}
                    >
                      Show the steps as a list
                    </button>
                  </div>
                </div>
              </section>
            )}
          >
            {review && reviewCenter === 'board' ? <ReviewStage model={review} /> : <Stage derived={derived} />}
          </ErrorBoundary>
        )}
        {tab === 'process' ? <Inspector /> : tab === 'map' ? <MapRight /> : <ChangesRight derived={derived} review={review} />}
        {tab === 'process' || (tab === 'changes' && !prOpen) ? <Transport derived={derived} /> : null}
      </main>
      <StatusBar />
      <Dialogs />
      <Announcer derived={derived} />
    </div>
  )
}
