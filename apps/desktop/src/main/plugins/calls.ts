import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { open, rm, type FileHandle } from 'node:fs/promises'
import {
  ConnectionLostError,
  isUnreachableError,
  localizedManifest,
  matchWhen,
  PLUGIN_QUERY_LIMITS,
  PluginCallError,
  pluginConnectionInfo,
  pluginResult,
  pluginSchema,
  ReadOnlyViolationError,
  sharedGet,
  sharedKeys,
  sharedRemove,
  sharedSet,
  splitStatements,
  whenFacts,
  type ConnectionConfig,
  type KnowledgeBase,
  type PluginErrorCode,
  type RunScriptOptions,
  type SchemaSnapshot,
  type ServerInfo,
  type StatementOutcome,
} from '@dbmastermind/core'
import { jsonData, readCall, type PluginArgs, type PluginMethod } from './call-table'
import { LocalStore, type LocalScope } from './local-store'
import { ConnectionQueue } from './queue'
import type { LoadedPlugin, PluginRegistry } from './registry'
import { PLUGIN_SCHEME } from './protocol'
import type { PluginCallAnswer, PluginTabOpened, PluginTarget } from '../../shared/api'

/**
 * The open plugin tabs and every call their frames make (docs/specs/plugins.md, "The bridge" and "Rules main
 * enforces"). A call names its tab; the tab's plugin and connection come from this table, registered when the tab
 * opened, never from the call. Must not import 'electron': what it needs of the app comes in as `PluginCallHost`.
 */

export interface PluginCallHost {
  registry: Pick<PluginRegistry, 'runnable' | 'dataFolderOf'>
  appVersion: string
  platform: 'mac' | 'windows' | 'linux'
  language(): string
  connection(id: string): ConnectionConfig
  serverInfo(id: string): ServerInfo | undefined
  isOpen(id: string): boolean
  ensureConnected(id: string): Promise<void>
  runScript(id: string, sql: string, options: RunScriptOptions): Promise<StatementOutcome[]>
  schema(id: string, refresh: boolean): Promise<SchemaSnapshot>
  knowledge(id: string): KnowledgeBase | undefined
  /** May text from a plugin go into the assistant's input for this connection (AI on, and allowed to see data)? */
  assistantAllowed(config: ConnectionConfig): boolean
  /** The app's save dialog; the path never reaches the plugin. */
  saveDialog(suggestedName: string): Promise<string | null>
  copyText(text: string): void
}

export interface OpenPluginTab {
  tabId: string
  /** The window (webContents id) whose page opened it: calls from another window are refused. */
  owner: number
  pluginId: string
  viewId: string
  connectionId: string
  target?: PluginTarget
  payload?: unknown
  state?: unknown
}

interface TabRuntime extends OpenPluginTab {
  closed: AbortController
  queries: Map<string, AbortController>
  files: Map<string, { handle: FileHandle; path: string }>
}

const MAX_OPEN_FILES = 2
const MAX_TARGET = 256 * 1024

export class PluginCalls {
  private tabs = new Map<string, TabRuntime>()
  private queue = new ConnectionQueue(PLUGIN_QUERY_LIMITS.perConnection)
  private stores = new Map<string, LocalStore>()

  constructor(private readonly host: PluginCallHost) {}

  private store(pluginId: string): LocalStore {
    let s = this.stores.get(pluginId)
    if (!s) this.stores.set(pluginId, (s = new LocalStore(this.host.registry.dataFolderOf(pluginId))))
    return s
  }

  /** Why a plugin can't run now, in the words its tab shows. */
  private unavailable(pluginId: string, status: ReturnType<PluginRegistry['status']>): PluginTabOpened & { ok: false } {
    if (status === 'policy') return { ok: false, reason: 'policy', message: 'This plugin is turned off by your organization.' }
    if (status === 'disabled') return { ok: false, reason: 'disabled', message: 'This plugin is disabled.' }
    if (status === 'broken') return { ok: false, reason: 'broken', message: 'This plugin could not be read.' }
    return { ok: false, reason: 'not-installed', message: `This plugin is not installed any more (${pluginId}).` }
  }

