import { create } from 'zustand'
import type { DesignTable, DriverId, FilterNode, SortSpec, TableRef, DezignScripting, DezignSqlObject, DezignUserProperty, DezignLabel } from '@dbmastermind/core/browser'
import type { DiagramNote, ModelDiagram, DiagramBox, DiagramDisplay, PluginTarget, SqlFileFormat } from '@shared/api'
import { api } from '@/lib/api'
import { debounce, uid } from '@/lib/utils'
import { t, tp } from '@/lib/i18n'
import { askChoice } from '@/components/ui/ConfirmDialog'
import { refreshTransaction, settleTransactions, useTransactions } from './transactions'
import { persistedTabs } from './persisted-tabs'
import { forgetSessionTables } from './session-tables'
import { closeTabsPlan, nextNumberedTitle, reopenIndex } from './tab-order'

interface BaseTab {
  id: string
  connectionId: string
  title: string
}

export interface QueryTab extends BaseTab {
  kind: 'query'
  sql: string
  savedQueryId?: string
  /** Text as last saved, to show the unsaved dot. */
  savedSql?: string
  /** The .sql file the tab edits: ⌘S writes it back. */
  path?: string
  /** How the file is written back, and its modification time as last read or written (to notice outside changes). */
  file?: { format: SqlFileFormat; mtimeMs: number }
  /** The database object whose definition the tab was opened with (opening it again comes back here). */
  object?: { schema?: string; name: string; kind: string; arguments?: string | null }
  /** A .sql file above the size limit: its text is read from the file again, never saved with the workspace. */
  large?: boolean
}

export interface TableTab extends BaseTab {
  kind: 'table'
  table: TableRef
  filter?: FilterNode
  sort?: SortSpec[]
}

export interface StructureTab extends BaseTab {
  kind: 'structure'
  table: TableRef
}

export interface DiagramTab extends BaseTab {
  kind: 'diagram'
  /** Tables to show ("schema.table" keys); all when undefined. */
  tables?: string[]
  /** Saved diagram this tab edits. */
  savedId?: string
  /** Table header colors (series palette index 1–8) by table key. */
  colors?: Record<string, number>
  focus?: string
  /** Node positions the user dragged, by "schema.table". */
  positions?: Record<string, { x: number; y: number }>
  /** Open in design mode with this table selected (from the structure view). */
  startDesign?: string
  /** Schema designer drafts by node key ("schema.table" of the live table, or draft id for new tables). */
  design?: Record<string, DesignTable>
  /** Sticky notes on the canvas. */
  notes?: DiagramNote[]
  /** Frames behind the tables (from a model's source). */
  boxes?: DiagramBox[]
  /** What the tables show: which columns, their types, columns hidden per table (a DeZign diagram's setting). */
  display?: DiagramDisplay
}

export interface KnowledgeTab extends BaseTab {
  kind: 'knowledge'
  file?: string
}

/** Schema compare: `connectionId` is the target that receives the migration. */
export interface CompareTab extends BaseTab {
  kind: 'compare'
  sourceId?: string
  sourceSchema?: string
  targetSchema?: string
  /** Compare a DBML model (instead of a connection) with the target. */
  sourceModel?: string
  /** The model is a DeZign project: its names are created as DeZign's scripts create them, without quotes. */
  sourceUnquoted?: boolean
  sourceScripting?: DezignScripting
  /** The generation directives that apply (DeZign's conditional generation) to the model's checks. */
  sourceDirectives?: string[]
  /** Compare with another DBML model (e.g. an older version) instead of the database. */
  targetModel?: string
  /** File name of `targetModel`, for the header. */
  targetLabel?: string
  /** `targetModel` is an archived version of this DeZign project: the comparison offers to open it. */
  targetVersion?: { path: string; id: string }
  /** Two models without a database: the database the script is written for (the project's own). */
  targetDriver?: DriverId
}

/** Table data compare: `connectionId` is the target that receives the sync script. */
export interface DataCompareTab extends BaseTab {
  kind: 'datacompare'
  sourceId?: string
  sourceTable?: TableRef
  targetTable?: TableRef
  keyColumns?: string
}

