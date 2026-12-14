import { useMemo, useState } from 'react'
import {
  Activity,
  BookOpen,
  ChevronDown,
  Copy,
  Database,
  FileText,
  Home,
  PanelLeftClose,
  Pencil,
  Plug,
  Plus,
  Power,
  Search,
  Share2,
  ShieldCheck,
  Trash2,
  Unplug,
  Building2,
  Users,
  HardDriveDownload,
  HardDriveUpload,
  Download,
  DatabasePlus,
} from 'lucide-react'
import { supportsOtherDatabases, isFileDriver } from '@dbmastermind/core/browser'
import type { ImportSourceId, StoredConnection } from '@shared/api'
import { setSidebarShown } from '../shell/sidebar-shown'
import { IconButton } from '@/components/ui/Button'
import { openMenu } from '@/components/ui/ContextMenu'
import { Input } from '@/components/ui/Input'
import { Spinner } from '@/components/ui/Spinner'
import { api, isMac, keys } from '@/lib/api'
import { exportDataDictionary } from '@/lib/dictionary'
import { cn, errorMessage, formatBytes, fuzzyScore } from '@/lib/utils'
import { useConnections } from '@/store/connections'
import { useSettings } from '@/store/settings'
import { dismissToast, toast, useUi } from '@/store/ui'
import { confirmUnsavedEditsOf, useActiveTab, useWorkspace, type NewTab } from '@/store/workspace'
import { explainConnectError } from '@/lib/connect-errors'
import { connectionDetail, connectionSubtitle, DriverIcon, driverLabel } from '../connections/drivers'
import { HistoryPanel, SavedQueriesPanel } from './LibraryPanels'
import { SchemaTree } from './SchemaTree'
import { t, tp, useT } from '@/lib/i18n'
import { confirmAction } from '@/components/ui/ConfirmDialog'
import { connectionPluginItems } from '../plugins/menu'

export function useCurrentConnectionId(): string | undefined {
  const tab = useActiveTab()
  const selected = useUi((s) => s.selectedConnectionId)
  // A model tab may have no database ('').
  return tab?.connectionId || selected
}

/** `firstTab`: what to open when the connection has no tab yet (default: an empty query). */
export async function connectAndSelect(id: string, firstTab?: NewTab): Promise<boolean> {
  const ok = await useConnections.getState().connect(id)
  if (ok) {
    useUi.getState().set({ selectedConnectionId: id })
    const ws = useWorkspace.getState()
    // Jump to an existing tab of this connection, or start with a query tab.
    const existing = ws.tabs.find((t) => t.connectionId === id)
    if (existing) ws.activate(existing.id)
    else if (firstTab) ws.open(firstTab)
    else ws.newQuery(id)
  } else if (useConnections.getState().runtime[id]?.status === 'error') {
    const c = useConnections.getState().get(id)
    const error = useConnections.getState().runtime[id]?.error ?? ''
    // What happened and what to do first, the driver's words under it.
    const problem = explainConnectError(error, t)
    toast({
      kind: 'error',
      message: c ? t('Could not connect to {name}', { name: c.name }) : t('Could not connect to the database'),
      detail: problem.summary ? `${problem.summary}\n${problem.detail}` : problem.detail,
    })
  }
  return ok
}

async function backup(c: StoredConnection) {
  const pending = toast({ kind: 'info', message: t('Backing up {name}…', { name: c.name }), duration: 0 })
  try {
    const r = await api.backupDatabase(c.id)
    if (r?.sql) useWorkspace.getState().newQuery(c.id, r.sql, t('Backup'))
    else if (r?.path) toast({ kind: 'success', message: t('Backup saved ({size})', { size: formatBytes(r.bytes ?? 0) }), detail: r.path, action: { label: t('Show in folder'), run: () => void api.showItemInFolder(r.path!) } })
  } catch (err) {
    toast({ kind: 'error', message: t('Backup failed'), detail: errorMessage(err) })
  } finally {
    dismissToast(pending)
  }
}

async function restore(c: StoredConnection) {
  const production = c.environment === 'production'
  const question = production
    ? t('{name} is a PRODUCTION database. Restoring replaces its tables with the backup. Continue?', { name: c.name })
    : t('Restoring replaces the tables of {name} with the backup. Continue?', { name: c.name })
  if (!(await confirmAction({ title: t('Restore from backup?'), message: question, confirmLabel: t('Restore'), danger: true, warning: production ? t('Production database') : undefined }))) return
  const pending = toast({ kind: 'info', message: t('Restoring {name}…', { name: c.name }), duration: 0 })
  try {
    const r = await api.restoreDatabase(c.id)
    if (r?.sql) useWorkspace.getState().newQuery(c.id, r.sql, t('Restore'))
    else if (r?.path) {
      await useConnections.getState().loadSchema(c.id, true)
      toast({ kind: 'success', message: t('Restored from backup'), detail: r.path })
    }
  } catch (err) {
    toast({ kind: 'error', message: t('Restore failed'), detail: errorMessage(err) })
  } finally {
    dismissToast(pending)
  }
}

