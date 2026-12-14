import { Puzzle } from 'lucide-react'
import type { CellValue, TableInfo } from '@dbmastermind/core/browser'
import type { MenuItem } from '@/components/ui/ContextMenu'
import { connectionEntries, openEntry, tableEntries, type PluginEntry } from './plugins'

const items = (connectionId: string, entries: PluginEntry[]): MenuItem[] =>
  entries.length ? ['separator', ...entries.map((e) => ({ label: e.title, icon: <Puzzle size={13} />, onClick: () => void openEntry(connectionId, e) }))] : []

/** A connection's menu: the views and actions of plugins whose `when` holds there (nothing when none does). */
export const connectionPluginItems = (connectionId: string) => items(connectionId, connectionEntries(connectionId))

/** A table's menu (in the tree and on a table tab). */
export const tablePluginItems = (connectionId: string, table: TableInfo | undefined) => items(connectionId, tableEntries(connectionId, table))

/** A row's menu in the grid: row actions, the row's values as the grid has them. */
export const rowPluginItems = (connectionId: string, table: TableInfo | undefined, row: Record<string, CellValue>) => items(connectionId, tableEntries(connectionId, table, row))