/** A model as DBML text with a live diagram; compared against `connectionId`. */
export interface ModelTab extends BaseTab {
  kind: 'model'
  text: string
  /** File the model is saved to (.dbml). */
  path?: string
  /** The DeZign for Databases project the model was opened from: Save writes the changes back into it. */
  /** `layout`: the tab holds the source's notes and colors, so what it has now is all there should be. */
  source?: { kind: 'dezign'; path: string; hash: string; layout?: boolean }
  /** Views, sequences, procedures and triggers of the source, as SQL for `sqlDatabase`: added to generated DDL. */
  sqlObjects?: DezignSqlObject[]
  /** The custom properties the source defines (DeZign's user defined properties): tables and columns get values. */
  /** The database the project moves to on the next save (DeZign: Switch target DBMS), its DeZign id. */
  targetDatabase?: string
  /** The generation directives that apply to scripts made from the model (DeZign's conditional generation). */
  directives?: string[]
  userProperties?: DezignUserProperty[]
  /** The labels the source defines (DeZign's labels): tables and columns carry them. */
  labels?: DezignLabel[]
  sqlDatabase?: string
  /** What the source decides about its scripts (key names, domains as database types): scripts follow the project. */
  scripting?: DezignScripting
  dirty?: boolean
  positions?: Record<string, { x: number; y: number }>
  /** Table colors and sticky notes of the model's diagram. */
  colors?: Record<string, number>
  notes?: DiagramNote[]
  boxes?: DiagramBox[]
  /** What the tables of the model's main diagram show. */
  display?: DiagramDisplay
  /** Named diagrams of the model (from the source): subsets of its tables with their own layout. */
  diagrams?: ModelDiagram[]
  /** Diagrams of the source taken out here: Save takes them out of the project too. */
  removedDiagrams?: string[]
  /** Domains renamed here (name in the project → name now) and removed: Save does the same in the project. */
  domainRenames?: Record<string, string>
  domainRemovals?: string[]
  /** Tables renamed by a batch rename (`schema.table` in the project → now): Save tells the writer which is which. */
  tableRenames?: Record<string, string>
}

/** Pinned query results; without `dashboardId` it lists the connection's dashboards. */
export interface DashboardTab extends BaseTab {
  kind: 'dashboard'
  dashboardId?: string
}

/** Users, roles and their privileges. */
export interface RolesTab extends BaseTab {
  kind: 'roles'
  principal?: string
}

/** Find a value in every table of a connection. */
export interface SearchTab extends BaseTab {
  kind: 'search'
  text?: string
  mode?: 'exact' | 'contains'
  /** Only this schema. */
  schema?: string
}

/** A plugin's view (docs/specs/plugins.md): its frame, bound to the tab's connection. */
export interface PluginTab extends BaseTab {
  kind: 'plugin'
  pluginId: string
  viewId: string
  /** A table view or an action: the table (and the row) it was opened on. */
  target?: PluginTarget
  /** What another view of the same plugin handed over (ui.openView). */
  payload?: unknown
  /** What the plugin saved with the tab (state.set). */
  state?: unknown
}

/** Server activity: sessions and running queries. */
export interface ActivityTab extends BaseTab {
  kind: 'activity'
  /** Sessions (the default), the most expensive statements, or table and index sizes. */
  section?: 'sessions' | 'queries' | 'storage'
}

export type Tab = QueryTab | TableTab | StructureTab | DiagramTab | KnowledgeTab | CompareTab | ActivityTab | DataCompareTab | RolesTab | ModelTab | DashboardTab | SearchTab | PluginTab
export type NewTab =
  | Omit<QueryTab, 'id'>
  | Omit<TableTab, 'id'>
  | Omit<StructureTab, 'id'>
  | Omit<DiagramTab, 'id'>
  | Omit<KnowledgeTab, 'id'>
  | Omit<CompareTab, 'id'>
  | Omit<ActivityTab, 'id'>
  | Omit<DataCompareTab, 'id'>
  | Omit<RolesTab, 'id'>
  | Omit<ModelTab, 'id'>
  | Omit<DashboardTab, 'id'>
  | Omit<SearchTab, 'id'>
  | Omit<PluginTab, 'id'>

/** Two tabs side by side; `activeTabId` is the focused one. */
export interface SplitView {
  left: string
  right: string
}

interface WorkspaceState {
  tabs: Tab[]
  activeTabId?: string
  split?: SplitView
  /** Shows `id` in a second pane next to the current tab (or next to `left`). */
  splitRight(id: string, left?: string): void
  unsplit(): void
  closed: Tab[]
  restored: boolean
  restore(): Promise<void>
  /** `atEnd`: after the last tab (the "+" and ⌘T), else right after the selected one. */
  open(tab: NewTab, options?: { reuse?: boolean; atEnd?: boolean }): string
  close(id: string): void
  closeOthers(id: string): void
  /** Closes these tabs (all on one side of `keep`); they can be reopened one by one, each back in its place. */
  closeTabs(ids: string[], keep: string): void
  closeForConnection(connectionId: string): void
  reopen(): void
  activate(id: string): void
  update(id: string, patch: Partial<Tab>): void
  move(fromId: string, toId: string): void
  newQuery(connectionId: string, sql?: string, title?: string, options?: { atEnd?: boolean }): string
}