async function teamAction(run: () => Promise<void>, message: string) {
  try {
    await run()
    await useConnections.getState().load()
    toast({ kind: 'success', message })
  } catch (err) {
    toast({ kind: 'error', message: t('Team folder'), detail: errorMessage(err) })
  }
}

export function connectionMenu(c: StoredConnection): Parameters<typeof openMenu>[1] {
  const { runtime, disconnect, duplicate, remove } = useConnections.getState()
  const connected = runtime[c.id]?.status === 'connected'
  return [
    connected
      ? { label: t('Disconnect'), icon: <Unplug size={13} />, onClick: () => void disconnect(c.id) }
      : { label: t('Connect'), icon: <Plug size={13} />, onClick: () => void connectAndSelect(c.id) },
    ...(supportsOtherDatabases(c.driver)
      ? [{ label: t('Open another database…'), icon: <Database size={13} />, onClick: () => useUi.getState().set({ modal: { kind: 'databases', connectionId: c.id } }) }]
      : []),
    { label: t('Find a value…'), icon: <Search size={13} />, onClick: () => useWorkspace.getState().open({ kind: 'search', connectionId: c.id, title: t('Find value') }, { reuse: false }) },
    { label: t('Edit…'), icon: <Pencil size={13} />, onClick: () => useUi.getState().set({ modal: { kind: 'connection', connectionId: c.id } }) },
    { label: t('Duplicate'), icon: <Copy size={13} />, onClick: () => void duplicate(c.id) },
    { label: t('Data dictionary (HTML)…'), icon: <FileText size={13} />, onClick: () => void exportDataDictionary(c.id, 'html') },
    ...(isFileDriver(c.driver)
      ? []
      : [{ label: t('Users & roles'), icon: <ShieldCheck size={13} />, onClick: () => useWorkspace.getState().open({ kind: 'roles', connectionId: c.id, title: t('Users & roles') }) }]),
    { label: t('Share with colleagues (without password)…'), icon: <Share2 size={13} />, onClick: () => void shareConnections([c.id]) },
    ...(c.driver === 'oracle'
      ? []
      : [
          { label: t('Back up…'), icon: <HardDriveDownload size={13} />, onClick: () => void backup(c) },
          ...(isFileDriver(c.driver) ? [] : [{ label: t('Restore from backup…'), icon: <HardDriveUpload size={13} />, disabled: !!c.readOnly, onClick: () => void restore(c) }]),
        ]),
    c.team
      ? { label: t('Remove from team folder'), icon: <Users size={13} />, onClick: () => void teamAction(() => api.removeConnectionFromTeam(c.id), t('Removed from the team folder')) }
      : {
          label: t('Add to team folder'),
          icon: <Users size={13} />,
          disabled: !useSettings.getState().settings?.teamFolder || !!c.managed,
          onClick: () => void teamAction(() => api.addConnectionToTeam(c.id), t('Added to the team folder (without password)')),
        },
    ...connectionPluginItems(c.id),
    'separator',
    {
      label: c.managed ? t('Delete (managed by your organization)') : c.team ? t('Delete (remove it from the team folder first)') : t('Delete'),
      icon: <Trash2 size={13} />,
      danger: true,
      disabled: !!c.managed || !!c.team,
      onClick: async () => {
        if (await confirmAction({ title: t('Delete connection “{name}”?', { name: c.name }), message: t('Saved queries are kept.'), confirmLabel: t('Delete'), danger: true })) {
          // Its tabs close with it: unsaved grid edits get the same question as closing them.
          if (!(await confirmUnsavedEditsOf(c.id))) return
          useWorkspace.getState().closeForConnection(c.id)
          void remove(c.id)
        }
      },
    },
  ]
}

export function StatusDot({ id, className }: { id: string; className?: string }) {
  const status = useConnections((s) => s.runtime[id]?.status ?? 'disconnected')
  if (status === 'connecting') return <Spinner size={10} className={cn('text-fg-faint', className)} />
  return (
    <span
      data-status={status}
      className={cn(
        'inline-block h-[7px] w-[7px] shrink-0 rounded-full',
        status === 'connected' ? 'bg-success' : status === 'error' ? 'bg-danger' : 'bg-line-strong',
        className,
      )}
    />
  )
}

