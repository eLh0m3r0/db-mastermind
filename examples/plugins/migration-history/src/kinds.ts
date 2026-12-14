// Which tool keeps its migration history in a table, recognised by the table's columns (and, where the columns are
// too plain to tell, its usual name), and how one of its rows reads as an entry of the history.

import type { CellValue, DbmSchema, DbmTable } from '/@dbm/sdk.js'

export type KindId = 'flyway' | 'efcore' | 'rails' | 'django' | 'liquibase' | 'alembic' | 'knex' | 'prisma'

export interface Entry {
  version: string
  description?: string
  appliedAt?: string
  status: 'applied' | 'failed' | 'rolled back' | 'current'
  detail?: string
}

export interface Kind {
  id: KindId
  label: string
  /** The columns that tell this tool's table (lower case). */
  columns: string[]
  /** A name the table must have when the columns alone are too plain (a pattern of the app's `when`). */
  name?: string
  /** What is read, in this order; the newest first by `order`. */
  read: string[]
  order: string
  entry(row: Record<string, CellValue>): Entry
}

const text = (v: CellValue | undefined): string | undefined => (v === null || v === undefined ? undefined : typeof v === 'object' ? JSON.stringify(v) : String(v))
const truthy = (v: CellValue | undefined) => v === true || v === 1 || v === '1' || v === 't' || v === 'true'

export const KINDS: Kind[] = [
  {
    id: 'flyway',
    label: 'Flyway',
    columns: ['installed_rank', 'version', 'script', 'checksum', 'success'],
    read: ['installed_rank', 'version', 'description', 'script', 'installed_on', 'success'],
    order: 'installed_rank',
    entry: (r) => ({ version: text(r.version) ?? '(repeatable)', description: text(r.description), appliedAt: text(r.installed_on), status: truthy(r.success) ? 'applied' : 'failed', detail: text(r.script) }),
  },
  {
    id: 'efcore',
    label: 'EF Core',
    columns: ['migrationid', 'productversion'],
    read: ['MigrationId', 'ProductVersion'],
    order: 'MigrationId',
    entry: (r) => ({ version: text(r.migrationid) ?? '', status: 'applied', detail: text(r.productversion) && `EF Core ${text(r.productversion)}` }),
  },
  {
    id: 'liquibase',
    label: 'Liquibase',
    columns: ['id', 'author', 'filename', 'dateexecuted', 'orderexecuted'],
    read: ['id', 'author', 'filename', 'dateexecuted', 'orderexecuted', 'exectype', 'description'],
    order: 'orderexecuted',
    entry: (r) => ({
      version: text(r.id) ?? '',
      description: text(r.description),
      appliedAt: text(r.dateexecuted),
      status: text(r.exectype)?.toUpperCase() === 'FAILED' ? 'failed' : 'applied',
      detail: [text(r.filename), text(r.author)].filter(Boolean).join(' · '),
    }),
  },
  {
    id: 'prisma',
    label: 'Prisma',
    columns: ['migration_name', 'checksum', 'finished_at', 'applied_steps_count'],
    read: ['migration_name', 'started_at', 'finished_at', 'rolled_back_at', 'applied_steps_count'],
    order: 'started_at',
    entry: (r) => ({
      version: text(r.migration_name) ?? '',
      appliedAt: text(r.finished_at) ?? text(r.started_at),
      status: r.rolled_back_at !== null && r.rolled_back_at !== undefined ? 'rolled back' : r.finished_at === null ? 'failed' : 'applied',
      detail: `${text(r.applied_steps_count) ?? 0} steps`,
    }),
  },
  {
    id: 'django',
    label: 'Django',
    columns: ['app', 'name', 'applied'],
    name: 'django_migrations',
    read: ['id', 'app', 'name', 'applied'],
    order: 'id',
    entry: (r) => ({ version: text(r.name) ?? '', description: text(r.app), appliedAt: text(r.applied), status: 'applied' }),
  },
  {
    id: 'knex',
    label: 'Knex',
    columns: ['name', 'batch', 'migration_time'],
    read: ['id', 'name', 'batch', 'migration_time'],
    order: 'id',
    entry: (r) => ({ version: text(r.name) ?? '', appliedAt: text(r.migration_time), status: 'applied', detail: `batch ${text(r.batch) ?? '?'}` }),
  },
  {
    id: 'rails',
    label: 'Rails / Active Record',
    columns: ['version'],
    name: 'schema_migrations',
    read: ['version'],
    order: 'version',
    entry: (r) => ({ version: text(r.version) ?? '', status: 'applied' }),
  },
  {
    id: 'alembic',
    label: 'Alembic',
    columns: ['version_num'],
    name: 'alembic_version',
    read: ['version_num'],
    order: 'version_num',
    entry: (r) => ({ version: text(r.version_num) ?? '', status: 'current', description: 'Alembic keeps only the current revision' }),
  },
]

type SchemaTable = DbmSchema['tables'][number]

/** The tool a table belongs to; the more specific shapes are tried first (Knex's `name` column also fits Django's). */
export function recognise(table: Pick<SchemaTable, 'name' | 'columns'>): Kind | undefined {
  const have = new Set(table.columns.map((c) => c.name.toLowerCase()))
  return KINDS.find((k) => (!k.name || k.name === table.name.toLowerCase()) && k.columns.every((c) => have.has(c)))
}

export function quoteIdent(driver: string, name: string): string {
  if (driver === 'mysql' || driver === 'mariadb' || driver === 'bigquery' || driver === 'clickhouse') return '`' + name.replaceAll('`', '``') + '`'
  if (driver === 'mssql') return '[' + name.replaceAll(']', ']]') + ']'
  return '"' + name.replaceAll('"', '""') + '"'
}

/**
 * The statement that reads a history table, newest first: only the columns the table really has, spelled as it
 * spells them (EF Core's are mixed case), and the row keys of the result in lower case for `entry`.
 */
export function historySql(kind: Kind, table: Pick<SchemaTable, 'schema' | 'name' | 'columns'>, driver: string): string {
  const real = new Map(table.columns.map((c) => [c.name.toLowerCase(), c.name]))
  const q = (name: string) => quoteIdent(driver, name)
  const columns = kind.read.map((c) => real.get(c.toLowerCase())).filter((c): c is string => !!c)
  const order = real.get(kind.order.toLowerCase()) ?? columns[0]!
  const from = table.schema ? `${q(table.schema)}.${q(table.name)}` : q(table.name)
  return `SELECT ${columns.map(q).join(', ')} FROM ${from} ORDER BY ${q(order)} DESC`
}

/** A result's rows as entries. */
export function entries(kind: Kind, result: { columns: { name: string }[]; rows: CellValue[][] }): Entry[] {
  return result.rows.map((row) => kind.entry(Object.fromEntries(result.columns.map((c, i) => [c.name.toLowerCase(), row[i] ?? null]))))
}

/** The schema's tables that are a known history, with their tool. */
export function historyTables(schema: DbmSchema, only?: DbmTable[]): { table: SchemaTable; kind: Kind }[] {
  const wanted = only?.map((t) => `${t.schema ?? ''}.${t.name}`)
  return schema.tables
    .filter((t) => !wanted || wanted.includes(`${t.schema ?? ''}.${t.name}`))
    .map((table) => ({ table, kind: recognise(table) }))
    .filter((x): x is { table: SchemaTable; kind: Kind } => !!x.kind)
}