  /**
   * Registers a tab (or registers it again after the page reloaded) and gives its frame's URL and context. The
   * target and payload come from the app's page, which is trusted, but are still bounded JSON.
   */
  async openTab(tab: OpenPluginTab, status: (id: string) => ReturnType<PluginRegistry['status']>): Promise<PluginTabOpened> {
    this.closeTab(tab.tabId)
    const plugin = this.host.registry.runnable(tab.pluginId)
    if (!plugin) return this.unavailable(tab.pluginId, status(tab.pluginId))
    const manifest = localizedManifest(plugin.manifest, this.host.language())
    const view = manifest.contributes.views.find((v) => v.id === tab.viewId)
    if (!view) return { ok: false, reason: 'no-view', message: 'This plugin has no such view any more.' }
    let config: ConnectionConfig
    try {
      config = this.host.connection(tab.connectionId)
    } catch {
      return { ok: false, reason: 'no-connection', message: 'The connection of this tab was deleted.' }
    }
    const target = tab.target === undefined ? undefined : (JSON.parse(jsonData(tab.target, 'The target', MAX_TARGET)) as PluginTarget)
    const payload = tab.payload === undefined ? undefined : (JSON.parse(jsonData(tab.payload, 'The payload', MAX_TARGET)) as unknown)
    const state = tab.state === undefined ? undefined : (JSON.parse(jsonData(tab.state, 'The state', MAX_TARGET)) as unknown)
    const info = this.host.isOpen(config.id) ? this.host.serverInfo(config.id) : undefined
    let matches: { schema?: string; name: string }[] = []
    if (info) {
      try {
        const snapshot = await this.host.schema(config.id, false)
        matches = matchWhen(view.when, whenFacts(config.driver, info.product, snapshot)).tables.map((t) => ({ ...(t.schema !== undefined ? { schema: t.schema } : {}), name: t.name }))
      } catch {
        matches = []
      }
    }
    const runtime: TabRuntime = { ...tab, target, payload, state, closed: new AbortController(), queries: new Map(), files: new Map() }
    this.tabs.set(tab.tabId, runtime)
    return {
      ok: true,
      url: `${PLUGIN_SCHEME}://${plugin.manifest.id}/${view.entry.split('/').map(encodeURIComponent).join('/')}`,
      title: view.title,
      sharedStorage: !!this.host.knowledge(config.id),
      context: {
        apiVersion: 0,
        appVersion: this.host.appVersion,
        plugin: { id: plugin.manifest.id, version: plugin.manifest.version },
        view: { id: view.id },
        connection: pluginConnectionInfo(config, info),
        ...(target ? { target } : {}),
        matches,
        ...(payload !== undefined ? { payload } : {}),
        ...(state !== undefined ? { state } : {}),
        language: this.host.language(),
        platform: this.host.platform,
      },
    }
  }

  /** Stops the tab's statements and closes its files (what was written stays). */
  closeTab(tabId: string): void {
    const tab = this.tabs.get(tabId)
    if (!tab) return
    this.tabs.delete(tabId)
    tab.closed.abort(new PluginCallError('CANCELLED', 'The tab was closed.'))
    for (const f of tab.files.values()) void f.handle.close().catch(() => undefined)
    tab.files.clear()
  }

  /** A tab closed by its page (only the window that opened it can). */
  closeTabOf(owner: number, tabId: string): void {
    if (this.tabs.get(tabId)?.owner === owner) this.closeTab(tabId)
  }

  /** The window's page reloaded or closed: its tabs are gone. */
  closeTabsOf(owner: number): void {
    for (const tab of [...this.tabs.values()]) if (tab.owner === owner) this.closeTab(tab.tabId)
  }

  openTabs(): OpenPluginTab[] {
    return [...this.tabs.values()].map(({ tabId, owner, pluginId, viewId, connectionId }) => ({ tabId, owner, pluginId, viewId, connectionId }))
  }

  /** One call of a frame, relayed by the page. Never throws: a refusal is an answer. */
  async call(owner: number, tabId: unknown, method: unknown, args: unknown): Promise<PluginCallAnswer> {
    try {
      const tab = typeof tabId === 'string' ? this.tabs.get(tabId) : undefined
      if (!tab || tab.owner !== owner) throw new PluginCallError('INVALID', 'This tab is not open.')
      const plugin = this.host.registry.runnable(tab.pluginId)
      if (!plugin) throw new PluginCallError('PERMISSION', 'This plugin may not run now (removed, disabled or turned off).')
      const call = readCall(method, args, plugin.manifest.permissions)
      return await this.run(tab, plugin, call.method, call.args as never)
    } catch (err) {
      return { ok: false, error: toPluginError(err) }
    }
  }