/** Unsaved grid edits per table tab: they live in the tab's view, so closing it would drop them silently. */
const unsavedEdits = new Map<string, number>()

/** How each table tab with edits saves them: closing it can save instead of discarding. */
const tabSavers = new Map<string, () => Promise<boolean>>()

export function registerTabSaver(tabId: string, save: () => Promise<boolean>): () => void {
  tabSavers.set(tabId, save)
  return () => {
    if (tabSavers.get(tabId) === save) tabSavers.delete(tabId)
  }
}

/** Where each closed tab stood, so reopening puts it back there. */
const closedIndex = new Map<string, number>()

/** The tabs with unsaved grid edits, for the tab strip's unsaved mark. */
export const useUnsavedEdits = create<{ ids: string[] }>(() => ({ ids: [] }))

export function setUnsavedEdits(tabId: string, count: number): void {
  if (count > 0) unsavedEdits.set(tabId, count)
  else unsavedEdits.delete(tabId)
  const ids = [...unsavedEdits.keys()]
  if (ids.join() !== useUnsavedEdits.getState().ids.join()) useUnsavedEdits.setState({ ids })
}

/**
 * Grid edits that something is about to throw away (closing a tab, a new filter, sort or page, refreshing,
 * disconnecting, deleting the connection, quitting): one question everywhere, Save / Discard / Cancel. Resolves
 * 'saved' or 'discarded' when the caller may go on (also when there was nothing to ask about: 'discarded'), false to
 * stay.
 */
export async function confirmUnsavedEdits(ids: string[]): Promise<'saved' | 'discarded' | false> {
  const edited = ids.filter((id) => (unsavedEdits.get(id) ?? 0) > 0)
  const n = edited.reduce((sum, id) => sum + (unsavedEdits.get(id) ?? 0), 0)
  if (n === 0) return 'discarded'
  const titles = edited.map((id) => useWorkspace.getState().tabs.find((tab) => tab.id === id)?.title ?? '')
  const choice = await askChoice({
    title: edited.length === 1 ? t('Save the changes to {table}?', { table: titles[0]! }) : t('Save the changes in {n} tabs?', { n: String(edited.length) }),
    message: tp(n, { one: '{n} change isn’t in the database yet.', many: '{n} changes aren’t in the database yet.' }),
    confirmLabel: t('Save'),
    secondaryLabel: t('Discard'),
    focusCancel: true,
  })
  if (!choice) return false
  if (choice === 'secondary') return 'discarded'
  for (const id of edited) {
    const save = tabSavers.get(id)
    if (!save || !(await save())) return false
  }
  return 'saved'
}

/** The tabs of a connection with unsaved grid edits, asked about before it is disconnected or deleted. */
export function confirmUnsavedEditsOf(connectionId: string): Promise<'saved' | 'discarded' | false> {
  return confirmUnsavedEdits(useWorkspace.getState().tabs.filter((tab) => tab.connectionId === connectionId).map((tab) => tab.id))
}

// Quitting or closing the window (main asks the page before it goes): every tab's edits.
Object.assign(window, {
  __dbmHasUnsavedEdits: () => unsavedEdits.size > 0,
  __dbmSettleUnsavedEdits: async () => (await confirmUnsavedEdits(useWorkspace.getState().tabs.map((tab) => tab.id))) !== false,
})

/**
 * True when the tabs can close: none has unsaved grid edits (or the user agrees to discard them), and open
 * transactions in query tabs are committed or rolled back as the user says.
 */
export async function confirmCloseTabs(ids: string[]): Promise<boolean> {
  if (!(await confirmUnsavedEdits(ids))) return false
  // Ask the database, not the window's memory (it may have missed a transaction, e.g. after a reload).
  await refreshTabs(useWorkspace.getState().tabs.filter((tab) => ids.includes(tab.id)))
  return settleTransactions(ids, tabTitle, 'close')
}

