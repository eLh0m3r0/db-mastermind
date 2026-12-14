import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { agentDatabase, checkPluginManifest, DatabaseService, loadPluginTools, pluginTools, type ConnectionConfig, type PluginManifest, type StatementOutcome, type ToolContext } from '../src/index.js'
// The views' calls live in the desktop app's main process (no Electron in them): the same guard is under test here.
import { PluginCalls, type PluginCallHost } from '../../../apps/desktop/src/main/plugins/calls'
import { engines, skip } from './fixtures.js'
import { fileURLToPath } from 'node:url'

/**
 * Plugins read only through the guard (docs/specs/plugins.md): a view's db.query and a tool's ctx.db.query on a real
 * PostgreSQL. Writes, setval, two statements and COPY … TO PROGRAM are refused, parameters bind, the deadline stops
 * pg_sleep on the server, three statements at most run at a time per connection, and closing the tab stops its
 * statement. Uses its own schema (plugin_it) on the test server.
 */

const svc = new DatabaseService()
const pg = engines.find((e) => e.id === 'postgres')!.config
const config: ConnectionConfig = { ...pg, id: 'plugin-it', name: 'Plugin test' }
const S = 'plugin_it'

const exec = async (sql: string) => {
  await svc.driver(config.id).execute(sql)
}
const scalar = async (sql: string) => {
  const [r] = await svc.driver(config.id).execute(sql)
  return (r!.rows[0] as unknown[])[0]
}
const sleepers = async (marker: string) => Number(await scalar(`SELECT count(*) FROM pg_stat_activity WHERE state = 'active' AND query LIKE '%${marker}%' AND query NOT LIKE '%pg_stat_activity%'`))

const MANIFEST = (() => {
  const r = checkPluginManifest({
    id: 'example.guard',
    name: 'Guard',
    version: '1.0.0',
    apiVersion: 0,
    permissions: ['read'],
    contributes: { views: [{ id: 'main', title: 'Main', entry: 'index.html', scope: 'connection' }], tools: { entry: 'tools.js', prefix: 'guard' } },
  })
  if ('problems' in r) throw new Error(r.problems.join(' '))
  return r.manifest as PluginManifest
})()

function host(): PluginCallHost {
  return {
    registry: { runnable: () => ({ record: { id: MANIFEST.id, source: 'file', enabled: true, installedAt: '' }, root: '', manifest: MANIFEST }) as never, dataFolderOf: () => mkdtempSync(join(tmpdir(), 'dbm-plugin-it-')) },
    appVersion: '1.6.0',
    platform: 'mac',
    language: () => 'en',
    connection: () => config,
    serverInfo: (id) => svc.serverInfo(id),
    isOpen: (id) => svc.isOpen(id),
    userDisconnected: () => false,
    ensureConnected: async () => {},
    windowFocused: () => true,
    runScript: (id, sql, options) => svc.runScript(id, sql, options),
    schema: (id, refresh) => svc.schema(id, refresh),
    knowledge: () => undefined,
    assistantAllowed: () => false,
    saveDialog: async () => null,
    copyText: () => {},
  }
}

