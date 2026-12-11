import { rmSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DatabaseService, findTable } from '../src/index.js'
import { engines, setupEngine, skip, tmp } from './fixtures.js'

/**
 * One behavioural suite, run against every driver. Requires `npm run db:up`.
 * Set DBM_SKIP=mssql,mariadb to skip engines that aren't available.
 */

afterAll(() => rmSync(tmp, { recursive: true, force: true }))

for (const engine of engines) {
  describe.skipIf(skip.has(engine.id))(engine.id, () => {
    const svc = new DatabaseService()
    let config = engine.config
    const id = config.id
    const customers = { schema: engine.schema, name: 'customers' }
    const orders = { schema: engine.schema, name: 'orders' }

    beforeAll(async () => {
      config = await setupEngine(svc, engine)
    })
    afterAll(() => svc.disconnectAll())

    it('reports server info', () => {
      const info = svc.serverInfo(id)
      expect(info?.version).toMatch(/\d/)
    })

    it('introspects tables, columns, keys, indexes and comments', async () => {
      const snapshot = await svc.schema(id, true)
      expect(snapshot.schemas).toContain(engine.schema)
      const c = findTable(snapshot, customers)!
      const o = findTable(snapshot, orders)!
      expect(c.type).toBe('table')
      expect(c.columns.map((x) => x.name)).toEqual(['id', 'name', 'email', 'vip', 'created_at', 'meta'])
      expect(c.primaryKey).toEqual(['id'])
      expect(c.columns[0]!.isIdentity).toBe(true)
      expect(c.columns[0]!.isPrimaryKey).toBe(true)
      expect(c.columns[1]!.nullable).toBe(false)
      expect(c.columns[2]!.nullable).toBe(true)
      if (engine.id !== 'sqlite') {
        expect(c.comment).toBe('People who buy things')
        expect(c.columns.find((x) => x.name === 'vip')!.comment).toBe('Very important person')
      }
      expect(o.foreignKeys).toHaveLength(1)
      expect(o.foreignKeys[0]).toMatchObject({ columns: ['customer_id'], refTable: 'customers', refColumns: ['id'] })
      // DuckDB foreign keys have no referential actions.
      if (engine.id !== 'duckdb') expect(o.foreignKeys[0]!.onDelete).toBe('CASCADE')
      const idx = o.indexes.find((i) => i.name === 'orders_status_idx')!
      expect(idx.columns).toEqual(['status', 'ordered_on'])
      expect(idx.unique).toBe(false)
      expect(findTable(snapshot, { schema: engine.schema, name: 'vip_customers' })?.type).toBe('view')
    })

    it('runs multi-statement scripts and reports per-statement outcomes', async () => {
      const script = engine.id === 'mssql' ? 'SELECT 1 AS a\nGO\nSELECT 2 AS b, 3 AS c\nGO\nSELECT * FROM nope' : 'SELECT 1 AS a; SELECT 2 AS b, 3 AS c; SELECT * FROM nope'
      const outcomes = await svc.runScript(id, script, { continueOnError: true })
      expect(outcomes).toHaveLength(3)
      expect(outcomes[0]!.results![0]!.rows).toEqual([[1]])
      expect(outcomes[1]!.results![0]!.fields.map((f) => f.name)).toEqual(['b', 'c'])
      expect(outcomes[2]!.error?.message).toMatch(/nope/i)
    })

    it('truncates large results at maxRows', async () => {
      const [outcome] = await svc.runScript(id, `SELECT * FROM ${svc.qualifiedName(id, orders)}`, { maxRows: 25 })
      const result = outcome!.results![0]!
      expect(result.rows).toHaveLength(25)
      expect(result.truncated).toBe(true)
      // The connection stays usable after stopping early.
      const [again] = await svc.runScript(id, 'SELECT 42 AS answer')
      expect(again!.results![0]!.rows).toEqual([[42]])
    })

    it.runIf(engine.id === 'mssql')('a T-SQL batch cut at maxRows still runs to the end', async () => {
      const t = svc.qualifiedName(id, orders)
      await svc.runScript(id, "IF OBJECT_ID('dbo.batch_marker') IS NOT NULL DROP TABLE dbo.batch_marker; CREATE TABLE dbo.batch_marker (v int)")
      const [o] = await svc.runScript(id, `SELECT * FROM ${t}\nINSERT INTO dbo.batch_marker VALUES (1)\nSELECT COUNT(*) AS n FROM dbo.batch_marker`, { maxRows: 5 })
      expect(o!.error).toBeUndefined()
      expect(o!.results![0]!.rows).toHaveLength(5)
      expect(o!.results![0]!.truncated).toBe(true)
      expect(o!.results!.at(-1)!.rows).toEqual([[1]])
      // A transaction around a large SELECT is committed, not left open.
      await svc.runScript(id, `BEGIN TRAN\nSELECT * FROM ${t}\nINSERT INTO dbo.batch_marker VALUES (2)\nCOMMIT`, { maxRows: 5, session: 'cut' })
      const [open] = await svc.runScript(id, 'SELECT @@TRANCOUNT AS n', { session: 'cut' })
      expect(open!.results![0]!.rows).toEqual([[0]])
      await svc.releaseSession(id, 'cut')
      const [count] = await svc.runScript(id, 'SELECT COUNT(*) AS n FROM dbo.batch_marker; DROP TABLE dbo.batch_marker')
      expect(count!.results![0]!.rows).toEqual([[2]])
    })

    it('reports affected rows for DML', async () => {
      const [outcome] = await svc.runScript(id, `UPDATE ${svc.qualifiedName(id, orders)} SET status = 'paid' WHERE status = 'paid'`)
      expect(outcome!.error).toBeUndefined()
      expect(outcome!.results!.at(-1)!.affectedRows).toBe(60)
    })

    it('fetches a filtered, sorted page and counts it', async () => {
      const filter = {
        kind: 'group' as const,
        id: 'g',
        combinator: 'and' as const,
        children: [
          { kind: 'condition' as const, id: 'a', column: 'status', operator: 'eq' as const, value: 'paid' },
          { kind: 'condition' as const, id: 'b', column: 'total', operator: 'gte' as const, value: '1000' },
        ],
      }
      const page = await svc.fetchTable(id, { table: orders, filter, sort: [{ column: 'total', direction: 'desc' }], limit: 5, offset: 2 })
      expect(page.result.rows).toHaveLength(5)
      const totalIdx = page.result.fields.findIndex((f) => f.name === 'total')
      const totals = page.result.rows.map((r) => Number(r[totalIdx]))
      expect(totals).toEqual([...totals].sort((a, b) => b - a))
      expect(totals[0]).toBe(1218)
      expect(await svc.countTable(id, { table: orders, filter })).toBe(13)
    })

    it('filters with escaped LIKE patterns and unicode', async () => {
      const page = await svc.fetchTable(id, {
        table: customers,
        filter: { kind: 'condition', id: 'x', column: 'name', operator: 'contains', value: '50%_' },
        limit: 10,
      })
      expect(page.result.rows).toHaveLength(1)
      const nameIdx = page.result.fields.findIndex((f) => f.name === 'name')
      expect(page.result.rows[0]![nameIdx]).toBe('Čeněk 50%_off')
    })

    it('gives a table tab as a query that returns the same rows', async () => {
      const filter = {
        kind: 'group' as const,
        id: 'g',
        combinator: 'or' as const,
        children: [
          { kind: 'condition' as const, id: 'a', column: 'name', operator: 'contains' as const, value: '50%_' },
          {
            kind: 'group' as const,
            id: 'h',
            combinator: 'and' as const,
            children: [
              { kind: 'condition' as const, id: 'b', column: 'status', operator: 'in' as const, values: ['paid', "it's"] },
              { kind: 'condition' as const, id: 'c', column: 'total', operator: 'gte' as const, value: '1000' },
            ],
          },
        ],
      }
      const ordersFilter = { ...filter, children: [filter.children[1]!] }
      const sort = [{ column: 'id', direction: 'asc' as const }]
      for (const [table, f, columns] of [[customers, filter.children[0]!, undefined], [orders, ordersFilter, ['id', 'total']]] as const) {
        const sql = await svc.tableQuerySql(id, { table, filter: f, sort, columns: columns && [...columns] })
        expect(sql).not.toMatch(/LIMIT|FETCH NEXT|\$1|\?/)
        const page = await svc.fetchTable(id, { table, filter: f, sort, limit: 1000 })
        const [outcome] = await svc.runScript(id, sql)
        expect(outcome!.error).toBeUndefined()
        const rows = outcome!.results!.at(-1)!.rows
        const keep = columns ? columns.map((c) => page.result.fields.findIndex((x) => x.name === c)) : page.result.fields.map((_, i) => i)
        expect(rows).toEqual(page.result.rows.map((r) => keep.map((i) => r[i])))
        expect(rows.length).toBeGreaterThan(0)
      }
    })

    it('applies inserts, updates and deletes atomically', async () => {
      const affected = await svc.applyChanges(id, customers, [
        { type: 'insert', values: { name: 'Dana', email: 'dana@example.com' } },
        { type: 'update', key: { id: 2 }, values: { name: 'Bobby', vip: true } },
      ])
      expect(affected).toEqual([1, 1])
      await expect(
        svc.applyChanges(id, customers, [
          { type: 'update', key: { id: 1 }, values: { name: 'Should roll back' } },
          { type: 'insert', values: { name: 'Dup', email: 'dana@example.com' } },
        ]),
      ).rejects.toThrow()
      const [check] = await svc.runScript(id, `SELECT name FROM ${svc.qualifiedName(id, customers)} WHERE id = 1`)
      expect(check!.results![0]!.rows).toEqual([['Alice']])
      const deleted = await svc.applyChanges(id, customers, [{ type: 'delete', key: { email: 'dana@example.com' } }])
      expect(deleted).toEqual([1])
    })

    it('keeps transactions open across executions within a session', async () => {
      const t = svc.qualifiedName(id, customers)
      const begin = engine.id === 'mssql' ? 'BEGIN TRANSACTION' : 'BEGIN'
      await svc.runScript(id, begin, { session: 's1' })
      await svc.runScript(id, `UPDATE ${t} SET name = 'Temp' WHERE id = 3`, { session: 's1' })
      const [inside] = await svc.runScript(id, `SELECT name FROM ${t} WHERE id = 3`, { session: 's1' })
      expect(inside!.results![0]!.rows).toEqual([['Temp']])
      await svc.runScript(id, 'ROLLBACK', { session: 's1' })
      const [after] = await svc.runScript(id, `SELECT name FROM ${t} WHERE id = 3`, { session: 's1' })
      expect(after!.results![0]!.rows).toEqual([['Čeněk 50%_off']])
      await svc.releaseSession(id, 's1')
    })

    it.skipIf(engine.id !== 'mssql')('keeps SET options and #temp tables across batches in a session', async () => {
      const outcomes = await svc.runScript(id, 'SET LANGUAGE Czech\nGO\nCREATE TABLE #t (x int); INSERT INTO #t VALUES (7)\nGO\nSELECT @@LANGUAGE, (SELECT x FROM #t)', { session: 'temp' })
      expect(outcomes.at(-1)!.results![0]!.rows).toEqual([['čeština', 7]])
      await svc.releaseSession(id, 'temp')
    })

    it.skipIf(engine.id === 'mssql')('rolls back the transaction of a failed script', async () => {
      const t = svc.qualifiedName(id, customers)
      const outcomes = await svc.runScript(id, `BEGIN; UPDATE ${t} SET name = 'Lost' WHERE id = 3; SELECT * FROM nope;`, { session: 'rb' })
      expect(outcomes.at(-1)!.note).toMatch(/rolled back/)
      const [after] = await svc.runScript(id, `SELECT name FROM ${t} WHERE id = 3`, { session: 'rb' })
      expect(after!.error).toBeUndefined()
      expect(after!.results![0]!.rows).toEqual([['Čeněk 50%_off']])
      await svc.releaseSession(id, 'rb')
    })

    it('cancels a running query', async () => {
      const controller = new AbortController()
      const started = Date.now()
      setTimeout(() => controller.abort(), 700)
      const [outcome] = await svc.runScript(id, engine.sleep, { signal: controller.signal })
      expect(outcome!.error?.message).toMatch(/cancel/i)
      expect(Date.now() - started).toBeLessThan(10_000)
      const [again] = await svc.runScript(id, 'SELECT 1 AS ok')
      expect(again!.results![0]!.rows).toEqual([[1]])
    })

    it('orders table pages by the primary key when no sort is chosen', async () => {
      const page = await svc.fetchTable(id, { table: customers, limit: 2 })
      const ids = page.result.rows.map((r) => Number(r[page.result.fields.findIndex((f) => f.name === 'id')]))
      expect(ids).toEqual([...ids].sort((a, b) => a - b))
      expect(page.sql).toMatch(/ORDER BY/i)
    })

    it('enforces read-only connections', async () => {
      const ro = new DatabaseService()
      await ro.connect({ ...config, id: 'ro', readOnly: true })
      try {
        const [select] = await ro.runScript('ro', `SELECT count(*) FROM ${ro.qualifiedName('ro', customers)}`)
        expect(select!.error).toBeUndefined()
        const [del] = await ro.runScript('ro', `DELETE FROM ${ro.qualifiedName('ro', customers)}`)
        expect(del!.error?.message).toMatch(/read-only/i)
        await expect(ro.applyChanges('ro', customers, [{ type: 'delete', key: { id: 1 } }])).rejects.toThrow(/read-only/i)
      } finally {
        await ro.disconnectAll()
      }
    })

    it('normalizes values for transport', async () => {
      const page = await svc.fetchTable(id, { table: customers, sort: [{ column: 'id', direction: 'asc' }], limit: 1 })
      const row = page.result.rows[0]!
      const get = (name: string) => row[page.result.fields.findIndex((f) => f.name === name)]
      expect(typeof get('created_at')).toBe('string')
      expect(String(get('meta'))).toContain('gold')
      expect(() => structuredClone(page)).not.toThrow()
    })
  })
}
