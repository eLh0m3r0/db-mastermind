import { AsyncLocalStorage } from 'node:async_hooks'
import { app, BrowserWindow, clipboard, dialog, protocol, session, webContents, type WebContents, type WebFrameMain } from 'electron'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { KnowledgeBase, localizedManifest, packPluginFolder } from '@dbmastermind/core'
import { pluginFrameName, type PluginInfo, type PluginListing, type PluginPackageInfo } from '../../shared/api'
import sdkJs from '../../../../../packages/plugin-sdk/sdk.js?raw'
import themeCss from '../../../../../packages/plugin-sdk/theme.css?raw'
import dbmTypes from '../../../../../packages/plugin-sdk/dbm.d.ts?raw'
import { PluginCalls, type OpenPluginTab } from './calls'
import { PLUGIN_SCHEME, pluginResponse, type SdkFiles } from './protocol'
import { PluginRegistry, PluginRefusedError, type LoadedPlugin, type PluginPolicy } from './registry'
import { frameNavigationAllowed, requestAllowed, type FrameLike } from './requests'
import { managedConfig } from '../managed'
import { getConnection } from '../connections'
import { getSettings } from '../settings'
import { aiAccess } from '../ai-access'
import { checkChosenPath, rememberChosenPath } from '../chosen-paths'
import { dataPath } from '../storage'
import { teamDir } from '../team'
import { isUserDisconnected } from '../user-disconnected'
import { SeenTeamPlugins, teamPluginOffers, teamPluginPath } from './team-offers'

/** A test run's window never takes the focus (DBM_E2E_BACKGROUND, development builds only): it counts as focused. */
const e2eBackground = !app.isPackaged && !!process.env.DBM_E2E_BACKGROUND

/**
 * Plugins in the app (docs/specs/plugins.md): the registry, the `dbm-plugin:` scheme, the walls around plugin frames
 * and the calls their tabs make. What decides lives in the electron-free modules beside this one.
 */

const SDK: SdkFiles = { 'sdk.js': sdkJs, 'theme.css': themeCss, 'dbm.d.ts': dbmTypes }

/** Must run before the app is ready (Electron's rule for privileged schemes). */
export function registerPluginScheme(): void {
  protocol.registerSchemesAsPrivileged([{ scheme: PLUGIN_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }])
}

/** The organization's policy, read at every use (never kept). */
export function pluginPolicy(): PluginPolicy {
  const p = managedConfig()?.policies
  return { allowPlugins: p?.allowPlugins !== false, ...(Array.isArray(p?.allowedPlugins) ? { allowedPlugins: p.allowedPlugins.filter((x): x is string => typeof x === 'string') } : {}) }
}

let registry: PluginRegistry | undefined
let managedProblems: string[] = []

const seenTeamPlugins = () => new SeenTeamPlugins(dataPath('plugin-team-seen.json'))

export function pluginRegistry(): PluginRegistry {
  registry ??= new PluginRegistry({ dataDir: dataPath(), appVersion: app.getVersion(), policy: pluginPolicy, watchFolders: !process.argv.includes('--mcp') })
  return registry
}

/** The window whose IPC call is being answered (set by the dispatcher in index.ts). */
export const ipcSender = new AsyncLocalStorage<number>()

function sender(): number {
  const id = ipcSender.getStore()
  if (id === undefined) throw new Error('Not called from a window')
  return id
}

function knowledgeOf(connectionId: string): KnowledgeBase | undefined {
  try {
    const path = getConnection(connectionId).knowledgeBasePath
    return path ? new KnowledgeBase(path) : undefined
  } catch {
    return undefined
  }
}

let calls: PluginCalls | undefined