  private async run<M extends PluginMethod>(tab: TabRuntime, plugin: LoadedPlugin & { manifest: NonNullable<LoadedPlugin['manifest']> }, method: M, args: PluginArgs<M>): Promise<PluginCallAnswer> {
    const a: unknown = args
    switch (method) {
      case 'db.query':
        return { ok: true, value: await this.query(tab, a as PluginArgs<'db.query'>) }
      case 'db.cancel': {
        tab.queries.get((a as PluginArgs<'db.cancel'>).queryId)?.abort(new PluginCallError('CANCELLED', 'Cancelled.'))
        return { ok: true }
      }
      case 'db.schema': {
        await this.connected(tab)
        return { ok: true, value: pluginSchema(await this.host.schema(tab.connectionId, (a as PluginArgs<'db.schema'>).refresh)) }
      }
      case 'ui.setTitle':
        return { ok: true, instruction: { kind: 'title', title: (a as PluginArgs<'ui.setTitle'>).title } }
      case 'ui.toast': {
        const t = a as PluginArgs<'ui.toast'>
        return { ok: true, instruction: { kind: 'toast', message: t.message, toastKind: t.kind } }
      }
      case 'ui.openQuery': {
        const q = a as PluginArgs<'ui.openQuery'>
        return { ok: true, instruction: { kind: 'openQuery', sql: q.sql, ...(q.title ? { title: q.title } : {}) } }
      }
      case 'ui.openTable': {
        const t = a as PluginArgs<'ui.openTable'>
        return { ok: true, instruction: { kind: 'openTable', name: t.name, ...(t.schema !== undefined ? { schema: t.schema } : {}) } }
      }
      case 'ui.openView': {
        const v = a as PluginArgs<'ui.openView'>
        const manifest = localizedManifest(plugin.manifest, this.host.language())
        const view = manifest.contributes.views.find((x) => x.id === v.viewId)
        if (!view) throw new PluginCallError('INVALID', `This plugin has no view "${v.viewId.slice(0, 64)}".`)
        return { ok: true, instruction: { kind: 'openView', viewId: view.id, title: v.title ?? view.title, beside: v.beside, ...(v.payload !== undefined ? { payload: v.payload } : {}) } }
      }
      case 'ui.copyText':
        this.host.copyText((a as PluginArgs<'ui.copyText'>).text)
        return { ok: true }
      case 'ui.createFile':
        return { ok: true, value: await this.createFile(tab, (a as PluginArgs<'ui.createFile'>).suggestedName) }
      case 'file.write': {
        const w = a as PluginArgs<'file.write'>
        const f = this.file(tab, w.handle)
        await f.handle.appendFile(w.text, 'utf8')
        return { ok: true }
      }
      case 'file.close': {
        const h = (a as PluginArgs<'file.close'>).handle
        const f = this.file(tab, h)
        tab.files.delete(h)
        await f.handle.close()
        return { ok: true }
      }
      case 'file.abort': {
        const h = (a as PluginArgs<'file.abort'>).handle
        const f = this.file(tab, h)
        tab.files.delete(h)
        await f.handle.close().catch(() => undefined)
        await rm(f.path, { force: true })
        return { ok: true }
      }
      case 'ui.askAssistant': {
        let config: ConnectionConfig
        try {
          config = this.host.connection(tab.connectionId)
        } catch {
          throw new PluginCallError('DISCONNECTED', 'The connection of this tab was deleted.')
        }
        if (!this.host.assistantAllowed(config)) throw new PluginCallError('PERMISSION', 'AI may not see data of this connection, so a plugin cannot hand text to the assistant.')
        return { ok: true, instruction: { kind: 'askAssistant', text: (a as PluginArgs<'ui.askAssistant'>).text } }
      }
      case 'state.set':
        tab.state = (a as PluginArgs<'state.set'>).value
        return { ok: true, instruction: { kind: 'state', value: tab.state } }
    }
    const [, scope, op] = method.split('.') as [string, 'local' | 'plugin' | 'shared', 'get' | 'set' | 'remove' | 'keys']
    if (scope === 'shared') return { ok: true, value: await this.shared(tab, op, a as never) }
    const where: LocalScope = scope === 'plugin' ? { plugin: true } : { connectionId: tab.connectionId }
    const store = this.store(tab.pluginId)
    const k = a as { key: string; json: string }
    if (op === 'get') return { ok: true, value: await store.get(where, k.key) }
    if (op === 'keys') return { ok: true, value: await store.keys(where) }
    if (op === 'set') await store.set(where, k.key, k.json)
    else await store.remove(where, k.key)
    return { ok: true }
  }

  private async connected(tab: TabRuntime) {
    try {
      await this.host.ensureConnected(tab.connectionId)
    } catch (err) {
      throw new PluginCallError('DISCONNECTED', `Not connected: ${(err as Error).message}`)
    }
  }

