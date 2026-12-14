import { seedTransactions } from '@/store/transactions'
import { DatabasePicker } from '@/features/connections/DatabasePicker'
import { ShortcutsModal } from '@/features/shell/ShortcutsModal'
import { CopyTablesModal } from '@/features/copy/CopyTablesModal'
import { RunManyModal } from '@/features/query/RunManyModal'
import { PasswordPrompt } from './features/connections/PasswordPrompt'
import { ConfirmDialog } from './components/ui/ConfirmDialog'
import { useEffect, useRef, useState } from 'react'
import { cn } from '@/lib/utils'
import { CellViewer } from '@/components/grid/CellViewer'
import { ContextMenuHost } from '@/components/ui/ContextMenu'
import { Splitter } from '@/components/ui/Splitter'
import { Toasts } from '@/components/ui/Toasts'
import { bridge } from '@/lib/api'
import { MODEL_FILE, modelConnection, openFile, openModel, openSqlFile, PLUGIN_FILE, PROJECT_FILE, QUERYABLE_FILE, SQL_FILE } from '@/lib/files'
import { onCommand, runCommand } from '@/lib/commands'
import { t } from '@/lib/i18n'
import { installKeymap } from '@/lib/keymap'
import { listenForConnectionProposals } from '@/lib/proposals'
import { useConnections } from '@/store/connections'
import { useSettings } from '@/store/settings'
import { askAi, dismissToast, toast, useUi } from '@/store/ui'
import { openDashboard } from '@/lib/dashboards'
import { confirmCloseTabs, useWorkspace } from '@/store/workspace'
import { ActivityView } from './features/activity/ActivityView'
import { FindValueView } from './features/search/FindValueView'
import { AiPanel } from './features/ai/AiPanel'
import { CompareView } from './features/compare/CompareView'
import { DataCompareView } from './features/compare/DataCompareView'
import { RolesView } from './features/roles/RolesView'
import { ModelView } from './features/model/ModelView'
import { DashboardView } from './features/dashboard/DashboardView'
import { ConnectionForm } from './features/connections/ConnectionForm'
import { DiagramView } from './features/diagram/DiagramView'
import { KnowledgeView } from './features/knowledge/KnowledgeView'
import { QueryView } from './features/query/QueryView'
import { SettingsModal } from './features/settings/SettingsModal'
import { CommandPalette } from './features/shell/CommandPalette'
import { HomeScreen } from './features/shell/HomeScreen'
import { StatusBar } from './features/shell/StatusBar'
import { TabBar } from './features/shell/TabBar'
import { setSidebarShown, toggleSidebar, useSidebarShown } from './features/shell/sidebar-shown'
import { Sidebar, useCurrentConnectionId, importFromProject } from './features/sidebar/Sidebar'
import { StructureView } from './features/structure/StructureView'
import { TableView } from './features/table/TableView'
import { PluginView } from './features/plugins/PluginView'
import { watchPlugins } from './features/plugins/plugins'

