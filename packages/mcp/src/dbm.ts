import { createWriteStream, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  buildDataDictionary,
  checkPlugin,
  packPluginFolder,
  type PluginWhen,
  cellToText,
  checkModel,
  CODE_FORMATS,
  codeFormatsFor,
  compareSchemas,
  exportCode,
  DatabaseService,
  describeError,
  findChangedChecks,
  generateMigration,
  getDialect,
  isReadOnlyScript,
  migrationScript,
  parseDbml,
  splitStatements,
  type CellValue,
  type CodeDatabase,
  type CodeFormat,
  type ConnectionConfig,
  type ResultField,
} from '@dbmastermind/core'
import { allowFiles, connectionFromUrl, connectionsFromFile } from './connection-args.js'

export const DBM_HELP = `dbm: DB Mastermind on the command line (scripts, CI)

Usage:
  dbm query      --url <url> "SELECT …" [--format csv|tsv|json|jsonl|markdown] [--out file] [--allow-writes]
  dbm query      --url <url> --file script.sql …
  dbm dictionary --url <url> [--format html|markdown] [--schema s] [--out file]
  dbm check      model.dbml [--strict]
  dbm diff       model.dbml --url <url> [--out migration.sql] [--drop-extra] [--allow-writes]
  dbm export     model.dbml --format prisma|drizzle|sqlalchemy|typescript [--database mysql] [--out file]
  dbm export     --url <url> --format prisma|drizzle|sqlalchemy|typescript [--schema s] [--out file]
  dbm plugin check <folder or .dbmplugin>
  dbm plugin pack  <folder> [--out file.dbmplugin]

Connections:
  --url <url>          postgres://…, mysql://…, sqlserver://…, sqlite:///path, JDBC or ADO.NET; \${ENV_VAR} is expanded
                       (in single quotes, so the shell doesn't put the password into the command line)
  --config <file>      JSON array of connections; pick one with --connection <name>
  --allow-files <path> DuckDB: a file or folder query may read without --allow-writes (repeatable; "files" in
                       --config). Without it only the database file is readable.

Exit codes:
  0  done (diff: the database matches the model; check: no problems)
  1  error (check: problems found)
  2  diff: the database differs from the model (the migration is printed)

plugin check reads a plugin as the app installs it (every check of a package) and lists what it contributes and
the AI tools its tools file registers (run in the same sandbox as in the app). plugin pack makes a .dbmplugin of a
folder (default name <id>-<version>.dbmplugin) and reads it back before writing it. A plugin whose minAppVersion is
newer than this dbm gets a note, not a problem: check passes and pack packs it (only loading it in an older app or
dbmastermind-mcp --plugin refuses it).

export writes code for the model's tables: a Prisma schema, a Drizzle schema, SQLAlchemy models or TypeScript
types. The database is the connection's, or for a .dbml file the one its Project block names (database_type),
else --database, else PostgreSQL.

Read-only unless --allow-writes. query then runs its SQL as SQL nobody confirmed, like an AI agent's: reads only
(SELECT, WITH, VALUES, SHOW, EXPLAIN, DESCRIBE; SQL Server batches whose plan only reads), no session statements
(SET, USE), no functions with effects outside the data (server files, locks, other sessions, the network), inside a
read-only transaction that is always rolled back. One SELECT of any size is streamed; the first rows must come
within 60 s. --allow-writes runs the SQL as written.
diff never changes the database. To compare the conditions of checks that keep their name, it needs a writable
connection (--allow-writes): it puts them on a temporary table, which a read-only connection may not create.
`

export interface DbmIo {
  /** May return a promise that settles when the output can take more (pipes and slow disks: backpressure). */
  stdout: (text: string) => void | Promise<void>
  stderr: (text: string) => void
}

interface Options {
  command: string
  positional: string[]
  url?: string
  config?: string
  connection?: string
  format?: string
  out?: string
  file?: string
  schemas: string[]
  /** --allow-files, for the connection (DuckDB). */
  files: string[]
  database?: string
  allowWrites: boolean
  strict: boolean
  dropExtra: boolean
}

