import { deliverOpenedFilesTo, filesFromArgs, openFileInApp } from './opened-files'
import { reachablePosition } from './window-bounds'
import { join } from 'node:path'
import { app, BrowserWindow, ipcMain, nativeTheme, screen, shell } from 'electron'
import { describeError, sqliteWorkersAlive, useKnownHostsFile } from '@dbmastermind/core'
import { API_CHANNEL, type IpcResult, type MastermindApi } from '@shared/api'
import { api, db } from './api'
import { buildMenu } from './menu'
import { flushHistory } from './library'
import { flushConnections, loadConnections } from './connections'
import { getSettings, loadSettings } from './settings'
import { watchTeamFolder } from './team'
import { watchProposals } from './proposals-watch'
import { applyMcpHttp } from './mcp-http'
import { isMcpMode, runMcpMode } from './mcp-mode'
import { configureDataDir, dataPath, readJson, writeJson } from './storage'
import { swapMacUpdateBeforeKill } from './mac-update'
import { setBeforeInstall, setInstallFailed, startUpdateChecks } from './updates'
import { askPageAboutEdits, ExitGuard } from './exit-guard'
import { keepChosenSqlFilesIn } from './sql-files'
import { keepChosenPathsIn, rememberChosenPath } from './chosen-paths'
import { settleTransactionsBeforeQuit } from './transactions'
import { explainMissingSandbox } from './linux-sandbox'
import { ipcSender, registerPluginScheme, startPlugins } from './plugins'
import { ensureConnected } from './api'

configureDataDir()
explainMissingSandbox()

let mainWindow: BrowserWindow | null = null
let quitting = false
/**
 * What leaving the app would lose is asked about for each attempt to leave (exit-guard.ts): nothing is remembered from
 * one attempt to the next, so edits made after a cancelled quit are asked about again.
 */
const exitGuard = new ExitGuard({
  edits: () => {
    const w = mainWindow
    if (!w || w.isDestroyed()) return Promise.resolve(true)
    return askPageAboutEdits((code) => w.webContents.executeJavaScript(code, true))
  },
  transactions: () => settleTransactionsBeforeQuit(db, mainWindow),
})
/** Set for the one close an attempt agreed to: the 'close' event it causes goes through. */
let closeAgreed = false

interface WindowState {
  width: number
  height: number
  x?: number
  y?: number
  maximized?: boolean
}

/**
 * E2E runs on a machine someone is using (DBM_E2E_BACKGROUND, development builds only): no Dock icon, the app never
 * becomes active, and the window opens off-screen without taking the focus.
 */
const e2eBackground = !app.isPackaged && !!process.env.DBM_E2E_BACKGROUND

