// The TRACE page as served inside a Copilot canvas. The bridge must exist before the renderer reads `window.trace`, so
// it is installed by the first import; the renderer itself is the desktop app's, unchanged.
import './install'
import '../../renderer/src/main'
import { startCanvas } from './controller'

startCanvas()