function parse(argv: string[]): Options {
  const [command = '', ...rest] = argv
  const o: Options = { command, positional: [], schemas: [], files: [], allowWrites: false, strict: false, dropExtra: false }
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!
    const next = () => {
      const v = rest[++i]
      if (v === undefined) throw new Error(`${arg} needs a value`)
      return v
    }
    switch (arg) {
      case '--url':
        o.url = next()
        break
      case '--config':
        o.config = next()
        break
      case '--allow-files':
        o.files.push(next())
        break
      case '--connection':
        o.connection = next()
        break
      case '--format':
        o.format = next()
        break
      case '--out':
      case '-o':
        o.out = next()
        break
      case '--file':
      case '-f':
        o.file = next()
        break
      case '--schema':
        o.schemas.push(next())
        break
      case '--database':
        o.database = next()
        break
      case '--allow-writes':
        o.allowWrites = true
        break
      case '--strict':
        o.strict = true
        break
      case '--drop-extra':
        o.dropExtra = true
        break
      default:
        if (arg.startsWith('-') && arg !== '-') throw new Error(`Unknown option ${arg}`)
        o.positional.push(arg)
    }
  }
  return o
}

function pickConnection(o: Options): ConnectionConfig {
  const list = o.url ? [connectionFromUrl(o.url, 'c1')] : o.config ? connectionsFromFile(o.config) : []
  if (!list.length) throw new Error('Give a connection: --url <url> or --config <file>')
  const config = o.connection ? list.find((c) => c.name === o.connection || c.id === o.connection) : list.length === 1 ? list[0] : undefined
  if (!config) throw new Error(o.connection ? `No connection named ${o.connection}` : 'The config has several connections: pick one with --connection <name>')
  for (const f of o.files) allowFiles(config, f)
  // Writes only when asked; read-only is enforced by the database where it can (session settings).
  return { ...config, readOnly: o.allowWrites ? config.readOnly : true }
}

