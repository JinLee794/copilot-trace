import { createRoot } from 'react-dom/client'
import { openDemo, refreshSessions } from './actions'
import { App } from './App'
import { ErrorBoundary } from './components/ErrorBoundary'
import { getState } from './store'
import { applyThemeSetting } from './applyTheme'
import './styles/base.css'
import './styles/shell.css'
import './styles/panels.css'
import './styles/stage.css'
import './styles/dialogs.css'
import './styles/map.css'
import './styles/review.css'
import './styles/pr.css'
import './styles/dialogue.css'

// The saved theme goes on before the first render, so the scene and the canvases are painted in it from the start.
applyThemeSetting(getState().theme)

// The fictional demo is always what opens first; real sessions are chosen from the picker.
openDemo()
void refreshSessions()

// Deliberately not StrictMode: the scene owns GPU resources that are released in effect cleanups.
createRoot(document.getElementById('root') as HTMLElement).render(
  <ErrorBoundary
    fallback={(error, reset) => (
      <div className="fatal" role="alert">
        <h1>TRACE hit a problem</h1>
        <p>{error.message}</p>
        <button type="button" className="button" onClick={reset}>
          Try again
        </button>
      </div>
    )}
  >
    <App />
  </ErrorBoundary>
)