function createWindow() {
  const state = readJson<WindowState>('window.json', { width: 1440, height: 900 })
  const theme = getSettings().theme
  nativeTheme.themeSource = theme
  // A test run's window stays on the main display, in its far corner: a window placed off every screen is moved by
  // macOS onto the nearest display, which can be a second monitor somebody is working on.
  const main = e2eBackground ? screen.getPrimaryDisplay().workArea : undefined
  const saved = main ? undefined : reachablePosition(state, screen.getAllDisplays().map((d) => d.workArea))
  mainWindow = new BrowserWindow({
    width: state.width,
    height: state.height,
    x: main ? main.x + main.width - 40 : saved?.x,
    y: main ? main.y + main.height - 40 : saved?.y,
    minWidth: 900,
    minHeight: 560,
    show: false,
    title: 'DB Mastermind',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#16181d' : '#ffffff',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 14, y: 13 },
    icon: join(__dirname, '../../resources/icon.png'),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      // The preload is one CommonJS bundle that only needs contextBridge/ipcRenderer/webUtils, so it runs sandboxed.
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  })
  if (state.maximized) mainWindow.maximize()

  mainWindow.once('ready-to-show', () => (e2eBackground ? mainWindow?.showInactive() : mainWindow?.show()))
  mainWindow.on('close', (event) => {
    if (!mainWindow) return
    // Closing the window drops the page and its unsaved grid edits (on a Mac too, where the app stays); on Windows and
    // Linux it also quits, so open transactions are asked about while the window is still there.
    if (!quitting && !closeAgreed) {
      event.preventDefault()
      const last = process.platform !== 'darwin'
      void exitGuard.attempt(last ? 'close-last-window' : 'close-window').then((ok) => {
        if (!ok || !mainWindow) return
        // The quit that closing the last window causes doesn't ask again; if the window is still there shortly after
        // (something kept it open), that quit isn't coming and the pass is off.
        const window = mainWindow
        const cancelPass = last ? exitGuard.passNextQuit() : undefined
        closeAgreed = true
        window.close()
        if (cancelPass) setTimeout(() => !window.isDestroyed() && cancelPass(), 500)
      })
      return
    }
    closeAgreed = false
    const bounds = mainWindow.getNormalBounds()
    writeJson('window.json', { ...bounds, maximized: mainWindow.isMaximized() } satisfies WindowState)
  })
  mainWindow.on('closed', () => (mainWindow = null))

  // Links open in the browser, never inside the app.
  mainWindow.webContents.setWindowOpenHandler(({ url, referrer }) => {
    // (A plugin frame has no allow-popups; should one ask anyway, nothing opens.)
    if (/^dbm-plugin:/i.test(referrer.url)) return { action: 'deny' }
    if (/^https?:\/\//.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  // Once the page has asked for the files it was started with, later ones go straight to it.
  const window = mainWindow
  window.webContents.on('did-finish-load', () => deliverOpenedFilesTo(undefined))
  ipcMain.removeAllListeners('files:listening')
  ipcMain.on('files:listening', () => deliverOpenedFilesTo((path) => !window.isDestroyed() && window.webContents.send('file:open', path)))
  window.on('closed', () => deliverOpenedFilesTo(undefined))
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (url !== mainWindow?.webContents.getURL()) event.preventDefault()
  })

  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

function startApp() {
  if (!app.requestSingleInstanceLock()) {
    app.quit()
    return
  }
  if (e2eBackground && process.platform === 'darwin') app.setActivationPolicy('accessory')
  keepChosenSqlFilesIn(dataPath('chosen-sql-files.json'))
  keepChosenPathsIn(dataPath('chosen-paths.json'))
  // A drop: the preload resolved the path from the dropped File itself (a page can't make up a File with a path).
  ipcMain.on('file:dropped', (_e, path: unknown) => typeof path === 'string' && rememberChosenPath(path))
  ipcMain.handle(API_CHANNEL, async (event, method: keyof MastermindApi, args: unknown[]): Promise<IpcResult<unknown>> => {
    // Only the app's own page has the preload; a call from any frame inside it (a plugin's) is refused.
    if (!event.senderFrame || event.senderFrame.parent !== null) return { ok: false, error: { message: 'Not allowed from this frame' } }
    const fn = api[method] as ((...a: unknown[]) => Promise<unknown>) | undefined
    if (typeof fn !== 'function') return { ok: false, error: { message: `Unknown method ${String(method)}` } }
    try {
      return { ok: true, value: await ipcSender.run(event.sender.id, () => fn(...(Array.isArray(args) ? args : []))) }
    } catch (err) {
      return { ok: false, error: { ...describeError(err), name: err instanceof Error ? err.name : undefined } }
    }
  })

  ipcMain.on('theme:set', (_e, theme: 'system' | 'light' | 'dark') => {
    nativeTheme.themeSource = theme
  })

  // Files handed to the app: on the command line (Windows, Linux, `open -a`), by macOS (double-click, Open With)
  // or by a second launch, which passes its arguments to this instance.
  for (const file of filesFromArgs(process.argv.slice(1))) openFileInApp(file)
  // With its window closed (macOS keeps the app running) a handed file opens a new window, which takes the queued
  // files once its page is ready. Before 'ready' the startup creates the window.
  const windowForFiles = () => {
    if (app.isReady() && (!mainWindow || mainWindow.isDestroyed())) createWindow()
  }
  app.on('open-file', (event, path) => {
    event.preventDefault()
    openFileInApp(path)
    windowForFiles()
  })
  app.on('second-instance', (_event, argv, cwd) => {
    const files = filesFromArgs(argv.slice(1), cwd)
    for (const file of files) openFileInApp(file)
    if (!mainWindow || mainWindow.isDestroyed()) return windowForFiles()
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  })

  app.whenReady().then(async () => {
    // The Store package has its own identity; setting another would split its taskbar icon.
    if (!process.windowsStore) app.setAppUserModelId('dev.dbmastermind.app')
    app.setAboutPanelOptions({ copyright: '© 2026 Václav Mudra · MIT license', website: 'https://dbmastermind.app', credits: 'Václav Mudra · vaclavmudra.com' })
    useKnownHostsFile(dataPath('known-hosts.json'))
    // Settings first: they name the team folder that contributes connections.
    await loadSettings()
    await loadConnections()
    watchTeamFolder()
    void watchProposals()
    // Before the window: its restored plugin tabs ask for their plugins at once.
    await startPlugins({ db, ensureConnected }).catch((err: unknown) => console.error('Plugins could not start:', err))
    buildMenu()
    createWindow()
    void applyMcpHttp()
    const tell = (channel: 'update:available' | 'update:ready', info: unknown) => {
      if (!mainWindow || mainWindow.isDestroyed()) return false
      mainWindow.webContents.send(channel, info)
      return true
    }
    startUpdateChecks(
      (info) => tell('update:available', info),
      (info) => tell('update:ready', info),
    )
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })

  // "Restart now": the same questions; the quit into the update then passes once.
  let cancelInstallPass: (() => void) | undefined
  setBeforeInstall(async () => {
    const ok = await exitGuard.attempt('quit')
    if (ok) cancelInstallPass = exitGuard.passNextQuit()
    return ok
  })
  // The installer threw: no quit is coming, so a quit by the user asks again.
  setInstallFailed(() => cancelInstallPass?.())
  app.on('before-quit', (event) => {
    flushHistory()
    if (quitting) return
    event.preventDefault()
    void exitGuard.attempt('quit').then((ok) => {
      if (!ok || quitting) return
      quitting = true
      shutDown()
    })
  })
  const shutDown = () => {
    // Close database connections cleanly (rolls back open sessions) before exiting.
    void Promise.race([db.disconnectAll(), new Promise((r) => setTimeout(r, 3000))])
      .then(() => flushConnections())
      .finally(() => {
        // A SQLite worker stuck in a runaway query can't be stopped, and exiting would wait for it forever.
        if (sqliteWorkersAlive() > 0) {
          swapMacUpdateBeforeKill()
          process.kill(process.pid, 'SIGKILL')
        }
        app.quit()
      })
  }

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
}

if (isMcpMode) void runMcpMode()
else {
  registerPluginScheme()
  startApp()
}