  private async query(tab: TabRuntime, q: PluginArgs<'db.query'>) {
    let driver: ConnectionConfig['driver']
    try {
      driver = this.host.connection(tab.connectionId).driver
    } catch {
      throw new PluginCallError('DISCONNECTED', 'The connection of this tab was deleted.')
    }
    if (splitStatements(q.sql, driver).filter((s) => s.text.trim()).length !== 1) throw new PluginCallError('REFUSED', 'One statement per query.')
    if (q.queryId && tab.queries.has(q.queryId)) throw new PluginCallError('INVALID', 'A query with this queryId is still running.')
    const own = new AbortController()
    const deadline = AbortSignal.timeout(q.timeoutMs)
    const signal = AbortSignal.any([tab.closed.signal, own.signal, deadline])
    if (q.queryId) tab.queries.set(q.queryId, own)
    try {
      const outcomes = await this.queue.run(tab.connectionId, signal, async () => {
        await this.connected(tab)
        if (signal.aborted) throw signal.reason
        return this.host.runScript(tab.connectionId, q.sql, { readOnly: true, maxRows: q.maxRows, parameterValues: q.params, signal, timeoutMs: q.timeoutMs })
      })
      const failed = outcomes.find((o) => o.error)
      if (failed?.error) {
        if (deadline.aborted) throw new PluginCallError('TIMEOUT', `Stopped after ${Math.round(q.timeoutMs / 1000)} s.`)
        if (signal.aborted || failed.error.code === 'CANCELLED') throw new PluginCallError('CANCELLED', 'Cancelled.')
        if (/^Stopped after \d+ s/.test(failed.error.message)) throw new PluginCallError('TIMEOUT', failed.error.message)
        if (isUnreachableError(failed.error)) throw new PluginCallError('DISCONNECTED', failed.error.message)
        throw new PluginCallError('SQL', failed.error.message, failed.error.position)
      }
      const result = outcomes[0]?.results?.find((r) => r.fields.length) ?? outcomes[0]?.results?.[0]
      if (!result) return { columns: [], rows: [], truncated: false, durationMs: outcomes[0]?.durationMs ?? 0 }
      return pluginResult(result, q.maxRows)
    } catch (err) {
      if (err instanceof PluginCallError) throw err
      if (deadline.aborted) throw new PluginCallError('TIMEOUT', `Stopped after ${Math.round(q.timeoutMs / 1000)} s.`)
      if (signal.aborted) throw new PluginCallError('CANCELLED', 'Cancelled.')
      throw err
    } finally {
      if (q.queryId && tab.queries.get(q.queryId) === own) tab.queries.delete(q.queryId)
    }
  }

  private file(tab: TabRuntime, handle: string) {
    const f = tab.files.get(handle)
    if (!f) throw new PluginCallError('INVALID', 'This file is not open.')
    return f
  }

  private async createFile(tab: TabRuntime, suggestedName: string): Promise<string | null> {
    if (tab.files.size >= MAX_OPEN_FILES) throw new PluginCallError('LIMIT', `At most ${MAX_OPEN_FILES} files may be open at a time: close one first.`)
    const path = await this.host.saveDialog(suggestedName)
    if (!path) return null
    if (!this.tabs.has(tab.tabId)) return null
    const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0), 0o644)
    const id = randomBytes(12).toString('base64url')
    tab.files.set(id, { handle, path })
    return id
  }

  private async shared(tab: TabRuntime, op: 'get' | 'set' | 'remove' | 'keys', a: { key: string; json: string }): Promise<unknown> {
    const kb = this.host.knowledge(tab.connectionId)
    if (!kb) throw new PluginCallError('LIMIT', 'This connection has no knowledge base folder, so there is no shared storage (storage.shared.available is false).')
    if (op === 'get') return sharedGet(kb, tab.pluginId, a.key)
    if (op === 'keys') return sharedKeys(kb, tab.pluginId)
    if (op === 'set') return sharedSet(kb, tab.pluginId, a.key, JSON.parse(a.json) as unknown)
    return sharedRemove(kb, tab.pluginId, a.key)
  }
}

/** Every failure as `{ code, message }`; the message of something unexpected is kept short. */
export function toPluginError(err: unknown): { code: PluginErrorCode; message: string; position?: number } {
  if (err instanceof PluginCallError) return { code: err.code, message: err.message, ...(err.position !== undefined ? { position: err.position } : {}) }
  if (err instanceof ReadOnlyViolationError) return { code: 'REFUSED', message: err.message }
  if (err instanceof ConnectionLostError || isUnreachableError(err)) return { code: 'DISCONNECTED', message: (err as Error).message }
  if ((err as { code?: string })?.code === 'PERMISSION') return { code: 'PERMISSION', message: (err as Error).message }
  const message = err instanceof Error ? err.message : String(err)
  return { code: 'UNKNOWN', message: message.slice(0, 2000) }
}