type Panel = 'explorer' | 'saved' | 'history'

export function Sidebar() {
  const connectionId = useCurrentConnectionId()
  const connection = useConnections((s) => s.list.find((c) => c.id === connectionId))
  const runtime = useConnections((s) => (connectionId ? s.runtime[connectionId] : undefined))
  const panel: Panel = useUi((s) => s.sidePanel ?? 'explorer')
  const setPanel = (p: Panel) => useUi.getState().set({ sidePanel: p })
  const t = useT()

  return (
    <div className="flex h-full min-h-0 flex-col bg-subtle">
      {/* The title bar's bottom line runs across the whole window, under the sidebar too. */}
      <div className={cn('drag-region flex h-[38px] shrink-0 items-center gap-1 border-b border-line pr-1.5', isMac ? 'pl-[78px]' : 'pl-2.5')}>
        {!isMac && <span className="text-[12px] font-semibold tracking-tight text-fg-muted">DB Mastermind</span>}
        <div className="flex-1" />
        <div className="no-drag flex items-center">
          <IconButton label={t('Home (all connections)')} onClick={() => {
              useUi.getState().set({ selectedConnectionId: undefined })
              useWorkspace.getState().activate('')
            }}>
            <Home size={14} />
          </IconButton>
          {/* Not a bare "+": the tab strip's "+" next to it makes a query tab. */}
          <IconButton label={`${t('New connection')} (${keys('⇧⌘N')})`} onClick={() => useUi.getState().set({ modal: { kind: 'connection' } })} data-testid="sidebar-new-connection">
            <DatabasePlus size={14} />
          </IconButton>
          <IconButton label={`${t('Hide sidebar')} (${keys('⌘B')})`} onClick={() => setSidebarShown(false)} data-testid="sidebar-hide">
            <PanelLeftClose size={14} />
          </IconButton>
        </div>
      </div>
      {connection ? (
        <>
          <ConnectionHeader connection={connection} />
          <div className="flex gap-px px-1.5 pb-1">
            {(
              [
                ['explorer', 'Explorer'],
                ['saved', 'Saved'],
                ['history', 'History'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setPanel(id)}
                aria-pressed={panel === id}
                title={t(label)}
                className={cn(
                  'flex h-6 min-w-0 flex-auto items-center justify-center rounded-md px-1 text-[11.5px] font-medium',
                  panel === id ? 'bg-active text-fg' : 'text-fg-muted hover:bg-hover hover:text-fg',
                )}
              >
                <span className="truncate">{t(label)}</span>
              </button>
            ))}
            <button
              type="button"
              title={t('Knowledge base')}
              onClick={() => useWorkspace.getState().open({ kind: 'knowledge', connectionId: connection.id, title: t('Knowledge base') })}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg"
            >
              <BookOpen size={12} />
            </button>
            {!isFileDriver(connection.driver) && (
              <button
                type="button"
                title={t('Server activity')}
                onClick={() => useWorkspace.getState().open({ kind: 'activity', connectionId: connection.id, title: t('Server activity') })}
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg"
              >
                <Activity size={12} />
              </button>
            )}
          </div>
          {panel === 'explorer' &&
            (runtime?.status === 'connected' ? (
              <SchemaTree connection={connection} schema={runtime.schema} />
            ) : (
              <NotConnected connection={connection} />
            ))}
          {panel === 'saved' && <SavedQueriesPanel connectionId={connection.id} />}
          {panel === 'history' && <HistoryPanel connectionId={connection.id} />}
        </>
      ) : (
        <ConnectionList />
      )}
    </div>
  )
}

function NotConnected({ connection }: { connection: StoredConnection }) {
  const runtime = useConnections((s) => s.runtime[connection.id])
  const t = useT()
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 p-4 text-center">
      {runtime?.status === 'error' && <div className="text-[12px] break-words text-danger select-text">{runtime.error}</div>}
      {runtime?.status === 'error' && runtime.retrying && (
        <div className="text-[11.5px] text-fg-muted">
          <Spinner size={11} className="mr-1.5 inline-block align-[-1px]" />
          {t('Server unreachable, trying again automatically…')}
        </div>
      )}
      <button
        type="button"
        className="inline-flex h-8 items-center gap-2 rounded-md bg-accent px-3 text-[13px] font-medium text-accent-fg hover:bg-accent-hover"
        onClick={() => void connectAndSelect(connection.id)}
        disabled={runtime?.status === 'connecting'}
      >
        {runtime?.status === 'connecting' ? <Spinner size={13} /> : <Power size={13} />} {t('Connect')}
      </button>
    </div>
  )
}