function pluginCalls(deps: { db: import('@dbmastermind/core').DatabaseService; ensureConnected: (id: string) => Promise<void> }): PluginCalls {
  calls ??= new PluginCalls({
    registry: pluginRegistry(),
    appVersion: app.getVersion(),
    platform: process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'windows' : 'linux',
    language: () => getSettings().language ?? 'en',
    connection: (id) => getConnection(id),
    serverInfo: (id) => deps.db.serverInfo(id),
    isOpen: (id) => deps.db.isOpen(id),
    userDisconnected: isUserDisconnected,
    ensureConnected: deps.ensureConnected,
    // (A test run's window never takes the focus: development builds only.)
    windowFocused: (owner) => {
      const contents = webContents.fromId(owner)
      return !!contents && (BrowserWindow.fromWebContents(contents)?.isFocused() === true || e2eBackground)
    },
    runScript: (id, sql, options) => deps.db.runScript(id, sql, options),
    schema: (id, refresh) => deps.db.schema(id, refresh),
    knowledge: knowledgeOf,
    assistantAllowed: (config) => {
      const access = aiAccess(config).access
      return access === 'read' || access === 'write'
    },
    async saveDialog(suggestedName) {
      const window = BrowserWindow.getFocusedWindow()
      const options = { title: suggestedName, defaultPath: suggestedName }
      const r = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options)
      return r.canceled || !r.filePath ? null : r.filePath
    },
    copyText: (text) => clipboard.writeText(text),
  })
  return calls
}

let started = false

/** After 'ready': loads the registry, installs the organization's plugins, serves the scheme and walls the frames. */
export async function startPlugins(deps: { db: import('@dbmastermind/core').DatabaseService; ensureConnected: (id: string) => Promise<void> }): Promise<void> {
  if (started) return
  started = true
  const reg = pluginRegistry()
  await reg.load()
  const managed = managedConfig()?.plugins
  if (Array.isArray(managed) && pluginPolicy().allowPlugins) managedProblems = await reg.syncManaged(managed)
  pluginCalls(deps)
  protocol.handle(PLUGIN_SCHEME, (request) => pluginResponse(reg, SDK, request.url, request.method))
  reg.onChange((id) => {
    for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send('plugins:changed', id)
  })

  const devServer = !app.isPackaged && process.env.ELECTRON_RENDERER_URL ? new URL(process.env.ELECTRON_RENDERER_URL).origin : undefined
  await closeTheNetwork(devServer)
  const appWindows = new Set<number>()
  const debug = !!process.env.DBM_DEBUG
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    const log = (allowed: boolean) =>
      debug && !/^(file|devtools|chrome-extension):/.test(details.url) && console.log(`[dbm] request ${JSON.stringify({ allowed, url: details.url.slice(0, 200), resourceType: details.resourceType, webContentsId: details.webContentsId ?? null, frame: details.frame?.url ?? null, referrer: details.referrer })}`)
    // Other web contents (DevTools) are not the app's windows. A request with no web contents at all is held to the rule
    // for a frame Electron doesn't know (only the app's own schemes): the main process never uses this session for
    // the network (Node's fetch; the updater has a session of its own), so such a request can only be a page's.
    if (details.webContentsId !== undefined && !appWindows.has(details.webContentsId)) {
      log(true)
      return callback({})
    }
    const ok = requestAllowed({ url: details.url, resourceType: details.resourceType, frame: details.webContentsId !== undefined && details.frame ? frameLike(details.frame) : null }, devServer)
    log(ok)
    callback(ok ? {} : { cancel: true })
  })
  app.on('web-contents-created', (_e, contents) => watchContents(contents, appWindows))
  for (const w of BrowserWindow.getAllWindows()) watchContents(w.webContents, appWindows)
}

/**
 * The third wall (after the frames' CSP and the request wall): the windows' pages never need the network (the app's
 * page is file:// and dbm-plugin:, the updater has a session of its own, the main process uses Node's own fetch), so
 * the default session's proxy is a local sink that drops every connection, loopback included. WebRTC is the reason:
 * neither CSP nor webRequest sees it, and a TURN server over TCP can carry data in its user name; with
 * `disable_non_proxied_udp` (set on every window) WebRTC sends nothing over UDP and its TCP goes to the proxy.
 */
