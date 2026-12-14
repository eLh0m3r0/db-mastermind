import { create } from 'zustand'
import { matchWhen, tableMatchesWhen, whenFacts, type CellValue, type SchemaSnapshot, type TableInfo } from '@dbmastermind/core/browser'
import type { PluginInfo, PluginListing, PluginPackageInfo, PluginTarget, PluginTeamOffer } from '@shared/api'
import { api, bridge } from '@/lib/api'
import { t } from '@/lib/i18n'
import { errorMessage } from '@/lib/utils'
import { confirmAction, askChoice } from '@/components/ui/ConfirmDialog'
import { toast, useUi } from '@/store/ui'
import { useConnections } from '@/store/connections'
import { useWorkspace } from '@/store/workspace'

/**
 * Plugins as the window knows them (docs/specs/plugins.md): the installed list, where their views and actions are
 * offered (only where their `when` holds), opening their tabs, and installing and removing them.
 */

interface PluginsState {
  listing?: PluginListing
  /** Bumped on every change main reports, so open tabs register again. */
  version: number
  load(): Promise<void>
}

export const usePlugins = create<PluginsState>((set) => ({
  version: 0,
  async load() {
    try {
      const listing = await api.listPlugins()
      set((s) => ({ listing, version: s.version + 1 }))
      announceTeamOffers(listing.team?.offers ?? [])
    } catch {
      set({ listing: { plugins: [], turnedOff: false, managedProblems: [] } })
    }
  },
}))

let listening = false

/** Loads the list once and keeps it current (installs, removals, a development folder that changed). */
export function watchPlugins(): () => void {
  void usePlugins.getState().load()
  if (listening) return () => {}
  listening = true
  const off = bridge.on('plugins:changed', () => void usePlugins.getState().load())
  const offTeam = bridge.on('team:changed', () => void usePlugins.getState().load())
  return () => {
    listening = false
    off()
    offTeam()
  }
}

const runnable = () => (usePlugins.getState().listing?.plugins ?? []).filter((p) => p.status === 'ok')

function factsOf(connectionId: string, snapshot?: SchemaSnapshot) {
  const c = useConnections.getState().list.find((x) => x.id === connectionId)
  const rt = useConnections.getState().runtime[connectionId]
  if (!c || !snapshot) return undefined
  return whenFacts(c.driver, rt?.serverInfo?.product, snapshot)
}

export interface PluginEntry {
  plugin: PluginInfo
  viewId: string
  title: string
  icon?: string
  target?: PluginTarget
}

/** Views (scope connection) and actions (on connection) for a connection whose schema is known and matches. */
export function connectionEntries(connectionId: string): PluginEntry[] {
  const facts = factsOf(connectionId, useConnections.getState().runtime[connectionId]?.schema)
  if (!facts) return []
  const out: PluginEntry[] = []
  for (const p of runnable()) {
    for (const v of p.views) if (v.scope === 'connection' && matchWhen(v.when, facts).holds) out.push({ plugin: p, viewId: v.id, title: v.title, icon: v.icon })
    for (const a of p.actions) if (a.on === 'connection' && matchWhen(a.when, facts).holds) out.push({ plugin: p, viewId: a.view, title: a.title })
  }
  return out
}

/** Views (scope table) and actions (on table) for one table; with `row`, the row actions. */
export function tableEntries(connectionId: string, table: TableInfo | undefined, row?: Record<string, CellValue>): PluginEntry[] {
  const facts = factsOf(connectionId, useConnections.getState().runtime[connectionId]?.schema)
  if (!facts || !table) return []
  const ref = { ...(table.schema !== undefined ? { schema: table.schema } : {}), name: table.name }
  const holds = (when: Parameters<typeof tableMatchesWhen>[0]) => tableMatchesWhen(when, facts, table)
  const out: PluginEntry[] = []
  for (const p of runnable()) {
    if (row) {
      for (const a of p.actions) if (a.on === 'row' && holds(a.when)) out.push({ plugin: p, viewId: a.view, title: a.title, target: { table: ref, row } })
      continue
    }
    for (const v of p.views) if (v.scope === 'table' && holds(v.when)) out.push({ plugin: p, viewId: v.id, title: v.title, icon: v.icon, target: { table: ref } })
    for (const a of p.actions) if (a.on === 'table' && holds(a.when)) out.push({ plugin: p, viewId: a.view, title: a.title, target: { table: ref } })
  }
  return out
}

/**
 * Opens (or, from a menu, shows again) a plugin's view on a connection. `from`: the plugin tab that asked
 * (`dbm.ui.openView`), which always gets a new tab with the title it gave, beside itself when it asked so.
 */
export function openPluginView(connectionId: string, entry: { pluginId: string; viewId: string; title: string; target?: PluginTarget; payload?: unknown }, options: { beside?: boolean; from?: string } = {}): string {
  const ws = useWorkspace.getState()
  const id = ws.open(
    { kind: 'plugin', connectionId, title: entry.title, pluginId: entry.pluginId, viewId: entry.viewId, ...(entry.target ? { target: entry.target } : {}), ...(entry.payload !== undefined ? { payload: entry.payload } : {}) },
    { reuse: !options.from && entry.payload === undefined && !entry.target?.row },
  )
  if (options.beside) ws.splitRight(id, options.from)
  return id
}