function useGlobalCommands() {
  const currentConnection = useCurrentConnectionId()
  useEffect(
    () =>
      onCommand((command) => {
        const ui = useUi.getState()
        const ws = useWorkspace.getState()
        const connId = currentConnection
        switch (command) {
          case 'new-query':
            // A new tab goes after the last one, where the "+" that also makes it is.
            if (connId) ws.newQuery(connId, undefined, undefined, { atEnd: true })
            else ui.set({ modal: { kind: 'connection' } })
            break
          case 'new-connection':
            ui.set({ modal: { kind: 'connection' } })
            break
          case 'close-tab':
            if (ws.activeTabId) {
              const id = ws.activeTabId
              void confirmCloseTabs([id]).then((ok) => ok && ws.close(id))
            }
            break
          case 'reopen-tab':
            ws.reopen()
            break
          case 'open-model':
            void openModel()
            break
          case 'open-sql-file':
            void openSqlFile()
            break
          case 'new-model':
            ws.open({ kind: 'model', connectionId: modelConnection(connId), title: t('Model'), text: '' }, { reuse: false })
            break
          case 'check-updates': {
            const checking = toast({ kind: 'info', message: t('Checking for updates…'), duration: 0 })
            void window.mastermind.api.checkForUpdatesNow().then((r) => {
              dismissToast(checking)
              // 'ready': the update:ready prompt (Restart now) says it.
              if (r.state === 'ready') return
              if (r.state === 'up-to-date') toast({ kind: 'success', message: t('DB Mastermind {version} is up to date', { version: r.version }) })
              else if (r.state === 'downloading') toast({ kind: 'info', message: t('Downloading DB Mastermind {version}…', { version: r.version }), detail: t('You will be asked to restart when it is ready.') })
              else if (r.state === 'available')
                toast({ kind: 'info', message: t('DB Mastermind {version} is available', { version: r.version }), action: { label: t('Download'), run: () => void window.mastermind.api.openExternal(r.url) } })
              else if (r.state === 'administrator')
                toast({ kind: 'info', message: t('DB Mastermind {version} is available', { version: r.version }), detail: t('This copy is installed for all users of the computer: your administrator updates it.'), action: { label: t('Download'), run: () => void window.mastermind.api.openExternal(r.url) } })
              else if (r.state === 'store')
                toast({ kind: 'info', message: t('Updates come from the Microsoft Store'), detail: t('The Store installs new versions by itself.'), action: { label: t('Open the Store'), run: () => void window.mastermind.api.openExternal(r.url) } })
              else if (r.state === 'disabled') toast({ kind: 'info', message: t('Update checks are turned off by your organization') })
              else if (r.state === 'development') toast({ kind: 'info', message: t('Updates are checked in installed builds only') })
              else toast({ kind: 'error', message: t('Could not check for updates (offline?)') })
            }, () => {
              dismissToast(checking)
              toast({ kind: 'error', message: t('Could not check for updates (offline?)') })
            })
            break
          }
          case 'split-view':
            // Toggles: split the current tab off to the right, or go back to one pane.
            if (ws.split) ws.unsplit()
            else if (ws.tabs.length < 2) toast({ kind: 'info', message: t('Split view shows two tabs side by side: open another tab first') })
            else if (ws.activeTabId) ws.splitRight(ws.activeTabId)
            break
          case 'toggle-sidebar':
            toggleSidebar()
            break
          case 'toggle-ai':
            ui.set({ aiPanelVisible: !ui.aiPanelVisible })
            break
          case 'ask-ai': {
            // In a query tab, Cmd/Ctrl+I writes SQL inline; elsewhere it opens the assistant.
            const ws = useWorkspace.getState()
            if (ws.tabs.find((x) => x.id === ws.activeTabId)?.kind === 'query') runCommand('inline-ai')
            else askAi()
            break
          }
          case 'palette':
            ui.set({ palette: ui.palette ? undefined : 'commands' })
            break
          case 'quick-open':
            ui.set({ palette: ui.palette ? undefined : 'tables' })
            break
          case 'settings':
            ui.set({ modal: { kind: 'settings' } })
            break
          case 'run-on-connections': {
            // A query tab sends its own SQL; anywhere else the dialog starts empty.
            const active = useWorkspace.getState().tabs.find((tab) => tab.id === useWorkspace.getState().activeTabId)
            if (active?.kind !== 'query') ui.set({ modal: { kind: 'runMany', connectionId: connId ?? '', sql: '' } })
            break
          }
          case 'shortcuts':
            ui.set({ modal: { kind: 'shortcuts' } })
            break
          case 'refresh-schema':
            if (connId) void useConnections.getState().loadSchema(connId, true)
            break
          case 'disconnect':
            if (connId) {
              void useConnections.getState().disconnect(connId).then((done) => done && ui.set({ selectedConnectionId: undefined }))
            }
            break
          case 'dashboards':
            if (connId) openDashboard(connId)
            break
          case 'history':
          case 'saved-queries':
            setSidebarShown(true)
            ui.set({ sidePanel: command === 'history' ? 'history' : 'saved' })
            break
        }
      }),
    [currentConnection],
  )
}

/** Dropping a .sql script, a model or a CSV / Parquet / JSON / Excel file anywhere opens it (other drops keep their default handling). */
function useFileDrop() {
  useEffect(() => {
    const hasFiles = (e: DragEvent) => !!e.dataTransfer && [...e.dataTransfer.types].includes('Files')
    const onDragOver = (e: DragEvent) => {
      if (hasFiles(e)) e.preventDefault()
    }
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return
      // Never let Electron navigate to the dropped file, nor the editor paste its contents.
      e.preventDefault()
      e.stopPropagation()
      // A project (a folder, its .env or docker-compose file) brings its connections.
      const items = [...(e.dataTransfer?.items ?? [])]
      const files = [...(e.dataTransfer?.files ?? [])]
      const project = files.find((f, i) => PROJECT_FILE.test(f.name) || !!items[i]?.webkitGetAsEntry()?.isDirectory)
      // (A file the system can't name, such as one dragged out of a browser, is no project.)
      if (project && bridge.pathForFile(project)) return void importFromProject(bridge.pathForFile(project))
      const file = files.find((f) => SQL_FILE.test(f.name) || MODEL_FILE.test(f.name) || QUERYABLE_FILE.test(f.name) || PLUGIN_FILE.test(f.name))
      if (file) openFile(bridge.pathForFile(file))
      else toast({ kind: 'info', message: t('Drop a SQL script or a model (DBML, DeZign, MySQL Workbench, drawDB, Mermaid, Prisma) to open it, a CSV, Parquet, JSON or Excel file to query it with SQL, or a project folder, .env or docker-compose file to import its connections') })
    }
    window.addEventListener('dragover', onDragOver)
    window.addEventListener('drop', onDrop, true)
    return () => {
      window.removeEventListener('dragover', onDragOver)
      window.removeEventListener('drop', onDrop, true)
    }
  }, [])
}