function ConnectionHeader({ connection }: { connection: StoredConnection }) {
  const list = useConnections((s) => s.list)
  const info = useConnections((s) => s.runtime[connection.id]?.serverInfo)
  return (
    <div className="px-2 pt-2 pb-1.5">
      <button
        type="button"
        className="flex h-9 w-full items-center gap-2 rounded-md border border-line bg-bg px-2 text-left hover:border-line-strong"
        style={connection.color ? { boxShadow: `inset 3px 0 0 ${connection.color}` } : undefined}
        onClick={(e) =>
          openMenu(e.currentTarget, [
            ...list.map((c) => ({
              label: c.name,
              icon: <DriverIcon driver={c.driver} size={14} />,
              checked: c.id === connection.id,
              onClick: () => void connectAndSelect(c.id),
            })),
            'separator' as const,
            ...connectionMenu(connection),
          ])
        }
        title={info ? `${info.product} ${info.version}` : driverLabel(connection.driver)}
      >
        <DriverIcon driver={connection.driver} size={18} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-[12.5px] font-semibold">{connection.name}</span>
            {connection.environment === 'production' && <span className="rounded bg-danger px-1 text-[9.5px] font-bold text-white">PROD</span>}
            {connection.readOnly && <span className="rounded bg-muted px-1 text-[9.5px] font-semibold text-fg-muted">RO</span>}
          </div>
          <div className="flex items-center gap-1.5 text-[11px] text-fg-faint">
            <StatusDot id={connection.id} />
            <span className="truncate" title={connection.filePath}>{connectionDetail(connection, true)}</span>
          </div>
        </div>
        <ChevronDown size={13} className="shrink-0 text-fg-faint" />
      </button>
    </div>
  )
}

function ConnectionList() {
  const list = useConnections((s) => s.list)
  const homeShown = useWorkspace((s) => !s.tabs.some((tab) => tab.id === s.activeTabId))
  const [filter, setFilter] = useState('')
  const t = useT()
  const groups = useMemo(() => {
    const q = filter.trim()
    const filtered = list
      .filter((c) => !q || fuzzyScore(`${c.name} ${c.host ?? ''} ${c.database ?? ''}`, q) >= 0)
      .sort((a, b) => (b.lastUsedAt ?? '').localeCompare(a.lastUsedAt ?? '') || a.name.localeCompare(b.name))
    const map = new Map<string, StoredConnection[]>()
    for (const c of filtered) {
      const g = c.group ?? ''
      map.set(g, [...(map.get(g) ?? []), c])
    }
    return [...map.entries()].sort(([a], [b]) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b)))
  }, [list, filter])

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Space under the title bar: a look can color it, and nothing should stick to it. */}
      <div className="px-2 pt-2 pb-1.5">
        <Input inputSize="sm" placeholder={t('Search connections…')} value={filter} onChange={(e) => setFilter(e.target.value)} leading={<Search size={12} />} />
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-1 pb-2">
        {groups.map(([group, items]) => (
          <div key={group} className="mb-1">
            {group && <div className="px-2 pt-2 pb-1 text-[11px] font-semibold tracking-wide text-fg-faint uppercase">{group}</div>}
            {items.map((c) => (
              <button
                key={c.id}
                type="button"
                className="flex h-9 w-full items-center gap-2 rounded-md px-2 text-left hover:bg-hover"
                style={c.color ? { boxShadow: `inset 3px 0 0 ${c.color}` } : undefined}
                onClick={() => void connectAndSelect(c.id)}
                onContextMenu={(e) => openMenu(e, connectionMenu(c))}
                data-connection={c.name}
              >
                <DriverIcon driver={c.driver} size={18} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 truncate text-[12.5px] font-medium">
                    <span className="truncate">{c.name}</span>
                    {c.team && !c.managed && (
                      <span title={t('Shared through the team folder')}>
                        <Users size={11} className="shrink-0 text-fg-faint" />
                      </span>
                    )}
                    {c.managed && (
                      <span title={t('Managed by your organization')}>
                        <Building2 size={11} className="shrink-0 text-fg-faint" />
                      </span>
                    )}
                  </div>
                  <div className="truncate text-[11px] text-fg-faint" title={c.filePath}>{connectionSubtitle(c)}</div>
                </div>
                <StatusDot id={c.id} />
              </button>
            ))}
          </div>
        ))}
        {list.length === 0 && (
          <div className="flex flex-col items-center gap-2 p-6 text-center text-[12px] text-fg-faint">
            <Database size={22} />
            {t('No connections yet.')}
          </div>
        )}
      </div>
      <div className="flex gap-1 border-t border-line p-2">
        <button
          type="button"
          // Next to Home's own "New connection" this one steps back: one filled button per screen part.
          className={cn(
            'flex h-7 flex-1 items-center justify-center gap-1.5 rounded-md text-[12.5px] font-medium',
            homeShown ? 'border border-line bg-bg text-fg hover:bg-hover' : 'bg-accent text-accent-fg hover:bg-accent-hover',
          )}
          onClick={() => useUi.getState().set({ modal: { kind: 'connection' } })}
        >
          <Plus size={14} /> {t('New connection')}
        </button>
        <IconButton
          label={t('Import connections')}
          size="md"
          onClick={(e) => void openImportMenu(e.currentTarget)}
        >
          <ChevronDown size={14} />
        </IconButton>
      </div>
    </div>
  )
}