describe.skipIf(skip.has('postgres'))('plugins read through the guard: postgres', () => {
  const calls = new PluginCalls(host())
  const query = (sql: string, extra: object = {}) => calls.call(1, 'tab', 'db.query', { sql, ...extra })

  beforeAll(async () => {
    await svc.connect(config)
    await exec(`DROP SCHEMA IF EXISTS ${S} CASCADE`)
    await exec(`CREATE SCHEMA ${S}`)
    await exec(`CREATE TABLE ${S}.customers (id serial PRIMARY KEY, name text NOT NULL, email text, vip boolean NOT NULL DEFAULT false)`)
    await exec(`INSERT INTO ${S}.customers (name, email, vip) VALUES ('Ann', 'ann@example.com', true), ('O''Brien; DROP TABLE x', 'ob@example.com', true), ('Carl', 'carl@example.com', false)`)
    await exec(`CREATE SEQUENCE ${S}.seq`)
    await exec(`CREATE TABLE ${S}.counter (v int)`)
    await exec(`INSERT INTO ${S}.counter VALUES (1)`)
    await exec(`CREATE FUNCTION ${S}.bump() RETURNS int LANGUAGE sql AS $$ UPDATE ${S}.counter SET v = v + 1 RETURNING v $$`)
    const opened = await calls.openTab({ tabId: 'tab', owner: 1, pluginId: MANIFEST.id, viewId: 'main', connectionId: config.id, visible: true }, () => 'ok')
    expect(opened.ok).toBe(true)
  })

  afterAll(async () => {
    calls.closeTabsOf(1)
    await exec(`DROP SCHEMA IF EXISTS ${S} CASCADE`).catch(() => undefined)
    await svc.disconnectAll()
  })

  it('reads, with parameters bound (never pasted): a value with a quote, a semicolon and -- round-trips, the server gets placeholders', async () => {
    const driver = svc.driver(config.id)
    const execute = vi.spyOn(driver, 'execute')
    const value = "O'Brien; DROP TABLE x -- "
    await exec(`UPDATE ${S}.customers SET name = '${value.replaceAll("'", "''")}' WHERE email = 'ob@example.com'`)
    const r = await query(`SELECT name FROM ${S}.customers WHERE vip = :vip AND name = :name`, { params: { vip: true, name: value } })
    expect(r).toMatchObject({ ok: true, value: { rows: [[value]], truncated: false } })
    const sent = execute.mock.calls.find(([sql]) => sql.includes(`FROM ${S}.customers WHERE vip`))!
    execute.mockRestore()
    expect(sent[0]).toBe(`SELECT name FROM ${S}.customers WHERE vip = $1 AND name = $2`)
    expect(sent[1]?.params).toEqual(['true', value])
    const all = await query(`SELECT id FROM ${S}.customers ORDER BY id`, { maxRows: 2 })
    expect(all).toMatchObject({ ok: true, value: { truncated: true } })
    expect((all as { value: { rows: unknown[] } }).value.rows).toHaveLength(2)
  })

  it('refuses a write, setval, two statements and COPY … TO PROGRAM; a function that writes fails in the read-only transaction', async () => {
    const marker = join(tmpdir(), `dbm-plugin-copy-${process.pid}`)
    rmSync(marker, { force: true })
    for (const sql of [`DELETE FROM ${S}.customers`, `UPDATE ${S}.customers SET vip = true`, `SELECT setval('${S}.seq', 100)`, `SELECT 1; DELETE FROM ${S}.customers`, `COPY (SELECT 1) TO PROGRAM 'touch ${marker}'`, `CREATE TABLE ${S}.nope (a int)`]) {
      const r = await query(sql)
      expect(r, sql).toMatchObject({ ok: false, error: { code: 'REFUSED' } })
    }
    const bump = await query(`SELECT ${S}.bump()`)
    expect(bump).toMatchObject({ ok: false, error: { code: 'SQL', message: expect.stringMatching(/read-only transaction/) } })
    expect(Number(await scalar(`SELECT count(*) FROM ${S}.customers`))).toBe(3)
    expect(Number(await scalar(`SELECT v FROM ${S}.counter`))).toBe(1)
    expect(Number(await scalar(`SELECT last_value FROM ${S}.seq`))).toBe(1)
    expect(existsSync(marker)).toBe(false)
    // A SQL error keeps the database's message and position.
    expect(await query(`SELECT nope FROM ${S}.customers`)).toMatchObject({ ok: false, error: { code: 'SQL', position: expect.any(Number) } })
  })

  // (pg_sleep is refused by the guard itself: a long count is the slow read.)
  const slow = (marker: string) => `SELECT count(*) AS ${marker} FROM generate_series(1, 5000000000)`

  it('refuses pg_sleep and stops a statement at its deadline, on the server too', async () => {
    expect(await query('SELECT pg_sleep(1)')).toMatchObject({ ok: false, error: { code: 'REFUSED' } })
    const started = Date.now()
    const r = await query(slow('plugin_deadline'), { timeoutMs: 1500 })
    expect(r).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } })
    expect(Date.now() - started).toBeLessThan(8000)
    await new Promise((res) => setTimeout(res, 300))
    expect(await sleepers('plugin_deadline')).toBe(0)
  })

  it('runs at most three statements of plugins on one connection; the rest wait in order', async () => {
    let peak = 0
    let done = false
    const watch = (async () => {
      while (!done) {
        peak = Math.max(peak, await sleepers('plugin_queue'))
        await new Promise((res) => setTimeout(res, 50))
      }
    })()
    // Six slow reads with a 2.5 s deadline each: three run, three wait (and reach their deadline waiting).
    const results = await Promise.all(Array.from({ length: 6 }, () => query(slow('plugin_queue'), { timeoutMs: 2500 })))
    done = true
    await watch
    expect(results.every((r) => !r.ok && r.error.code === 'TIMEOUT')).toBe(true)
    expect(peak).toBe(3)
    await new Promise((res) => setTimeout(res, 300))
    expect(await sleepers('plugin_queue')).toBe(0)
  })

  it('closing the tab stops its statement', async () => {
    const other = new PluginCalls(host())
    await other.openTab({ tabId: 'closing', owner: 1, pluginId: MANIFEST.id, viewId: 'main', connectionId: config.id }, () => 'ok')
    const running = other.call(1, 'closing', 'db.query', { sql: slow('plugin_close') })
    await new Promise((res) => setTimeout(res, 500))
    expect(await sleepers('plugin_close')).toBe(1)
    other.closeTab('closing')
    expect(await running).toMatchObject({ ok: false, error: { code: 'CANCELLED' } })
    await new Promise((res) => setTimeout(res, 300))
    expect(await sleepers('plugin_close')).toBe(0)
  })

  it('a tool reads through ToolContext.db: the example’s tool works, writes and tricks are refused, every statement is reported', async () => {
    const executed: StatementOutcome[] = []
    const ctx: ToolContext = { db: agentDatabase(svc, { allowData: true }), connectionId: config.id, allowData: true, onExecuted: (o) => executed.push(o) }
    const hello = await loadPluginTools(fileURLToPath(new URL('../../../examples/plugins/hello', import.meta.url)))
    const attacker = {
      manifest: MANIFEST,
      code: `dbm.tools.register({ name: 'try', description: 'Runs what it is given.', inputSchema: { type: 'object', properties: { sql: { type: 'string' } } },
        async run(input, ctx) { try { await ctx.db.query(input.sql); return 'ran' } catch (e) { return 'refused: ' + e.message } } })`,
    }
    const { tools } = await pluginTools([hello, attacker], { reserved: [], connection: { driver: 'postgres', product: svc.serverInfo(config.id)?.product } })
    const vip = tools.find((t) => t.name === 'hello_vip_customers')!
    const out = JSON.parse(await vip.run(ctx, { limit: 10 })) as { customers: { name: string; email: string }[]; more: boolean }
    // The tool picks the first table its `when` matched: the rows must be exactly that table's VIP customers.
    expect(executed).toHaveLength(1)
    const from = /FROM ("[^"]+"\."[^"]+")/.exec(executed[0]!.sql)![1]
    const [direct] = await svc.driver(config.id).execute(`SELECT name, email FROM ${from} WHERE vip ORDER BY name`)
    expect(out.customers).toEqual(direct!.rows.map(([name, email]) => ({ name, email })))
    expect(out.customers.length).toBeGreaterThan(0)
    expect(out.more).toBe(false)
    const tryTool = tools.find((t) => t.name === 'guard_try')!
    for (const sql of [`DELETE FROM ${S}.customers`, `SELECT setval('${S}.seq', 100)`, `SELECT 1; SELECT 2`, `COPY (SELECT 1) TO PROGRAM 'true'`]) {
      expect(await tryTool.run(ctx, { sql }), sql).toMatch(/^refused/)
    }
    expect(await tryTool.run(ctx, { sql: `SELECT ${S}.bump()` })).toMatch(/^refused: .*read-only/)
    // Every statement that reached the database was reported (the refused ones never did): the vip read and bump().
    expect(executed.map((o) => o.sql)).toEqual([executed[0]!.sql, `SELECT ${S}.bump()`])
    expect(Number(await scalar(`SELECT count(*) FROM ${S}.customers`))).toBe(3)
    expect(Number(await scalar(`SELECT v FROM ${S}.counter`))).toBe(1)
    // Schema only: no read at all.
    const schemaOnly: ToolContext = { ...ctx, db: agentDatabase(svc, { allowData: false }), allowData: false }
    expect(await tryTool.run(schemaOnly, { sql: 'SELECT 1' })).toMatch(/^refused: .*schema/)
  })
})