/** Files the app was started with or handed later (double-click in the system, `db-mastermind model.dez`). */
function useOpenedFiles() {
  useEffect(() => {
    const off = bridge.on('file:open', openFile)
    void window.mastermind.api.takeOpenedFiles().then((paths) => {
      paths.forEach(openFile)
      bridge.listenForFiles()
    })
    return off
  }, [])
}

export function App() {
  const tabs = useWorkspace((s) => s.tabs)
  const activeId = useWorkspace((s) => s.activeTabId)
  const split = useWorkspace((s) => s.split)
  const activate = useWorkspace((s) => s.activate)
  const [splitRatio, setSplitRatio] = useState(0.5)
  const panesRef = useRef<HTMLDivElement>(null)
  const { sidebarWidth, aiPanelVisible, aiPanelWidth, set } = useUi()
  // (Next to a model the connections sidebar is hidden unless asked for: see sidebar-shown.)
  const sidebarVisible = useSidebarShown()
  useGlobalCommands()
  useFileDrop()
  useOpenedFiles()

  useEffect(() => {
    void useSettings.getState().load()
    void useConnections.getState().load()
    void useWorkspace.getState().restore().then(() => seedTransactions())
    const off = bridge.on('update:available', (info) =>
      toast({
        kind: 'info',
        message: t('DB Mastermind {version} is available', { version: info.version }),
        action: { label: t('Download'), run: () => void window.mastermind.api.openExternal(info.url) },
      }),
    )
    const offTeam = bridge.on('team:changed', () => void useConnections.getState().load())
    const offProposals = listenForConnectionProposals()
    const offOpened = bridge.on('connection:opened', ({ connectionId, serverInfo }) => useConnections.getState().opened(connectionId, serverInfo))
    // VPN or Wi-Fi back: unreachable connections try again right away instead of waiting for the next retry.
    const retryNow = () => useConnections.getState().retryNow()
    window.addEventListener('online', retryNow)
    window.addEventListener('focus', retryNow)
    const offReady = bridge.on('update:ready', (info) => {
      const message = t('DB Mastermind {version} is ready', { version: info.version })
      // A check by hand and the background check can both finish the same download.
      if (useUi.getState().toasts.some((x) => x.message === message)) return
      toast({
        kind: 'success',
        message,
        detail: t('It installs when you quit, or restart now.'),
        duration: 0,
        action: { label: t('Restart now'), run: () => void window.mastermind.api.installUpdate() },
      })
    })
    const offFailed = bridge.on('update:failed', (info) =>
      toast({ kind: 'error', message: t('DB Mastermind {version} could not be downloaded', { version: info.version }), detail: t(info.message), duration: 0 }),
    )
    const uninstall = installKeymap()
    const offPlugins = watchPlugins()
    return () => {
      offPlugins()
      offFailed()
      offTeam()
      offProposals()
      offOpened()
      window.removeEventListener('online', retryNow)
      window.removeEventListener('focus', retryNow)
      offReady()
      off()
      uninstall()
    }
  }, [])

  // Tabs of disconnected connections reconnect lazily when shown, unless the user disconnected (or cancelled the
  // password prompt): Disconnect would otherwise undo itself, and Cancel would bring the prompt straight back.
  const activeTab = tabs.find((t) => t.id === activeId)
  const runtime = useConnections((s) => (activeTab ? s.runtime[activeTab.connectionId] : undefined))
  useEffect(() => {
    if (activeTab && (!runtime || (runtime.status === 'disconnected' && !runtime.byUser))) void useConnections.getState().connect(activeTab.connectionId)
  }, [activeTab, runtime])

  // The native menu greys out commands the shown tab can't act on (Run in a table tab, Export in a model…).
  const currentConnectionId = useCurrentConnectionId()
  const menuConnectionId = activeTab?.connectionId || currentConnectionId
  const menuConnected = useConnections((s) => (menuConnectionId ? s.runtime[menuConnectionId]?.status === 'connected' : false))
  const activeKind = activeTab?.kind
  useEffect(() => {
    void window.mastermind.api.setMenuContext({ tab: activeKind, connected: menuConnected, connection: !!menuConnectionId }).catch(() => {})
  }, [activeKind, menuConnected, menuConnectionId])

  return (
    <div className="flex h-full flex-col">
      <div className="flex min-h-0 flex-1">
        {sidebarVisible && (
          <>
            {/* The border starts under the title bar: the bar runs across the whole window. */}
            <div style={{ width: sidebarWidth }} className="relative shrink-0">
              <Sidebar />
              <span aria-hidden className="pointer-events-none absolute top-[38px] right-0 bottom-0 w-px bg-line" />
            </div>
            {/* No width of its own: a 1 px gap would show the page through the title bar. */}
            <Splitter direction="horizontal" size={sidebarWidth} onResize={(w) => set({ sidebarWidth: w })} min={200} max={560} className="w-[6px]" />
          </>
        )}
        <div className="flex min-w-0 flex-1 flex-col">
          <TabBar />
          <div ref={panesRef} className="relative min-h-0 flex-1">
            {tabs.map((tab) => {
              // In a split both panes are visible; only the focused one gets keyboard shortcuts.
              const side = split?.left === tab.id ? 'left' : split?.right === tab.id ? 'right' : null
              const visible = split ? side !== null : tab.id === activeId
              const focused = tab.id === activeId
              return (
              <div
                key={tab.id}
                className={cn('absolute inset-y-0', split && focused && 'shadow-[inset_0_2px_0_var(--accent)]')}
                style={{
                  display: visible ? 'block' : 'none',
                  left: side === 'right' ? `calc(${splitRatio * 100}% + 3px)` : 0,
                  right: side === 'left' ? `calc(${(1 - splitRatio) * 100}% + 3px)` : 0,
                }}
                onMouseDownCapture={() => split && !focused && activate(tab.id)}
              >
                {tab.kind === 'query' && <QueryView tab={tab} active={focused} />}
                {tab.kind === 'table' && <TableView tab={tab} active={visible} focused={focused} />}
                {tab.kind === 'structure' && <StructureView tab={tab} />}
                {tab.kind === 'diagram' && visible && <DiagramView tab={tab} focused={focused} />}
                {tab.kind === 'knowledge' && <KnowledgeView tab={tab} active={visible} focused={focused} />}
                {tab.kind === 'compare' && <CompareView tab={tab} />}
                {tab.kind === 'activity' && <ActivityView tab={tab} />}
                {tab.kind === 'datacompare' && <DataCompareView tab={tab} />}
                {tab.kind === 'roles' && <RolesView tab={tab} />}
                {tab.kind === 'model' && <ModelView tab={tab} focused={focused} />}
                {tab.kind === 'dashboard' && <DashboardView tab={tab} />}
                {tab.kind === 'search' && <FindValueView tab={tab} />}
                {tab.kind === 'plugin' && <PluginView tab={tab} visible={visible} focused={focused} />}
              </div>
              )
            })}
            {split && (
              <div
                className="absolute inset-y-0 z-10 w-[6px] cursor-col-resize border-x border-line bg-subtle hover:bg-accent-soft"
                style={{ left: `calc(${splitRatio * 100}% - 3px)` }}
                onPointerDown={(e) => {
                  const box = panesRef.current?.getBoundingClientRect()
                  if (!box) return
                  e.currentTarget.setPointerCapture(e.pointerId)
                  const move = (ev: PointerEvent) => setSplitRatio(Math.min(0.85, Math.max(0.15, (ev.clientX - box.left) / box.width)))
                  const up = () => {
                    window.removeEventListener('pointermove', move)
                    window.removeEventListener('pointerup', up)
                  }
                  window.addEventListener('pointermove', move)
                  window.addEventListener('pointerup', up)
                }}
                onDoubleClick={() => setSplitRatio(0.5)}
              />
            )}
            {!activeTab && <HomeScreen />}
          </div>
        </div>
        {aiPanelVisible && (
          <>
            <Splitter direction="horizontal" size={aiPanelWidth} onResize={(w) => set({ aiPanelWidth: w })} min={300} max={760} reverse className="w-[6px]" />
            {/* Like the sidebar: the border starts under the title bar's line. */}
            <div style={{ width: aiPanelWidth }} className="relative shrink-0">
              <AiPanel />
              <span aria-hidden className="pointer-events-none absolute top-[38px] bottom-0 left-0 w-px bg-line" />
            </div>
          </>
        )}
      </div>
      <StatusBar />
      <ConnectionForm />
      <SettingsModal />
      <DatabasePicker />
      <ShortcutsModal />
      <CopyTablesModal />
      <RunManyModal />
      <PasswordPrompt />
      <ConfirmDialog />
      <CommandPalette />
      <CellViewer />
      <ContextMenuHost />
      <Toasts />
    </div>
  )
}
