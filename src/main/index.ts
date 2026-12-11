import { app, BrowserWindow, nativeTheme, session, shell } from 'electron'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { externalLink } from './github'
import { registerIpc } from './ipc'
import { parseFile } from './parseFile'
import { SessionService } from './sessions'

const here = dirname(fileURLToPath(import.meta.url))
let mainWindow: BrowserWindow | null = null

function createWindow(): BrowserWindow {
  const mac = process.platform === 'darwin'
  const win = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 960,
    minHeight: 620,
    show: false,
    title: 'TRACE',
    // The desk colour of the operating system's current theme, for the moment before the page has painted. The page itself follows the saved setting.
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#151210' : '#ece8e0',
    ...(mac ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 16, y: 14 } } : {}),
    webPreferences: {
      preload: join(here, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      spellcheck: false
    }
  })

  // The window only ever shows our own page: no navigation, no pop-ups, no embedded content. The one thing a link can
  // do is open a GitHub page (a pull request, a comment) in the person's own browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    const link = externalLink(url)
    if (link !== null) void shell.openExternal(link)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (event) => event.preventDefault())
  win.webContents.on('will-attach-webview', (event) => event.preventDefault())
  win.once('ready-to-show', () => win.show())
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null
  })

  const devUrl = process.env.ELECTRON_RENDERER_URL
  if (devUrl) void win.loadURL(devUrl)
  else void win.loadFile(join(here, '../renderer/index.html'))
  return win
}

app.whenReady().then(() => {
  app.setName('TRACE')
  // Copying evidence to the clipboard is the only permission the page may use.
  session.defaultSession.setPermissionRequestHandler((_contents, permission, callback) => callback(permission === 'clipboard-sanitized-write'))
  session.defaultSession.setPermissionCheckHandler((_contents, permission) => permission === 'clipboard-sanitized-write')

  registerIpc(() => mainWindow, new SessionService(parseFile))
  mainWindow = createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) mainWindow = createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