/** A session busy with a long statement can't answer at once: after a moment the last known state stands. */
async function refreshTabs(tabs: Tab[]) {
  const wait = new Promise((r) => setTimeout(r, 1500))
  await Promise.race([Promise.all(tabs.filter((tab) => tab.kind === 'query' || tab.kind === 'table').map((tab) => refreshTransaction(tab.id, tab.connectionId))), wait])
}

/** Open transactions of a connection (its tabs, the AI chat) settled before disconnecting it. */
export async function settleConnectionTransactions(connectionId: string): Promise<boolean> {
  await refreshTabs(useWorkspace.getState().tabs.filter((tab) => tab.connectionId === connectionId))
  return settleTransactions(
    Object.entries(useTransactions.getState())
      .filter(([, tx]) => tx.connectionId === connectionId)
      .map(([session]) => session),
    tabTitle,
    'disconnect',
  )
}

const tabTitle = (id: string) => useWorkspace.getState().tabs.find((tab) => tab.id === id)?.title ?? (id.startsWith('ai-') ? t('AI assistant') : id)

const persist = debounce((tabs: Tab[], activeTabId?: string) => {
  void api.saveWorkspace({ tabs: persistedTabs(tabs), activeTabId })
}, 400)

function sameTarget(a: Tab, b: NewTab): boolean {
  if (a.kind !== b.kind || a.connectionId !== b.connectionId) return false
  if ((a.kind === 'table' || a.kind === 'structure') && (b.kind === 'table' || b.kind === 'structure')) {
    return a.table.name === b.table.name && (a.table.schema ?? '') === (b.table.schema ?? '')
  }
  if (a.kind === 'diagram' && b.kind === 'diagram') return a.focus === b.focus && !a.tables && !b.tables
  if (a.kind === 'knowledge' && b.kind === 'knowledge') return true
  if (a.kind === 'plugin' && b.kind === 'plugin') {
    return a.pluginId === b.pluginId && a.viewId === b.viewId && a.payload === undefined && b.payload === undefined && JSON.stringify(a.target ?? null) === JSON.stringify(b.target ?? null)
  }
  if (a.kind === 'query' && b.kind === 'query') {
    return !!a.object && !!b.object && a.object.kind === b.object.kind && a.object.name === b.object.name && (a.object.schema ?? '') === (b.object.schema ?? '') && (a.object.arguments ?? '') === (b.object.arguments ?? '')
  }
  return false
}

/**
 * The split after the focus moves from `prev` to `next`: a visible tab just takes focus, any other tab replaces
 * the focused pane. A closed pane ends the split.
 */
export function nextSplit(split: SplitView | undefined, prev: string | undefined, next: string | undefined, tabs: { id: string }[]): SplitView | undefined {
  if (!split || !next) return undefined
  const has = (id: string) => tabs.some((t) => t.id === id)
  if (!has(split.left) || !has(split.right)) return undefined
  if (next === split.left || next === split.right) return split
  const out = prev === split.right ? { ...split, right: next } : { ...split, left: next }
  return out.left === out.right ? undefined : out
}

