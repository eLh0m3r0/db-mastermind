import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDriver, DatabaseService, type DatabaseDriver } from '../src/index.js'
import { engines, skip } from './fixtures.js'

/**
 * PostgreSQL editor tabs each keep a connection. They used to come from the 6-client pool, so the seventh tab and
 * every grid / explorer / cancel after it timed out. Requires `npm run db:up`.
 */
const pg = engines.find((e) => e.id === 'postgres')!
const db = new DatabaseService()
const id = 'pg-sessions'
const tabs = Array.from({ length: 9 }, (_, i) => `tab-${i}`)

describe.skipIf(skip.has('postgres'))('PostgreSQL sessions', () => {
  beforeAll(async () => {
    await db.connect({ ...pg.config, id })
  })
  afterAll(async () => {
    await db.runScript(id, 'DROP TYPE IF EXISTS dbm_mood_later').catch(() => {})
    await db.disconnect(id).catch(() => {})
  })

  it('nine tabs with open transactions leave the pool free', async () => {
    for (const session of tabs) {
      const [o] = await db.runScript(id, 'BEGIN; SELECT 1', { session })
      expect(o?.error).toBeUndefined()
    }
    const pids = new Set<string>()
    for (const session of tabs) pids.add(String((await db.runScript(id, 'SELECT pg_backend_pid()', { session }))[0]!.results![0]!.rows[0]![0]))
    expect(pids.size).toBe(tabs.length)
    // Work that doesn't belong to a tab still runs at once.
    const t = Date.now()
    const [plain] = await db.runScript(id, 'SELECT 42')
    expect(plain?.results?.[0]?.rows).toEqual([[42]])
    expect(Date.now() - t).toBeLessThan(3000)
    // A cancel reaches a tab's statement while all of that is open.
    const controller = new AbortController()
    const started = Date.now()
    const running = db.runScript(id, 'SELECT pg_sleep(20)', { session: tabs[0], signal: controller.signal })
    await new Promise((r) => setTimeout(r, 300))
    controller.abort()
    const [cancelled] = await running
    expect(cancelled?.error).toBeDefined()
    expect(Date.now() - started).toBeLessThan(5000)
    for (const session of tabs) await db.releaseSession(id, session)
  }, 30_000)

  it('NOTICE / RAISE messages reach the outcome, also when the statement then fails', async () => {
    const [ok, failed, quiet] = await db.runScript(
      id,
      `DO $$BEGIN RAISE NOTICE 'hello %', 42; RAISE WARNING 'careful' USING HINT = 'look here'; END$$;
       DO $$BEGIN RAISE NOTICE 'before'; RAISE EXCEPTION 'boom'; END$$;
       SELECT 1`,
      { continueOnError: true, session: 'notice-tab' },
    )
    expect(ok?.messages).toEqual(['NOTICE: hello 42', 'WARNING: careful\nHINT: look here'])
    expect(failed?.error?.message).toMatch(/boom/)
    expect(failed?.messages).toEqual(['NOTICE: before'])
    expect(quiet?.messages).toBeUndefined()
    // Server notices of DDL, as psql shows them.
    const [skip] = await db.runScript(id, 'DROP TABLE IF EXISTS dbm_no_such_table')
    expect(skip?.messages?.[0]).toMatch(/^NOTICE: .*does not exist, skipping/)
    await db.releaseSession(id, 'notice-tab')
  })

  it("the connection's default schema and statement timeout apply to tabs and the pool", async () => {
    const other = 'pg-search-path'
    await db.connect({ ...pg.config, id: other, options: { searchPath: 'shop, public', statementTimeout: 500 } })
    try {
      const [tab] = await db.runScript(other, 'SELECT current_schema(), count(*) > 0 FROM customers', { session: 'sp-tab' })
      expect(tab?.error).toBeUndefined()
      expect(tab?.results?.[0]?.rows[0]).toEqual(['shop', true])
      expect((await db.schema(other, true)).defaultSchema).toBe('shop')
      const [slow] = await db.runScript(other, 'SELECT pg_sleep(3)')
      expect(slow?.error?.message).toMatch(/statement timeout/)
      await db.releaseSession(other, 'sp-tab')
    } finally {
      await db.disconnect(other)
    }
  })

  it("an extension's functions are in the snapshot for the editor, marked so the explorer leaves them out", async () => {
    const out = await db.runScript(id, 'DROP SCHEMA IF EXISTS dbm_ext CASCADE; CREATE SCHEMA dbm_ext; CREATE EXTENSION "uuid-ossp" SCHEMA dbm_ext')
    expect(out.filter((o) => o.error).map((o) => o.error?.message)).toEqual([])
    try {
      const snapshot = await db.schema(id, true)
      const fn = snapshot.routines.find((r) => r.schema === 'dbm_ext' && r.name === 'uuid_generate_v4')
      expect(fn).toMatchObject({ kind: 'function', editorOnly: true, returnType: 'uuid' })
    } finally {
      await db.runScript(id, 'DROP SCHEMA dbm_ext CASCADE')
    }
  })

  it('psql commands and COPY FROM STDIN are explained; LISTEN shows notifications with the next statement', async () => {
    const out = await db.runScript(id, '\\d shop.customers\nSELECT 1;\nCOPY shop.customers (id) FROM stdin;\n99\n\\.\nSELECT 2', { continueOnError: true })
    expect(out.map((o) => o.error?.message ?? 'ok')).toEqual([
      expect.stringMatching(/^\\d is a psql command, not SQL/),
      'ok',
      expect.stringMatching(/^COPY … FROM STDIN needs psql/),
      'ok',
    ])
    await db.runScript(id, 'LISTEN dbm_channel', { session: 'listen-tab' })
    await db.runScript(id, "NOTIFY dbm_channel, 'hello'")
    await new Promise((r) => setTimeout(r, 200))
    const [next] = await db.runScript(id, 'SELECT 1', { session: 'listen-tab' })
    expect(next?.messages?.[0]).toMatch(/^Asynchronous notification "dbm_channel" with payload "hello" received from server process with PID \d+\.$/)
    const [again] = await db.runScript(id, 'SELECT 1', { session: 'listen-tab' })
    expect(again?.messages).toBeUndefined()
    await db.releaseSession(id, 'listen-tab')
  })

  it('short-lived sessions (guarded reads, scripts) leave no error listener behind on the pool’s clients', async () => {
    // The driver itself, to look at its pool: pg.Pool keeps its clients in _clients.
    let driver: DatabaseDriver | undefined
    const own = new DatabaseService((config) => (driver = createDriver(config)))
    const ownId = 'pg-listeners'
    const warnings: Error[] = []
    const onWarning = (w: Error) => void (w.name === 'MaxListenersExceededWarning' && warnings.push(w))
    const crashes: unknown[] = []
    const onCrash = (err: unknown) => void crashes.push(err)
    process.on('warning', onWarning)
    process.on('uncaughtException', onCrash)
    type Client = { listenerCount(event: string): number; processID: number }
    const clients = () => ((driver as unknown as { pool: { _clients: Client[] } }).pool._clients ?? [])
    const most = () => Math.max(0, ...clients().map((c) => c.listenerCount('error')))
    try {
      await own.connect({ ...pg.config, id: ownId })
      const [first] = await own.runScript(ownId, 'SELECT 1', { readOnly: true })
      expect(first?.error).toBeUndefined()
      const baseline = most()
      expect(baseline).toBeGreaterThan(0)
      // Every plugin query, AI tool call and dashboard tile is a guarded read (a readonly- session on a pool client).
      for (let i = 0; i < 40; i++) expect((await own.runScript(ownId, `SELECT ${i}`, { readOnly: true }))[0]?.error).toBeUndefined()
      // A script without a session runs on a script- session borrowed from the pool.
      for (let i = 0; i < 40; i++) expect((await own.runScript(ownId, `SELECT ${i}; SELECT ${i + 1}`)).every((o) => !o.error)).toBe(true)
      expect(most()).toBe(baseline)

      // A short-lived session whose connection the server kills: no crash, and its listener goes with it.
      const session = 'copy-killed'
      const pid = String((await own.runScript(ownId, 'SELECT pg_backend_pid()', { session }))[0]!.results![0]!.rows[0]![0])
      const victim = clients().find((c) => String(c.processID) === pid)!
      // Checked out: the pool's idle listener is off, checkout()'s own and the session's are on.
      expect(victim.listenerCount('error')).toBe(baseline)
      expect((await db.runScript(id, `SELECT pg_terminate_backend(${Number(pid)})`))[0]?.error).toBeUndefined()
      await new Promise((r) => setTimeout(r, 1000))
      // Released as dead: the pool put its idle listener back, the session's is gone, checkout()'s stays.
      expect(victim.listenerCount('error')).toBe(baseline)
      expect(clients()).not.toContain(victim)
      expect((await own.runScript(ownId, 'SELECT 1', { session }))[0]?.error).toBeUndefined()
      await own.releaseSession(ownId, session)
      expect(most()).toBe(baseline)
      expect(crashes).toEqual([])
      expect(warnings.map((w) => w.message)).toEqual([])
    } finally {
      process.off('warning', onWarning)
      process.off('uncaughtException', onCrash)
      await own.disconnect(ownId).catch(() => {})
    }
  }, 60_000)

  it('a type created after connecting has its name in results', async () => {
    await db.runScript(id, "DROP TYPE IF EXISTS dbm_mood_later; CREATE TYPE dbm_mood_later AS ENUM ('ok', 'meh')")
    const [o] = await db.runScript(id, "SELECT 'ok'::dbm_mood_later AS mood")
    expect(o?.results?.[0]?.fields[0]?.dataType).toBe('dbm_mood_later')
  })
})