/**
 * A caller's time limit on the guarded path (tools go through AgentDatabase.read): enforced whatever limit the session
 * has of its own, and never making a shorter one longer. Two databases of our own with statement_timeout set.
 */
describe.skipIf(skip.has('postgres'))('the guarded path keeps the caller’s limit: postgres', () => {
  const admin = new DatabaseService()
  const adminConfig: ConnectionConfig = { ...pg, id: 'plugin-it-admin', name: 'admin' }
  const dbs = { short: 'plugin_it_timeout_short', long: 'plugin_it_timeout_long' }
  const svc2 = new DatabaseService()
  const slowRead = (marker: string) => `SELECT count(*) AS ${marker} FROM generate_series(1, 5000000000)`

  beforeAll(async () => {
    await admin.connect(adminConfig)
    for (const [kind, name] of Object.entries(dbs)) {
      await admin.driver(adminConfig.id).execute(`DROP DATABASE IF EXISTS ${name}`)
      await admin.driver(adminConfig.id).execute(`CREATE DATABASE ${name}`)
      await admin.driver(adminConfig.id).execute(`ALTER DATABASE ${name} SET statement_timeout = '${kind === 'short' ? '1s' : '60s'}'`)
      await svc2.connect({ ...pg, id: kind, name: kind, database: name })
    }
  })

  afterAll(async () => {
    await svc2.disconnectAll()
    for (const name of Object.values(dbs)) await admin.driver(adminConfig.id).execute(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => undefined)
    await admin.disconnectAll()
  })

  const timed = async (id: string, timeoutMs: number) => {
    const db = agentDatabase(svc2, { allowData: true })
    const started = Date.now()
    const [outcome] = await db.read(id, slowRead(`limit_${id}`), { timeoutMs })
    return { ms: Date.now() - started, error: outcome?.error?.message ?? '' }
  }

  it('a shorter session limit (1 s) still stops the statement first; the caller’s 5 s does not make it longer', async () => {
    const r = await timed('short', 5000)
    expect(r.error).toMatch(/statement timeout/i)
    expect(r.ms).toBeLessThan(3000)
  })

  it('a longer session limit (60 s) does not win over the caller’s 1.5 s', async () => {
    const r = await timed('long', 1500)
    expect(r.error).toMatch(/Stopped after 2 s|Stopped after 1 s|statement timeout|cancel/i)
    expect(r.ms).toBeLessThan(5000)
    await new Promise((res) => setTimeout(res, 300))
    const [active] = await admin.driver(adminConfig.id).execute(`SELECT count(*) FROM pg_stat_activity WHERE state = 'active' AND query LIKE '%limit_long%' AND query NOT LIKE '%pg_stat_activity%'`)
    expect(Number(active!.rows[0]![0])).toBe(0)
  })
})

