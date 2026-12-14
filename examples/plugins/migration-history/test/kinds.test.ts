import assert from 'node:assert/strict'
import { test } from 'node:test'
import { entries, historySql, historyTables, KINDS, quoteIdent, recognise } from '../src/kinds.ts'

const table = (name: string, columns: string[], schema?: string) => ({
  ...(schema ? { schema } : {}),
  name,
  kind: 'table' as const,
  columns: columns.map((c) => ({ name: c, type: 'text', nullable: true, primaryKey: false })),
  indexes: [],
  foreignKeys: [],
})

// Each tool's table as the tool itself creates it.
const real = {
  flyway: table('flyway_schema_history', ['installed_rank', 'version', 'description', 'type', 'script', 'checksum', 'installed_by', 'installed_on', 'execution_time', 'success']),
  efcore: table('__EFMigrationsHistory', ['MigrationId', 'ProductVersion']),
  rails: table('schema_migrations', ['version']),
  django: table('django_migrations', ['id', 'app', 'name', 'applied']),
  liquibase: table('DATABASECHANGELOG', ['ID', 'AUTHOR', 'FILENAME', 'DATEEXECUTED', 'ORDEREXECUTED', 'EXECTYPE', 'MD5SUM', 'DESCRIPTION', 'COMMENTS', 'TAG', 'LIQUIBASE', 'CONTEXTS', 'LABELS', 'DEPLOYMENT_ID']),
  alembic: table('alembic_version', ['version_num']),
  knex: table('knex_migrations', ['id', 'name', 'batch', 'migration_time']),
  prisma: table('_prisma_migrations', ['id', 'checksum', 'finished_at', 'migration_name', 'logs', 'rolled_back_at', 'started_at', 'applied_steps_count']),
}

test('every tool’s own table is recognised as that tool, and ordinary tables are not', () => {
  for (const [id, t] of Object.entries(real)) assert.equal(recognise(t)?.id, id, t.name)
  assert.equal(recognise(table('customers', ['id', 'name', 'version'])), undefined)
  assert.equal(recognise(table('releases', ['version'])), undefined, 'a version column alone is not Rails')
  assert.equal(recognise(table('jobs', ['id', 'name', 'batch'])), undefined)
})

test('the manifest’s when holds for exactly these shapes', async () => {
  const { readFileSync } = await import('node:fs')
  const manifest = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url), 'utf8'))
  const shapes = manifest.contributes.views[0].when.tables as { name?: string; columns: string[] }[]
  assert.equal(shapes.length, KINDS.length)
  for (const kind of KINDS) {
    assert.ok(
      shapes.some((s) => s.name === kind.name && s.columns.map((c) => c.toLowerCase()).join() === kind.columns.join()),
      `${kind.id} has a shape in plugin.json`,
    )
  }
})

test('the history is read with the table’s own spelling, newest first, quoted for the engine', () => {
  assert.equal(historySql(recognise(real.efcore)!, { ...real.efcore, schema: 'public' }, 'postgres'), 'SELECT "MigrationId", "ProductVersion" FROM "public"."__EFMigrationsHistory" ORDER BY "MigrationId" DESC')
  assert.equal(historySql(recognise(real.liquibase)!, real.liquibase, 'mysql'), 'SELECT `ID`, `AUTHOR`, `FILENAME`, `DATEEXECUTED`, `ORDEREXECUTED`, `EXECTYPE`, `DESCRIPTION` FROM `DATABASECHANGELOG` ORDER BY `ORDEREXECUTED` DESC')
  assert.equal(quoteIdent('mssql', 'a]b'), '[a]]b]')
  assert.equal(quoteIdent('postgres', 'a"b'), '"a""b"')
})

test('rows read as entries: Flyway failures, Prisma roll-backs, Liquibase files', () => {
  const flyway = entries(recognise(real.flyway)!, {
    columns: ['installed_rank', 'version', 'description', 'script', 'installed_on', 'success'].map((name) => ({ name })),
    rows: [
      [2, '2', 'add orders', 'V2__add_orders.sql', '2026-02-02', 0],
      [1, null, 'views', 'R__views.sql', '2026-01-01', true],
    ],
  })
  assert.deepEqual(flyway.map((e) => [e.version, e.status, e.detail]), [['2', 'failed', 'V2__add_orders.sql'], ['(repeatable)', 'applied', 'R__views.sql']])
  const prisma = entries(recognise(real.prisma)!, {
    columns: ['migration_name', 'started_at', 'finished_at', 'rolled_back_at', 'applied_steps_count'].map((name) => ({ name })),
    rows: [
      ['20260301_b', '2026-03-01', null, '2026-03-02', 0],
      ['20260201_a', '2026-02-01', null, null, 0],
      ['20260101_init', '2026-01-01', '2026-01-01', null, 1],
    ],
  })
  assert.deepEqual(prisma.map((e) => e.status), ['rolled back', 'failed', 'applied'])
  const ef = entries(recognise(real.efcore)!, { columns: [{ name: 'MigrationId' }, { name: 'ProductVersion' }], rows: [['20260110_Initial', '9.0.1']] })
  assert.deepEqual(ef, [{ version: '20260110_Initial', status: 'applied', detail: 'EF Core 9.0.1' }])
})

test('historyTables keeps to the tables the app matched', () => {
  const schema = { tables: [real.flyway, real.efcore, table('customers', ['id'])] }
  assert.deepEqual(historyTables(schema).map((x) => x.kind.id), ['flyway', 'efcore'])
  assert.deepEqual(historyTables(schema, [{ name: '__EFMigrationsHistory' }]).map((x) => x.kind.id), ['efcore'])
})