export const openEntry = (connectionId: string, e: PluginEntry) => openPluginView(connectionId, { pluginId: e.plugin.id, viewId: e.viewId, title: e.title, target: e.target })

/** What a permission lets a plugin do, as the install dialog and the list say it. */
export function permissionText(permission: string): string {
  if (permission === 'read') return t('Read data of the connection it is opened on (reads only; it can’t change anything)')
  if (permission === 'ai-tools') return t('Give the AI assistant and agents tools that read the connection')
  return permission
}

const announced = new Set<string>()

/** Once per package hash (kept in main), a plugin the team folder offers that is new or newer here is announced. */
function announceTeamOffers(offers: PluginTeamOffer[]) {
  const fresh = offers.filter((o) => o.newHash && o.sha256 && !announced.has(o.sha256) && !o.refusal && (o.change === 'new' || o.change === 'update'))
  if (!fresh.length) return
  for (const o of fresh) announced.add(o.sha256!)
  const names = fresh.map((o) => `${o.manifest.name} ${o.manifest.version}`).join(', ')
  toast({
    kind: 'info',
    message: t('Your team offers plugins: {names}', { names }),
    detail: t('Nothing is installed until you choose to: Settings → Plugins, From your team.'),
    action: { label: t('Show'), run: () => useUi.getState().set({ modal: { kind: 'settings', section: 'plugins' } }) },
  })
  void api.markTeamPluginsSeen(fresh.map((o) => o.sha256!)).catch(() => {})
}

/** A plugin the team folder offers: the same dialog as a file, then installed by its name there. */
export async function installTeamOffer(offer: PluginTeamOffer): Promise<boolean> {
  return confirmAndInstall(offer, () => api.installTeamPlugin(offer.file, offer.sha256!))
}

/** Install plugin… / Load from folder… / a dropped or opened .dbmplugin: checked, shown, then installed. */
export async function installPlugin(path: string): Promise<boolean> {
  try {
    const info = await api.inspectPlugin(path)
    return await confirmAndInstall(info, () => api.installPlugin(path, info.sha256))
  } catch (err) {
    toast({ kind: 'error', message: t('The plugin could not be installed'), detail: errorMessage(err) })
    return false
  }
}

async function confirmAndInstall(info: PluginPackageInfo, install: () => Promise<unknown>): Promise<boolean> {
  try {
    if (info.refusal) {
      toast({ kind: 'error', message: t('This plugin can’t be installed'), detail: t(info.refusal) })
      return false
    }
    const m = info.manifest
    const version = info.installed ? `${info.installed.version} → ${m.version}` : m.version
    const title =
      info.change === 'update'
        ? t('Update {name} to {version}?', { name: m.name, version: m.version })
        : info.change === 'downgrade'
          ? t('Go back to the older version {version} of {name}?', { name: m.name, version: m.version })
          : info.change === 'same'
            ? t('Install {name} {version} again?', { name: m.name, version: m.version })
            : t('Install {name}?', { name: m.name })
    const ok = await confirmAction({
      title,
      message: [m.description, `${m.author ? `${m.author} · ` : ''}${t('version {version}', { version })}${info.kind === 'folder' ? ` · ${t('used from its folder (development)')}` : ''}`].filter(Boolean).join('\n'),
      list: m.permissions.length ? m.permissions.map(permissionText) : [t('Nothing but showing its own screens')],
      warning: t('A plugin is code from its author. Install only plugins you trust.'),
      confirmLabel: info.change === 'update' ? t('Update') : info.change === 'downgrade' ? t('Install the older version') : t('Install'),
    })
    if (!ok) return false
    await install()
    await usePlugins.getState().load()
    toast({ kind: 'success', message: t('{name} is installed', { name: m.name }) })
    return true
  } catch (err) {
    toast({ kind: 'error', message: t('The plugin could not be installed'), detail: errorMessage(err) })
    return false
  }
}

export async function chooseAndInstall(kind: 'file' | 'folder'): Promise<void> {
  const path = await api.choosePluginSource(kind)
  if (path) await installPlugin(path)
}

export async function removePlugin(p: PluginInfo): Promise<void> {
  const choice = await askChoice({
    title: t('Remove {name}?', { name: p.name }),
    message: t('What it saved on this computer can stay for a later install, or go with it.'),
    confirmLabel: t('Remove'),
    secondaryLabel: t('Remove with its data'),
    danger: true,
  })
  if (!choice) return
  try {
    await api.removePlugin(p.id, choice === 'secondary')
    await usePlugins.getState().load()
  } catch (err) {
    toast({ kind: 'error', message: t('The plugin could not be removed'), detail: errorMessage(err) })
  }
}