export const useWorkspace = create<WorkspaceState>((set, get) => {
  const commit = (tabs: Tab[], activeTabId: string | undefined, extra: Partial<WorkspaceState> = {}) => {
    set({ tabs, activeTabId, split: nextSplit(get().split, get().activeTabId, activeTabId, tabs), ...extra })
    persist(tabs, activeTabId)
  }

  return {
    tabs: [],
    closed: [],
    restored: false,
    async restore() {
      const state = await api.loadWorkspace()
      const tabs = (state?.tabs as Tab[] | undefined) ?? []
      set({ tabs, activeTabId: state?.activeTabId ?? tabs[0]?.id, restored: true })
    },
    open(tab, options = { reuse: true }) {
      const { tabs } = get()
      if (options.reuse !== false) {
        // A new filter reloads the table: a tab with unsaved edits keeps them and the filter opens in a new tab.
        const existing = tabs.find((t) => sameTarget(t, tab) && !(tab.kind === 'table' && 'filter' in tab && unsavedEdits.has(t.id)))
        if (existing) {
          // Re-opening a table with a new filter (e.g. FK navigation) updates it.
          const patched = tab.kind === 'table' && 'filter' in tab ? { ...existing, filter: tab.filter } : existing
          commit(
            tabs.map((t) => (t.id === existing.id ? (patched as Tab) : t)),
            existing.id,
          )
          return existing.id
        }
      }
      const id = uid('tab')
      const active = get().activeTabId
      const index = options.atEnd ? -1 : tabs.findIndex((t) => t.id === active)
      const next = [...tabs]
      next.splice(index === -1 ? tabs.length : index + 1, 0, { ...tab, id } as Tab)
      commit(next, id)
      return id
    },
    close(id) {
      const { tabs, activeTabId, closed, split } = get()
      const index = tabs.findIndex((t) => t.id === id)
      if (index === -1) return
      const tab = tabs[index]!
      const next = tabs.filter((t) => t.id !== id)
      let active = activeTabId
      // Closing one side of a split leaves the other side.
      if (split && (split.left === id || split.right === id)) active = split.left === id ? split.right : split.left
      else if (activeTabId === id) active = (next[index] ?? next[index - 1])?.id
      // A table tab with manual commit has a session too (releasing one that never ran anything is a no-op).
      if (tab.kind === 'query' || tab.kind === 'table') void api.releaseSession(tab.connectionId, tab.id).catch(() => {})
      forgetSessionTables(tab.id)
      closedIndex.set(tab.id, index)
      commit(next, active, { closed: [tab, ...closed].slice(0, 20) })
    },
    closeOthers(id) {
      const { tabs } = get()
      for (const t of tabs) if (t.id !== id && (t.kind === 'query' || t.kind === 'table')) void api.releaseSession(t.connectionId, t.id).catch(() => {})
      for (const t of tabs) if (t.id !== id) forgetSessionTables(t.id)
      commit(
        tabs.filter((t) => t.id === id),
        id,
      )
    },
    closeTabs(ids, keep) {
      const { tabs, activeTabId, closed } = get()
      const plan = closeTabsPlan(
        tabs.map((t) => t.id),
        ids,
        activeTabId,
        keep,
      )
      if (!plan.closed.length) return
      const byId = new Map(tabs.map((t) => [t.id, t]))
      for (const { id, index } of plan.closed) {
        const tab = byId.get(id)!
        if (tab.kind === 'query' || tab.kind === 'table') void api.releaseSession(tab.connectionId, tab.id).catch(() => {})
        forgetSessionTables(tab.id)
        closedIndex.set(id, index)
      }
      // The last closed (the leftmost) is the first ⇧⌘T brings back.
      const reopenable = [...plan.closed].reverse().map(({ id }) => byId.get(id)!)
      commit(
        plan.remaining.map((id) => byId.get(id)!),
        plan.active,
        { closed: [...reopenable, ...closed].slice(0, 20) },
      )
    },
    closeForConnection(connectionId) {
      const { tabs, activeTabId } = get()
      const next = tabs.filter((t) => t.connectionId !== connectionId)
      commit(next, next.some((t) => t.id === activeTabId) ? activeTabId : next[0]?.id)
    },
    reopen() {
      const [tab, ...rest] = get().closed
      if (!tab) return
      const tabs = [...get().tabs]
      tabs.splice(reopenIndex(closedIndex.get(tab.id), tabs.length), 0, tab)
      closedIndex.delete(tab.id)
      commit(tabs, tab.id, { closed: rest })
    },
    activate(id) {
      commit(get().tabs, id)
    },
    splitRight(id, asked) {
      const { tabs, activeTabId } = get()
      // Splitting the current tab keeps another one on the left.
      const left = asked && asked !== id && tabs.some((t) => t.id === asked) ? asked : activeTabId && activeTabId !== id ? activeTabId : tabs.find((t) => t.id !== id)?.id
      if (!left) return
      set({ split: { left, right: id }, activeTabId: id })
      persist(tabs, id)
    },
    unsplit() {
      set({ split: undefined })
    },
    update(id, patch) {
      commit(
        get().tabs.map((t) => (t.id === id ? ({ ...t, ...patch } as Tab) : t)),
        get().activeTabId,
      )
    },
    move(fromId, toId) {
      const tabs = [...get().tabs]
      const from = tabs.findIndex((t) => t.id === fromId)
      const to = tabs.findIndex((t) => t.id === toId)
      if (from === -1 || to === -1 || from === to) return
      const [tab] = tabs.splice(from, 1)
      tabs.splice(to, 0, tab!)
      commit(tabs, get().activeTabId)
    },
    newQuery(connectionId, sql = '', title, options) {
      const name = title ?? nextNumberedTitle(get().tabs.map((tab) => tab.title), t('Query {n}', { n: '{n}' }))
      return get().open({ kind: 'query', connectionId, title: name, sql }, { reuse: false, atEnd: options?.atEnd })
    },
  }
})

export function useActiveTab(): Tab | undefined {
  return useWorkspace((s) => s.tabs.find((t) => t.id === s.activeTabId))
}