async function closeTheNetwork(devServer: string | undefined): Promise<void> {
  const sink = createServer((socket) => socket.destroy())
  sink.on('error', () => undefined)
  await new Promise<void>((resolve) => sink.listen(0, '127.0.0.1', resolve))
  sink.unref()
  const port = (sink.address() as { port: number }).port
  // (Development: the renderer comes from the dev server, which stays reachable.)
  const bypass = ['<-loopback>', ...(devServer ? [new URL(devServer).host] : [])].join(';')
  await session.defaultSession.setProxy({ mode: 'fixed_servers', proxyRules: `http://127.0.0.1:${port}`, proxyBypassRules: bypass })
}

function frameLike(frame: WebFrameMain): FrameLike {
  return { url: frame.url, parent: frame.parent ? frameLike(frame.parent) : null }
}

function watchContents(contents: WebContents, appWindows: Set<number>) {
  if (contents.getType() !== 'window' || appWindows.has(contents.id)) return
  const id = contents.id
  appWindows.add(id)
  contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
  contents.on('will-frame-navigate', (event) => {
    if (event.isMainFrame || !event.frame) return
    if (!frameNavigationAllowed(frameLike(event.frame), event.url)) event.preventDefault()
  })
  // The page reloaded or went away: its plugin tabs (and their statements and files) with it.
  contents.on('did-start-navigation', (event) => {
    if (event.isMainFrame && !event.isSameDocument) calls?.closeTabsOf(id)
  })
  contents.once('destroyed', () => {
    calls?.closeTabsOf(id)
    appWindows.delete(id)
  })
}

function info(p: LoadedPlugin): PluginInfo {
  const reg = pluginRegistry()
  const m = p.manifest ? localizedManifest(p.manifest, getSettings().language ?? 'en') : undefined
  return {
    id: p.record.id,
    name: m?.name ?? p.record.id,
    version: m?.version ?? '',
    ...(m?.author ? { author: m.author } : {}),
    ...(m?.description ? { description: m.description } : {}),
    ...(m?.homepage ? { homepage: m.homepage } : {}),
    permissions: m?.permissions ?? [],
    source: p.record.source,
    ...(p.record.folder ? { folder: p.record.folder } : {}),
    status: reg.status(p.record.id) ?? 'broken',
    ...(p.problem ? { problem: p.problem } : {}),
    views: (m?.contributes.views ?? []).map((v) => ({ id: v.id, title: v.title, ...(v.icon ? { icon: v.icon } : {}), scope: v.scope, ...(v.when ? { when: v.when } : {}) })),
    actions: (m?.contributes.actions ?? []).map((a) => ({ id: a.id, title: a.title, on: a.on, view: a.view, ...(a.when ? { when: a.when } : {}) })),
    ...(m?.contributes.tools ? { tools: { prefix: m.contributes.tools.prefix } } : {}),
  }
}