/** Rows as text in a file format, written as they come (no memory limit). */
export function formatter(format: string): { head(fields: ResultField[]): string; row(fields: ResultField[], row: CellValue[], first: boolean): string; tail(): string } {
  const plain = (v: CellValue) => (v === null || v === undefined ? '' : cellToText(v))
  const json = (v: CellValue): unknown => (v === null || typeof v === 'number' || typeof v === 'boolean' ? v : cellToText(v))
  const object = (fields: ResultField[], row: CellValue[]) => Object.fromEntries(fields.map((f, i) => [f.name, json(row[i] ?? null)]))
  switch (format) {
    case 'csv': {
      const cell = (s: string) => (/[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s)
      return { head: (f) => `${f.map((x) => cell(x.name)).join(',')}\n`, row: (_f, r) => `${r.map((v) => cell(plain(v))).join(',')}\n`, tail: () => '' }
    }
    case 'tsv': {
      const cell = (s: string) => s.replace(/[\t\r\n]+/g, ' ')
      return { head: (f) => `${f.map((x) => cell(x.name)).join('\t')}\n`, row: (_f, r) => `${r.map((v) => cell(plain(v))).join('\t')}\n`, tail: () => '' }
    }
    case 'json':
      return { head: () => '[', row: (f, r, first) => `${first ? '\n' : ',\n'}  ${JSON.stringify(object(f, r))}`, tail: () => '\n]\n' }
    case 'jsonl':
      return { head: () => '', row: (f, r) => `${JSON.stringify(object(f, r))}\n`, tail: () => '' }
    case 'markdown': {
      const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ')
      return { head: (f) => `| ${f.map((x) => cell(x.name)).join(' | ')} |\n|${f.map(() => ' --- |').join('')}\n`, row: (_f, r) => `| ${r.map((v) => cell(plain(v))).join(' | ')} |\n`, tail: () => '' }
    }
    default:
      throw new Error(`Unknown format ${format}: csv, tsv, json, jsonl or markdown`)
  }
}

/**
 * Writes to --out (a file) or the given io, waiting whenever the output is behind (rows are fetched no faster than
 * they are written). A failing file (no folder, no permission, disk full) is reported, never an unhandled event.
 */
function output(o: Options, io: DbmIo) {
  if (!o.out) return { write: async (text: string) => void (await io.stdout(text)), close: async () => {} }
  const stream = createWriteStream(o.out, 'utf8')
  let failure: Error | undefined
  stream.on('error', (err) => (failure ??= err))
  const check = () => {
    if (failure) throw new Error(`Could not write ${o.out}: ${failure.message}`)
  }
  return {
    write: async (text: string) => {
      check()
      if (!stream.write(text)) {
        await new Promise<void>((resolve) => {
          const done = () => {
            stream.off('drain', done)
            stream.off('error', done)
            resolve()
          }
          stream.on('drain', done)
          stream.on('error', done)
        })
      }
      check()
    },
    close: async () => {
      if (!failure) await new Promise<void>((resolve) => stream.end(() => resolve()))
      check()
    },
  }
}

async function query(o: Options, db: DatabaseService, io: DbmIo): Promise<number> {
  const config = pickConnection(o)
  const sql = o.file ? readFileSync(o.file, 'utf8') : o.positional.join(' ')
  if (!sql.trim()) throw new Error('Give the SQL as an argument or with --file')
  const fmt = formatter(o.format ?? 'csv')
  await db.connect(config)
  const out = output(o, io)
  try {
    const statements = splitStatements(sql, config.driver).filter((s) => s.text)
    // Scripts and CI are not a person at a keyboard: without --allow-writes the SQL takes the guarded path's
    // strictest profile (runScript readOnly: true). With it, one read is streamed, any size; anything else runs as a
    // script; the last result set is written.
    // Without it, one read streams through the guard (any size as well).
    if (statements.length === 1 && (!o.allowWrites || isReadOnlyScript(statements[0]!.text, config.driver))) {
      let first = true
      let headed = false
      let n = 0
      for await (const batch of db.streamQuery(config.id, statements[0]!.text, o.allowWrites ? {} : { readOnly: true })) {
        if (!headed) {
          await out.write(fmt.head(batch.fields))
          headed = true
        }
        for (const row of batch.rows) {
          await out.write(fmt.row(batch.fields, row, first))
          first = false
          n++
        }
      }
      if (headed) await out.write(fmt.tail())
      io.stderr(`${n} row${n === 1 ? '' : 's'}\n`)
      return 0
    }
    const outcomes = await db.runScript(config.id, sql, o.allowWrites ? {} : { readOnly: true })
    const failed = outcomes.find((x) => x.error)
    if (failed) throw new Error(`${failed.error!.message}\n  in: ${failed.sql.slice(0, 200)}`)
    const last = outcomes.flatMap((x) => x.results ?? []).filter((r) => r.fields.length).at(-1)
    if (last) {
      await out.write(fmt.head(last.fields))
      for (const [i, row] of last.rows.entries()) await out.write(fmt.row(last.fields, row, i === 0))
      await out.write(fmt.tail())
    }
    const affected = outcomes.reduce((sum, x) => sum + (x.results ?? []).reduce((s, r) => s + (r.affectedRows ?? 0), 0), 0)
    // (One read reports its rows, as a streamed one does.)
    if (outcomes.length === 1 && last && !affected) io.stderr(`${last.rows.length} row${last.rows.length === 1 ? '' : 's'}\n`)
    else io.stderr(`${outcomes.length} statement${outcomes.length === 1 ? '' : 's'}${affected ? `, ${affected} rows changed` : ''}\n`)
    return 0
  } finally {
    await out.close()
  }
}

async function dictionary(o: Options, db: DatabaseService, io: DbmIo): Promise<number> {
  const config = pickConnection(o)
  const format = (o.format ?? 'html') as 'html' | 'markdown'
  if (format !== 'html' && format !== 'markdown') throw new Error('--format is html or markdown')
  const info = await db.connect(config)
  const snapshot = await db.schema(config.id)
  const text = buildDataDictionary(snapshot, { format, title: snapshot.database ?? config.name, subtitle: `${info.product} ${info.version}`, schemas: o.schemas.length ? o.schemas : undefined })
  if (o.out) writeFileSync(o.out, text, 'utf8')
  else await io.stdout(text)
  io.stderr(`${snapshot.tables.length} tables${o.out ? ` → ${o.out}` : ''}\n`)
  return 0
}

function readModel(path: string | undefined, defaultSchema?: string, driver?: string) {
  if (!path) throw new Error('Give the model file (.dbml)')
  const model = parseDbml(readFileSync(path, 'utf8'), { defaultSchema, enumType: driver === 'mssql' ? 'nvarchar(50)' : driver === 'oracle' ? 'VARCHAR2(50)' : 'varchar(50)' })
  if (model.errors.length) throw new Error(model.errors.map((e) => `${path}:${e.line}: ${e.message}`).join('\n'))
  return model
}

function check(o: Options, io: DbmIo): number {
  const model = readModel(o.positional[0])
  const issues = checkModel(model.tables)
  const counted = issues.filter((i) => o.strict || i.severity === 'warning')
  for (const i of issues) io.stdout(`${i.severity}: ${i.schema ? `${i.schema}.` : ''}${i.table}${i.column ? `.${i.column}` : ''}: ${i.kind.replace(/_/g, ' ')}${i.detail ? ` (${i.detail})` : ''}\n`)
  io.stderr(`${model.tables.length} tables, ${issues.length} findings\n`)
  return counted.length ? 1 : 0
}

async function diff(o: Options, db: DatabaseService, io: DbmIo): Promise<number> {
  // Writable only when asked: the check probe makes a temporary table (diff itself writes nothing).
  const config = pickConnection(o)
  await db.connect(config)
  const live = await db.schema(config.id, true)
  const model = readModel(o.positional[0], live.defaultSchema, config.driver)
  // A check whose condition the database can't compare (no probe on this engine or connection) may still differ.
  let uncompared = 0
  const checkChanged = await findChangedChecks(model.tables, live.tables, async (items) => {
    const answers = await db.canonicalChecks(config.id, items)
    uncompared = answers.filter((a) => a === null).length
    return answers
  }).catch(() => undefined)
  const conditions = `${uncompared} check condition${uncompared === 1 ? '' : 's'} with the same name in both`
  const where = config.readOnly ? 'on a read-only connection (--allow-writes lets diff compare them)' : 'on this database'
  const note = uncompared ? `(${conditions} could not be compared ${where}.)\n` : ''
  const changes = compareSchemas(model.tables, live.tables, { keepExtra: !o.dropExtra, model: true, checkChanged, driver: config.driver })
  if (!changes.length) {
    io.stderr(uncompared ? `No differences were found, but ${conditions} could not be compared ${where}.\n` : 'The database matches the model.\n')
    return 0
  }
  const dialect = getDialect(config.driver)
  const script = migrationScript(generateMigration(changes, dialect, live.tables), dialect)
  if (o.out) writeFileSync(o.out, script, 'utf8')
  else await io.stdout(script)
  io.stderr(`${changes.length} change${changes.length === 1 ? '' : 's'} to make the database match the model${o.out ? ` → ${o.out}` : ''}\n${note}`)
  return 2
}

const DBML_DATABASES: [RegExp, CodeDatabase][] = [
  [/^postgres/i, 'postgres'],
  [/^cockroach/i, 'cockroachdb'],
  [/^mysql/i, 'mysql'],
  [/^maria/i, 'mariadb'],
  [/^(sql ?server|mssql|t-?sql|transactsql)/i, 'mssql'],
  [/^sqlite/i, 'sqlite'],
  [/^oracle/i, 'oracle'],
  [/^duckdb/i, 'duckdb'],
  [/^clickhouse/i, 'clickhouse'],
  [/^bigquery/i, 'bigquery'],
  [/^trino/i, 'trino'],
]
const codeDatabase = (name: string) => DBML_DATABASES.find(([re]) => re.test(name.trim()))?.[1]

async function exportModel(o: Options, db: DatabaseService, io: DbmIo): Promise<number> {
  const format = o.format as CodeFormat
  if (!CODE_FORMATS.some((f) => f.id === format)) throw new Error(`--format is one of ${CODE_FORMATS.map((f) => f.id).join(', ')}`)
  let tables
  let enums: Record<string, string[]> = {}
  let database: CodeDatabase | undefined = o.database ? codeDatabase(o.database) : undefined
  if (o.database && !database) throw new Error(`Unknown database ${o.database}`)
  let defaultSchema: string | undefined
  if (o.url || o.config) {
    const config = pickConnection(o)
    const info = await db.connect(config)
    const snapshot = await db.schema(config.id)
    tables = snapshot.tables.filter((t) => !o.schemas.length || o.schemas.includes(t.schema ?? ''))
    defaultSchema = snapshot.defaultSchema
    enums = Object.fromEntries((snapshot.objects ?? []).filter((x) => x.kind === 'type' && x.detail === 'enum').map((x) => [x.schema && x.schema !== snapshot.defaultSchema ? `${x.schema}.${x.name}` : x.name, x.labels ?? []]))
    database ??= info.product === 'CockroachDB' ? 'cockroachdb' : config.driver
  } else {
    const path = o.positional[0]
    if (!path) throw new Error('Give the model file (.dbml) or a connection (--url)')
    // Enums stay enums: the code has types for them.
    const model = parseDbml(readFileSync(path, 'utf8'))
    if (model.errors.length) throw new Error(model.errors.map((e) => `${path}:${e.line}: ${e.message}`).join('\n'))
    tables = model.tables
    enums = model.enums
    // DBML says its database in the Project block: database_type: 'PostgreSQL'.
    const declared = model.extras.map((x) => /database_type\s*:\s*['"]([^'"]+)['"]/i.exec(x)?.[1]).find(Boolean)
    database ??= declared ? codeDatabase(declared) : undefined
  }
  database ??= 'postgres'
  if (!codeFormatsFor(database).includes(format)) throw new Error(`${CODE_FORMATS.find((f) => f.id === format)!.label} is not made for ${database}: ${codeFormatsFor(database).join(', ')} are`)
  const code = exportCode(format, tables, { database, enums, defaultSchema })
  if (o.out) writeFileSync(o.out, code, 'utf8')
  else await io.stdout(code)
  io.stderr(`${tables.filter((t) => t.type === 'table').length} tables as ${CODE_FORMATS.find((f) => f.id === format)!.label} for ${database}${o.out ? ` → ${o.out}` : ''}\n`)
  return 0
}

/** dbm's own version (the package's), which `minAppVersion` is compared with. */
export function dbmVersion(): string | undefined {
  try {
    return (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: string }).version
  } catch {
    return undefined
  }
}