export async function shareConnections(ids?: string[]) {
  try {
    const path = await api.exportConnections(ids)
    if (path)
      toast({
        kind: 'success',
        message: t('Connections exported'),
        detail: t('Passwords and keys are not included. Colleagues import the file via New connection ▾ → From JSON file.'),
        action: { label: t('Show in folder'), run: () => void api.showItemInFolder(path) },
      })
  } catch (err) {
    toast({ kind: 'error', message: t('Export failed'), detail: errorMessage(err) })
  }
}

/** Import menu: the tools found on this computer (with their connection counts), a file, and sharing. */
export async function openImportMenu(anchor: HTMLElement) {
  const found = await api.detectImportSources().catch(() => [])
  openMenu(anchor, [
    ...(found.length
      ? found.map((s) => ({ label: t('From {app} ({n})', { app: s.label, n: s.count }), icon: <Download size={13} />, onClick: () => void importFrom(s.id, s.label) }))
      : [{ label: t('No other database tools found on this computer'), disabled: true }]),
    { label: t('From a file… (.env, docker-compose, export of DB Mastermind, pgAdmin, DataGrip, Workbench, SSMS…)'), onClick: () => void importFrom('file') },
    { label: t('From a project folder… (.env, docker-compose, Prisma)'), onClick: () => void importFromProject() },
    'separator',
    { label: t('Share all connections (without passwords)…'), icon: <Share2 size={13} />, onClick: () => void shareConnections() },
  ])
}

/**
 * The connections a project describes (a folder, a .env or a docker-compose file): with their passwords, which the
 * files hold. Nothing is connected until the connection is opened.
 */
export async function importFromProject(path?: string) {
  try {
    const r = await api.importProjectConnections(path)
    if (!r) return
    await useConnections.getState().load()
    if (!r.found) return toast({ kind: 'info', message: t('No connections found in {project}', { project: r.project }), detail: t('A project describes them in .env files (DATABASE_URL, DB_HOST…), docker-compose files (database services with a published port) or prisma/schema.prisma.') })
    toast({
      kind: 'success',
      message: r.added ? tp(r.added, { one: 'Imported {n} connection from {project}', many: 'Imported {n} connections from {project}' }, { project: r.project }) : t('The connections of {project} are already here', { project: r.project }),
      detail: r.passwords ? tp(r.passwords, { one: 'Added the saved password to {n} connection', many: 'Added saved passwords to {n} connections' }) : t('Passwords are saved encrypted. Nothing is connected until you open a connection.'),
    })
  } catch (err) {
    toast({ kind: 'error', message: t('Import failed'), detail: errorMessage(err) })
  }
}

export async function importFrom(source: ImportSourceId | 'file', label?: string) {
  try {
    const { added: n, passwords } = await api.importConnections(source)
    await useConnections.getState().load()
    const filled = passwords ? tp(passwords, { one: 'Added the saved password to {n} connection', many: 'Added saved passwords to {n} connections' }) : undefined
    toast({
      kind: n || passwords ? 'success' : 'info',
      message: n ? tp(n, { one: 'Imported {n} connection', many: 'Imported {n} connections' }) : filled ?? t('Nothing new to import'),
      detail:
        (n && filled) ||
        (n && label && !['dbeaver', 'pgpass', 'sqltools', 'beekeeper'].includes(source)
          ? t('Passwords stay in {app}, so enter them when you first connect.', { app: label })
          : undefined),
    })
  } catch (err) {
    toast({ kind: 'error', message: t('Import failed'), detail: errorMessage(err) })
  }
}