export const pluginApi = {
  async listPlugins(): Promise<PluginListing> {
    const turnedOff = !pluginPolicy().allowPlugins
    const dir = teamDir()
    const team = dir && !turnedOff ? await teamPluginOffers(dir, pluginRegistry(), seenTeamPlugins().read()) : undefined
    const language = getSettings().language ?? 'en'
    return {
      plugins: pluginRegistry().list().map(info),
      turnedOff,
      managedProblems,
      ...(team ? { team: { problems: team.problems, offers: team.offers.map((o) => ({ ...o, manifest: localizedManifest(o.manifest, language) })) } } : {}),
    }
  },
  async installTeamPlugin(file: string, sha256: string): Promise<PluginInfo> {
    const dir = teamDir()
    if (!dir) throw new PluginRefusedError('There is no team folder.')
    if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) throw new PluginRefusedError('Check the plugin again before installing it.')
    return info(await pluginRegistry().installFile(await teamPluginPath(dir, String(file)), sha256))
  },
  async markTeamPluginsSeen(hashes: string[]): Promise<void> {
    seenTeamPlugins().add(hashes)
  },
  async choosePluginSource(kind: 'file' | 'folder'): Promise<string | null> {
    const window = BrowserWindow.getFocusedWindow()
    const options: Electron.OpenDialogOptions =
      kind === 'folder'
        ? { title: 'Load plugin from folder', properties: ['openDirectory'] }
        : { title: 'Install plugin', properties: ['openFile'], filters: [{ name: 'DB Mastermind plugin', extensions: ['dbmplugin'] }] }
    const r = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
    const path = r.canceled ? undefined : r.filePaths[0]
    if (!path) return null
    rememberChosenPath(path)
    return path
  },
  async inspectPlugin(path: string): Promise<PluginPackageInfo> {
    const summary = await pluginRegistry().inspect(checkChosenPath(path))
    const reg = pluginRegistry()
    const refusal = reg.policyRefusal(summary.manifest.id) ?? (summary.installed?.source === 'managed' ? 'This plugin is installed by your organization.' : undefined)
    return { ...summary, manifest: localizedManifest(summary.manifest, getSettings().language ?? 'en'), ...(refusal ? { refusal } : {}) }
  },
  async installPlugin(path: string, sha256?: string): Promise<PluginInfo> {
    const chosen = checkChosenPath(path)
    const reg = pluginRegistry()
    const { lstat } = await import('node:fs/promises')
    const loaded = (await lstat(chosen)).isDirectory() ? await reg.installFolder(chosen) : await reg.installFile(chosen, sha256)
    return info(loaded)
  },
  async removePlugin(id: string, withData: boolean): Promise<void> {
    await pluginRegistry().remove(String(id), !!withData)
  },
  async setPluginEnabled(id: string, enabled: boolean): Promise<void> {
    pluginRegistry().setEnabled(String(id), !!enabled)
  },
  /** A development folder as a .dbmplugin, where the user saves it (the same packing as `dbm plugin pack`). */
  async packPlugin(id: string): Promise<{ path: string; sha256: string } | null> {
    const loaded = pluginRegistry().get(String(id))
    if (!loaded || loaded.record.source !== 'folder' || !loaded.record.folder) throw new PluginRefusedError('Only a plugin loaded from a folder can be packed.')
    const { bytes, manifest, sha256 } = await packPluginFolder(loaded.record.folder)
    const window = BrowserWindow.getFocusedWindow()
    const options = { title: 'Pack plugin', defaultPath: `${manifest.id}-${manifest.version}.dbmplugin`, filters: [{ name: 'DB Mastermind plugin', extensions: ['dbmplugin'] }] }
    const r = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options)
    if (r.canceled || !r.filePath) return null
    await writeFile(r.filePath, bytes)
    return { path: r.filePath, sha256 }
  },
  async reloadPlugin(id: string): Promise<void> {
    const loaded = await pluginRegistry().reload(String(id))
    if (!loaded) throw new PluginRefusedError('This plugin is not installed.')
  },
  async pluginOpenTab(tab: Omit<OpenPluginTab, 'owner'>) {
    if (!calls) throw new Error('Plugins are not ready yet')
    const reg = pluginRegistry()
    return calls.openTab({ ...tab, owner: sender() }, (id) => reg.status(id))
  },
  async pluginCall(tabId: string, method: string, args: unknown) {
    if (!calls) return { ok: false as const, error: { code: 'UNKNOWN' as const, message: 'Plugins are not ready yet.' } }
    return calls.call(sender(), tabId, method, args)
  },
  async pluginTabVisible(tabId: string, visible: boolean): Promise<void> {
    if (typeof tabId === 'string') calls?.setVisible(sender(), tabId, visible === true)
  },
  /**
   * A plugin tab's frame that never answered the handshake: still on its plugin's own page (it never loaded the SDK)
   * or not (it tried to leave and the walls stopped it). Found by the frame's name, which the page gives it.
   */
  async pluginFrameOnOwnPage(tabId: string): Promise<boolean> {
    const owner = sender()
    const tab = calls?.openTabs().find((t) => t.tabId === tabId && t.owner === owner)
    if (!tab) return false
    const prefix = `${PLUGIN_SCHEME}://${tab.pluginId}/`
    const frames = webContents.fromId(owner)?.mainFrame.framesInSubtree ?? []
    return frames.some((f) => f.name === pluginFrameName(tab.tabId) && f.url.startsWith(prefix))
  },
  async pluginCloseTab(tabId: string): Promise<void> {
    calls?.closeTabOf(sender(), String(tabId))
  },
}