async function plugin(o: Options, io: DbmIo): Promise<number> {
  const [sub, path] = o.positional
  if (!path || (sub !== 'check' && sub !== 'pack')) throw new Error('Usage: dbm plugin check <folder or .dbmplugin> | dbm plugin pack <folder> [--out file]')
  if (sub === 'pack') {
    // (A plugin for a newer app is packed: its author may build for the next release. Only loading refuses it.)
    const { bytes, manifest, sha256, notes } = await packPluginFolder(path, { appVersion: dbmVersion() })
    const target = o.out ?? `${manifest.id}-${manifest.version}.dbmplugin`
    writeFileSync(target, bytes)
    io.stderr(`${manifest.name} ${manifest.version} → ${resolve(target)} (${(bytes.length / 1024).toFixed(1)} KB)\nsha256 ${sha256}\n${notes.map((n) => `Note: ${n}\n`).join('')}`)
    return 0
  }
  const r = await checkPlugin(path, { appVersion: dbmVersion() })
  const lines: string[] = []
  if (r.manifest) {
    const m = r.manifest
    lines.push(`${m.name} ${m.version} (${m.id}), API version ${m.apiVersion}`)
    lines.push(`Permissions: ${m.permissions.length ? m.permissions.join(', ') : 'none'}`)
    lines.push(`${r.files} files, ${Math.round(r.bytes / 1024)} KB${r.sha256 ? `, sha256 ${r.sha256}` : ''}`)
    const when = (w: PluginWhen | undefined) => {
      if (!w) return ''
      const parts = [w.drivers && `drivers ${w.drivers.join(', ')}`, w.products && `products ${w.products.join(', ')}`, w.tables && `${w.tables.length === 1 ? 'a table' : `one of ${w.tables.length} table shapes`} (${w.tables.map((t) => t.name ?? t.columns.join('+')).join('; ')})`]
      return ` when ${parts.filter(Boolean).join(', ')}`
    }
    for (const v of m.contributes.views) lines.push(`View ${v.id}: "${v.title}" (${v.scope}) → ${v.entry}${when(v.when)}`)
    for (const a of m.contributes.actions) lines.push(`Action ${a.id}: "${a.title}" on ${a.on} → view ${a.view}${when(a.when)}`)
    for (const t of r.tools) lines.push(`AI tool ${t.name}: ${t.description}`)
  }
  for (const p of r.problems) lines.push(`Problem: ${p}`)
  for (const w of r.warnings) lines.push(`Warning: ${w}`)
  for (const n of r.notes) lines.push(`Note: ${n}`)
  lines.push(r.ok ? 'OK' : r.problems.length ? 'The plugin can’t be installed.' : 'The plugin installs, with the warnings above.')
  await io.stdout(`${lines.join('\n')}\n`)
  return r.ok ? 0 : 1
}

/** Runs one dbm command; returns the exit code. Never throws: errors go to stderr with exit code 1. */
export async function runDbm(argv: string[], io: DbmIo, db = new DatabaseService()): Promise<number> {
  try {
    const o = parse(argv)
    switch (o.command) {
      case 'query':
        return await query(o, db, io)
      case 'dictionary':
        return await dictionary(o, db, io)
      case 'check':
        return check(o, io)
      case 'diff':
        return await diff(o, db, io)
      case 'export':
        return await exportModel(o, db, io)
      case 'plugin':
        return await plugin(o, io)
      case '':
      case 'help':
      case '-h':
      case '--help':
        io.stdout(DBM_HELP)
        return o.command ? 0 : 1
      default:
        throw new Error(`Unknown command ${o.command}. Commands: query, dictionary, check, diff, export, plugin`)
    }
  } catch (err) {
    io.stderr(`dbm: ${describeError(err).message}\n`)
    return 1
  } finally {
    await db.disconnectAll().catch(() => {})
  }
}
