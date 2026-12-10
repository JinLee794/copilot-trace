// Runs before the TRACE renderer is imported: installs the HTTP bridge as `window.trace`, marks the document as hosted
// in a canvas and applies conservative drawing limits until the server says otherwise.
import { setRenderPolicy } from '../../renderer/src/renderPolicy'
import { createHttpApi } from './httpApi'
import { requestRepoChoice } from './repoChoice'

// getRandomValues, not randomUUID: the canvas is plain-HTTP loopback inside the host's frame, which is not always a
// secure context, and randomUUID exists only in secure contexts.
export const clientId = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('')
export const panelBase = new URL('./', location.href).href

export const canvasApi = createHttpApi({ base: panelBase, clientId, chooseRepository: requestRepoChoice })

window.trace = canvasApi
document.documentElement.dataset.host = 'canvas'
// Live 3D scenes are shared by every TRACE panel of this user: none is drawn until the server seats this view.
setRenderPolicy({ maxDpr: 1.5, maxFps: 30, scene: 'waiting' })
