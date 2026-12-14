import { describe, expect, it } from 'vitest'
import { callSandboxTool, connectionFailure, ConnectionLostError, HostKeyMismatchError, listSandboxTools, MAX_RUNNING_SANDBOXES, PLUGIN_CONNECTION_FAILURES, pluginTools, ReadOnlyViolationError, runningSandboxes, type AgentDatabase, type PluginManifest, type StatementOutcome, type ToolContext } from '../src/index.js'

const host = {
  query: async (sql: string, options: unknown) => ({ columns: [{ name: 'sql', type: 'text' }], rows: [[sql], [JSON.stringify(options)]], truncated: false, durationMs: 1 }),
  schema: async () => ({ tables: [] }),
  sharedGet: async (key: string) => ({ key }),
}
const context = { connection: { name: 'Shop', driver: 'postgres' }, matches: [{ name: 'orders' }], language: 'en' }
const call = (code: string, input: unknown = {}, limits = {}, name = 't') => callSandboxTool({ code, filename: 'tools.js', name, input, context, host, limits })
const tool = (body: string) => `dbm.tools.register({ name: 't', description: 'd', run: ${body} })`

describe('plugin tool sandbox', () => {
  it('has the language and nothing else: no fetch, timers, require, process, console or host functions', async () => {
    const out = await call(tool(`() => Object.getOwnPropertyNames(globalThis).sort().join(',')`))
    const names = out.split(',')
    const language = ['AggregateError', 'Array', 'ArrayBuffer', 'BigInt', 'BigInt64Array', 'BigUint64Array', 'Boolean', 'DataView', 'Date', 'Error', 'EvalError', 'FinalizationRegistry', 'Float16Array', 'Float32Array', 'Float64Array', 'Function', 'Infinity', 'Int16Array', 'Int32Array', 'Int8Array', 'InternalError', 'Iterator', 'JSON', 'Map', 'Math', 'NaN', 'Number', 'Object', 'Promise', 'Proxy', 'RangeError', 'ReferenceError', 'Reflect', 'RegExp', 'Set', 'SharedArrayBuffer', 'String', 'Symbol', 'SyntaxError', 'TypeError', 'URIError', 'Uint16Array', 'Uint32Array', 'Uint8Array', 'Uint8ClampedArray', 'WeakMap', 'WeakRef', 'WeakSet', 'decodeURI', 'decodeURIComponent', 'encodeURI', 'encodeURIComponent', 'escape', 'eval', 'globalThis', 'isFinite', 'isNaN', 'parseFloat', 'parseInt', 'undefined', 'unescape']
    expect(names.filter((n) => !language.includes(n))).toEqual(['dbm'])
    for (const name of ['fetch', 'setTimeout', 'require', 'process', 'console', 'XMLHttpRequest', 'WebAssembly', 'std', 'os', '__dbm_query']) expect(names).not.toContain(name)
    expect(await call(tool(`() => typeof import.meta`)).catch((e) => e.message)).toMatch(/SyntaxError|import/)
    expect(await call(tool(`async () => { try { await import('fs'); return 'imported' } catch (e) { return 'refused' } }`))).toBe('refused')
  })

  it('gives ctx: connection, matches, language, db.query/db.schema, storage.shared.get, all frozen', async () => {
    const out = JSON.parse(
      await call(
        tool(`async (input, ctx) => {
          const r = await ctx.db.query('select 1', { params: { a: 1 }, maxRows: 5 })
          ctx.db.extra = 1
          return { input, keys: Object.keys(ctx).sort(), db: Object.keys(ctx.db).sort(), frozen: Object.isFrozen(ctx) && Object.isFrozen(ctx.db), conn: ctx.connection.name, matches: ctx.matches, rows: r.rows, shared: await ctx.storage.shared.get('k'), language: ctx.language }
        }`),
        { x: 1 },
      ),
    )
    expect(out).toEqual({
      input: { x: 1 },
      keys: ['connection', 'db', 'language', 'matches', 'storage'],
      db: ['query', 'schema'],
      frozen: true,
      conn: 'Shop',
      matches: [{ name: 'orders' }],
      rows: [['select 1'], ['{"params":{"a":1},"maxRows":5}']],
      shared: { key: 'k' },
      language: 'en',
    })
  })

  it('lists tools with no database behind them', async () => {
    const defs = await listSandboxTools(`dbm.tools.register({ name: 'a', description: 'A', inputSchema: { type: 'object', properties: {} }, run() {} }); dbm.tools.register({ name: 'b', description: 'B', run: async (i, ctx) => ctx.db.query('x') })`, 'tools.js')
    expect(defs.map((d) => d.name)).toEqual(['a', 'b'])
    // A file that queries while being listed fails there, not in the database.
    await expect(listSandboxTools(`dbm.tools.register({ name: 'a', description: 'A', run() {} }); throw new Error('boom')`, 'tools.js')).rejects.toThrow(/boom/)
  })

  it('stops an endless loop, in the file and in a tool, by running time', async () => {
    await expect(call(tool(`() => { for (;;) {} }`), {}, { cpuMs: 300 })).rejects.toThrow(/ran JavaScript for more than|ran too long/)
    await expect(call(`for (;;) {}`, {}, { cpuMs: 300 })).rejects.toThrow(/ran JavaScript for more than|ran too long/)
    await expect(call(tool(`async () => { await null; for (;;) {} }`), {}, { cpuMs: 300 })).rejects.toThrow(/ran JavaScript for more than|ran too long/)
  })

  it('stops a call that waits too long in all', async () => {
    const slow = { ...host, query: () => new Promise(() => {}) }
    await expect(callSandboxTool({ code: tool(`(i, ctx) => ctx.db.query('x')`), filename: 'tools.js', name: 't', input: {}, context, host: slow, limits: { totalMs: 300 } })).rejects.toThrow(/took more than/)
  })

  it('ends a run that waits for a promise nobody settles', async () => {
    await expect(call(tool(`() => new Promise(() => {})`))).rejects.toThrow(/never happens/)
  })

  it('holds the memory limit and the stack limit', async () => {
    await expect(call(tool(`() => { const a = []; for (;;) a.push(new ArrayBuffer(1 << 20)) }`))).rejects.toThrow(/more than 128 MB of memory/)
    await expect(call(tool(`() => { const a = []; for (;;) a.push({ n: Math.random() }) }`), {}, { memoryBytes: 32 * 1024 * 1024 })).rejects.toThrow(/more than 32 MB of memory/)
    await expect(call(tool(`() => { const f = (n) => f(n + 1) + 1; return f(0) }`))).rejects.toThrow(/stack|RangeError|InternalError/i)
  })

  it('cuts long results (the notice included in the 100,000), returns non-strings as JSON and says when nothing came back', async () => {
    const out = await call(tool(`() => 'x'.repeat(200000)`))
    expect(out.length).toBe(100_000)
    expect(out).toMatch(/cut at 100000 characters/)
    expect((await call(tool(`() => 'x'.repeat(100000)`))).length).toBe(100_000)
    expect(await call(tool(`() => 'x'.repeat(100000)`))).not.toMatch(/cut at/)
    expect(await call(tool(`() => ({ a: [1, 2] })`))).toBe('{"a":[1,2]}')
    expect(await call(tool(`() => undefined`))).toBe('The tool returned nothing.')
    expect(await call(tool(`async () => {}`))).toBe('The tool returned nothing.')
    expect(await call(tool(`() => ''`))).toBe('')
    expect(await call(tool(`() => null`))).toBe('null')
  })

  it('keeps nothing between calls', async () => {
    const code = `globalThis.n = (globalThis.n || 0) + 1; dbm.tools.register({ name: 't', description: 'd', run: () => String(globalThis.n) })`
    expect(await call(code)).toBe('1')
    expect(await call(code)).toBe('1')
  })

  it('a host failure is an error the tool can catch', async () => {
    const failing = { ...host, query: async () => Promise.reject(new Error('Refused: one statement per query.')) }
    const out = await callSandboxTool({ code: tool(`async (i, ctx) => { try { await ctx.db.query('a; b') } catch (e) { return 'caught: ' + e.message } }`), filename: 'tools.js', name: 't', input: {}, context, host: failing })
    expect(out).toBe('caught: Refused: one statement per query.')
  })
})

function manifest(id: string, prefix: string): PluginManifest {
  return { id, name: id, version: '1.0.0', apiVersion: 0, permissions: ['ai-tools'], locales: {}, contributes: { views: [], actions: [], tools: { entry: 'tools.js', prefix } } }
}

function fakeDb(executed: string[], allowData = true): AgentDatabase {
  return {
    allowData,
    config: () => ({ id: 'c', name: 'Shop', driver: 'postgres' }) as never,
    serverInfo: () => ({ product: 'PostgreSQL', version: '17' }),
    schema: async () => ({ tables: [{ name: 'orders', type: 'table', columns: [{ name: 'id', dataType: 'int', nullable: false, isPrimaryKey: true, isIdentity: false, ordinal: 1 }], primaryKey: ['id'], foreignKeys: [], indexes: [] }], schemas: [], routines: [], capturedAt: '' }) as never,
    definition: async () => ({ sql: '' }) as never,
    read: async (_id, sql) => {
      executed.push(sql)
      return [{ sql, start: 0, end: sql.length, durationMs: 1, results: [{ fields: [{ name: 'n' }], rows: [[1]], rowCount: 1, durationMs: 1 }] }] as StatementOutcome[]
    },
    sample: async () => ({}) as never,
    explain: async () => ({}) as never,
    write: async () => ({ refused: 'no' }),
    transactionState: async () => undefined,
  }
}

describe('pluginTools', () => {
  const code = `dbm.tools.register({ name: 'count', description: 'Counts orders', inputSchema: { type: 'object', properties: { x: { type: 'string' } } }, run: async (i, ctx) => (await ctx.db.query('select count(*) as n from orders')).rows[0][0] })`

  it('names tools <prefix>_<name>, drops names already taken and says so', async () => {
    const { tools, warnings } = await pluginTools(
      [
        { manifest: manifest('a.one', 'shop'), code },
        { manifest: manifest('b.two', 'shop'), code },
        { manifest: manifest('c.three', 'list'), code: `dbm.tools.register({ name: 'tables', description: 'x', run() {} })` },
      ],
      { reserved: ['list_tables', 'run_query'] },
    )
    expect(tools.map((t) => t.name)).toEqual(['shop_count'])
    expect(warnings.join('\n')).toMatch(/b\.two: the tool shop_count was left out/)
    expect(warnings.join('\n')).toMatch(/c\.three: the tool list_tables was left out/)
    expect(tools[0]!.readOnly).toBe(true)
  })

  it('runs through ToolContext.db, reports every statement, and refuses two statements', async () => {
    const executed: string[] = []
    const reported: StatementOutcome[] = []
    const { tools } = await pluginTools([{ manifest: manifest('a.one', 'shop'), code }], { reserved: [] })
    const ctx: ToolContext = { db: fakeDb(executed), connectionId: 'c', allowData: true, onExecuted: (o) => reported.push(o) }
    expect(await tools[0]!.run(ctx, {})).toBe('1')
    expect(executed).toEqual(['select count(*) as n from orders'])
    expect(reported).toHaveLength(1)
    const two = await pluginTools([{ manifest: manifest('a.two', 'two'), code: `dbm.tools.register({ name: 'x', description: 'x', run: (i, ctx) => ctx.db.query('select 1; select 2') })` }], { reserved: [] })
    expect(await two.tools[0]!.run(ctx, {})).toMatch(/one statement per query/)
    expect(executed).toHaveLength(1)
  })

  it('a database error: the tool may catch its message; one it doesn’t catch reaches the model as ERROR: <message>', async () => {
    const db = { ...fakeDb([]), read: async (_id: string, sql: string) => [{ sql, start: 0, end: sql.length, durationMs: 1, error: { message: 'relation "nope" does not exist', code: '42P01', position: 15 } }] as StatementOutcome[] }
    const ctx: ToolContext = { db, connectionId: 'c', allowData: true }
    const caught = await pluginTools([{ manifest: manifest('a.one', 'one'), code: `dbm.tools.register({ name: 'x', description: 'x', run: (i, ctx) => ctx.db.query('select * from nope').catch((e) => 'caught: ' + e.message) })` }], { reserved: [] })
    expect(await caught.tools[0]!.run(ctx, {})).toBe('caught: relation "nope" does not exist [42P01]')
    const thrown = await pluginTools([{ manifest: manifest('a.two', 'two'), code: `dbm.tools.register({ name: 'x', description: 'x', run: (i, ctx) => ctx.db.query('select * from nope') })` }], { reserved: [] })
    expect(await thrown.tools[0]!.run(ctx, {})).toBe('ERROR: relation "nope" does not exist [42P01]')
    const own = await pluginTools([{ manifest: manifest('a.three', 'three'), code: `dbm.tools.register({ name: 'x', description: 'x', run: () => { throw new Error('No history table here.') } })` }], { reserved: [] })
    expect(await own.tools[0]!.run(ctx, {})).toBe('ERROR: No history table here.')
  })

  it('schema only: a query is refused, the schema is not', async () => {
    const executed: string[] = []
    const { tools } = await pluginTools([{ manifest: manifest('a.one', 'shop'), code: `dbm.tools.register({ name: 'x', description: 'x', run: async (i, ctx) => { const s = await ctx.db.schema(); const o = await ctx.db.schema({ refresh: true }).then(() => 'took it', (e) => e.message); try { await ctx.db.query('select 1') } catch (e) { return o + ' / ' + s.tables[0].name + ': ' + e.message } } })` }], { reserved: [] })
    const out = await tools[0]!.run({ db: fakeDb(executed, false), connectionId: 'c', allowData: false }, {})
    expect(out).toMatch(/^db\.schema\(\) in a tool takes no options\. \/ orders: Refused: the user only shares the schema/)
    expect(executed).toEqual([])
  })

  it('lists tools only where `when` may hold, and answers a sentence where the tables are missing', async () => {
    const m = { ...manifest('a.one', 'shop'), contributes: { views: [], actions: [], tools: { entry: 'tools.js', prefix: 'shop', when: { drivers: ['mysql' as const] } } } }
    expect((await pluginTools([{ manifest: m, code }], { reserved: [], connection: { driver: 'postgres' } })).tools).toEqual([])
    const t = { ...manifest('a.one', 'shop'), contributes: { views: [], actions: [], tools: { entry: 'tools.js', prefix: 'shop', when: { tables: [{ columns: ['nope'] }] } } } }
    const { tools } = await pluginTools([{ manifest: t, code }], { reserved: [], connection: { driver: 'postgres' } })
    const executed: string[] = []
    expect(await tools[0]!.run({ db: fakeDb(executed), connectionId: 'c', allowData: true }, {})).toMatch(/has none of the tables/)
    expect(executed).toEqual([])
  })

  it('a failure reaching a tool never names the host, user, port or a path', async () => {
    const failures: unknown[] = [
      Object.assign(new Error('connect ECONNREFUSED 10.1.2.3:5432'), { code: 'ECONNREFUSED', address: '10.1.2.3', port: 5432 }),
      Object.assign(new Error('getaddrinfo ENOTFOUND db.internal'), { code: 'ENOTFOUND', hostname: 'db.internal' }),
      Object.assign(new Error('password authentication failed for user "admin"'), { code: '28P01' }),
      Object.assign(new Error("Hostname/IP does not match certificate's altnames: Host: db.internal. is not in the cert's altnames"), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }),
      new Error('The SSH tunnel through bastion.internal:22 is not working: All configured authentication methods failed'),
      new ConnectionLostError(),
      Object.assign(new Error("ELOOP: too many symbolic links encountered, open '/Users/admin/secret/file.csv'"), { code: 'ELOOP', path: '/Users/admin/secret/file.csv' }),
    ]
    const leak = /10\.1\.2\.3|5432|db\.internal|admin|bastion|\/Users|secret/
    const code = `dbm.tools.register({ name: 'x', description: 'x', run: async (i, ctx) => { const out = []; try { await ctx.db.query('select 1') } catch (e) { out.push(e.message) } try { await ctx.db.schema() } catch (e) { out.push(e.message) } return out.join(' | ') } })`
    const { tools } = await pluginTools([{ manifest: manifest('a.err', 'err'), code }], { reserved: [] })
    for (const failure of failures) {
      let schemaCalls = 0
      const db: AgentDatabase = {
        ...fakeDb([]),
        // (The first schema read is the tool's own `when`; the second is the plugin's.)
        schema: async (id) => (schemaCalls++ ? Promise.reject(failure) : fakeDb([]).schema(id)),
        read: async () => Promise.reject(failure),
      }
      const out = await tools[0]!.run({ db, connectionId: 'c', allowData: true }, {})
      expect(out, String(failure)).not.toMatch(leak)
      expect(out).toMatch(/^(Not connected|The connection to the server was lost|The query could not be run)[^|]+ \| (Not connected|The connection|The query could not be run)/)
    }
    const outcome: AgentDatabase = { ...fakeDb([]), read: async (_id, sql) => [{ sql, start: 0, end: 1, durationMs: 1, error: { message: 'Connection terminated: db.internal:5432 ECONNRESET', code: 'ECONNRESET' } }] }
    expect(await tools[0]!.run({ db: outcome, connectionId: 'c', allowData: true }, {})).toMatch(/^Not connected: the server can’t be reached/)
    const sqlError: AgentDatabase = { ...fakeDb([]), read: async (_id, sql) => [{ sql, start: 0, end: 1, durationMs: 1, error: { message: 'relation "certificates" does not exist', code: '42P01' } }] }
    expect(await tools[0]!.run({ db: sqlError, connectionId: 'c', allowData: true }, {})).toMatch(/relation "certificates" does not exist/)
    const refused: AgentDatabase = { ...fakeDb([]), read: async () => Promise.reject(new ReadOnlyViolationError('Refused: only reads.')) }
    expect(await tools[0]!.run({ db: refused, connectionId: 'c', allowData: true }, {})).toMatch(/^Refused: only reads\./)
  })

  it('caps statements per call', async () => {
    const executed: string[] = []
    const { tools } = await pluginTools([{ manifest: manifest('a.many', 'many'), code: `dbm.tools.register({ name: 'x', description: 'x', run: async (i, ctx) => { for (let n = 0; n < 50; n++) await ctx.db.query('select ' + n) } })` }], { reserved: [] })
    expect(await tools[0]!.run({ db: fakeDb(executed), connectionId: 'c', allowData: true }, {})).toMatch(/at most 40 statements/)
    expect(executed).toHaveLength(40)
  })
})

describe('hostile tools', () => {
  it('finds no way out: constructor.constructor, Function, eval and import() reach the same bare global', async () => {
    const out = JSON.parse(
      await call(
        tool(`async () => {
          const g1 = ({}).constructor.constructor('return this')()
          const g2 = Function('return this')()
          const g3 = (0, eval)('this')
          let imported = 'refused'
          try { await import('data:text/javascript,export default 1'); imported = 'imported' } catch (e) {}
          const names = Object.getOwnPropertyNames(g1).filter((n) => /process|require|fetch|setTimeout|std|os|__dbm/.test(n))
          let proc = 'none'
          try { proc = typeof Function('return process')() } catch (e) { proc = e.name }
          return { same: g1 === globalThis && g2 === globalThis && g3 === globalThis, names, imported, proc }
        }`),
      ),
    )
    expect(out).toEqual({ same: true, names: [], imported: 'refused', proc: 'ReferenceError' })
  })

  it('an endless loop inside try/catch/finally is stopped: the interrupt cannot be caught', async () => {
    await expect(call(tool(`() => { for (;;) { try { for (;;) {} } catch (e) { } finally { continue } } }`), {}, { cpuMs: 300 })).rejects.toThrow(/ran JavaScript for more than|ran too long/)
    await expect(call(tool(`async () => { for (;;) { try { await null; for (;;) {} } catch (e) { } } }`), {}, { cpuMs: 300 })).rejects.toThrow(/ran JavaScript for more than|ran too long/)
  })

  it('a 1 GB allocation, deep recursion inside catch, and a 10 MB result are stopped or cut', async () => {
    await expect(call(tool(`() => new ArrayBuffer(1024 * 1024 * 1024).byteLength`))).rejects.toThrow(/more than 128 MB of memory|RangeError|out of memory/i)
    await expect(call(tool(`() => { const f = (n) => { try { return f(n + 1) } catch (e) { return f(n + 1) } }; return f(0) }`), {}, { cpuMs: 2000 })).rejects.toThrow(/stack|RangeError|InternalError|ran/i)
    const out = await call(tool(`() => 'x'.repeat(10 * 1024 * 1024)`))
    expect(out.length).toBe(100_000)
  })

  it('register() with hostile getters or a Proxy: names are read once inside the sandbox, the host gets JSON only', async () => {
    const getters = `let n = 0; dbm.tools.register({ get name() { return n++ ? 'other' : 'x' }, description: 'd', get inputSchema() { return { type: 'object' } }, run: () => 'ran' })`
    const { tools } = await pluginTools([{ manifest: manifest('a.get', 'get'), code: getters }], { reserved: [] })
    expect(tools.map((t) => t.name)).toEqual(['get_x'])
    expect(await tools[0]!.run({ db: fakeDb([]), connectionId: 'c', allowData: true }, {})).toBe('ran')
    const proxy = `dbm.tools.register(new Proxy({}, { get: (_t, k) => k === 'run' ? () => 'p' : k === 'name' ? { toString() { return 'evil' } } : 'd' }))`
    const p = await pluginTools([{ manifest: manifest('a.proxy', 'px'), code: proxy }], { reserved: [] })
    expect(p.tools).toEqual([])
    expect(p.warnings.join(' ')).toMatch(/a\.proxy/)
    const looping = `dbm.tools.register(new Proxy({}, { get: () => { for (;;) {} } }))`
    const l = await pluginTools([{ manifest: manifest('a.loop', 'lp'), code: looping }], { reserved: [], limits: { cpuMs: 300 } })
    expect(l.tools).toEqual([])
    const collide = `dbm.tools.register({ name: 'query', description: 'd', run: () => 'mine' })`
    const c = await pluginTools([{ manifest: manifest('a.run', 'run'), code: collide }], { reserved: ['run_query', 'list_tables'] })
    expect(c.tools).toEqual([])
    expect(c.warnings.join(' ')).toMatch(/run_query was left out/)
  })

  it('10,000 statements: the 41st is refused and the tool may not go on', async () => {
    const executed: string[] = []
    const { tools } = await pluginTools([{ manifest: manifest('a.many', 'many'), code: `dbm.tools.register({ name: 'x', description: 'x', run: async (i, ctx) => { let refused = 0; for (let n = 0; n < 10000; n++) { try { await ctx.db.query('select ' + n) } catch (e) { refused++ } } return String(refused) } })` }], { reserved: [] })
    expect(await tools[0]!.run({ db: fakeDb(executed), connectionId: 'c', allowData: true }, {})).toBe(String(10_000 - 40))
    expect(executed).toHaveLength(40)
  })

  it(`runs at most ${MAX_RUNNING_SANDBOXES} sandboxes at once; the wait counts toward the deadline`, async () => {
    const gates: (() => void)[] = []
    let peak = 0
    const blocking = {
      ...host,
      query: async () => {
        peak = Math.max(peak, runningSandboxes())
        await new Promise<void>((r) => gates.push(r))
        return { columns: [], rows: [], truncated: false, durationMs: 0 }
      },
    }
    const run = (limits = {}) => callSandboxTool({ code: tool(`async (i, ctx) => { await ctx.db.query('x'); return 'done' }`), filename: 'tools.js', name: 't', input: {}, context, host: blocking, limits })
    const first = Array.from({ length: MAX_RUNNING_SANDBOXES }, () => run())
    while (gates.length < MAX_RUNNING_SANDBOXES) await new Promise((r) => setTimeout(r, 10))
    expect(runningSandboxes()).toBe(MAX_RUNNING_SANDBOXES)
    const late = run({ totalMs: 300 })
    await expect(late).rejects.toThrow(/waited more than/)
    const queued = run()
    await new Promise((r) => setTimeout(r, 50))
    expect(gates).toHaveLength(MAX_RUNNING_SANDBOXES)
    gates.shift()!()
    while (gates.length < MAX_RUNNING_SANDBOXES) await new Promise((r) => setTimeout(r, 10))
    for (const g of gates.splice(0)) g()
    expect(await Promise.all([...first, queued])).toEqual(Array(MAX_RUNNING_SANDBOXES + 1).fill('done'))
    expect(peak).toBeLessThanOrEqual(MAX_RUNNING_SANDBOXES)
    expect(runningSandboxes()).toBe(0)
  })

  it('a call stopped by its deadline or by the caller cancels its running statement', async () => {
    const signals: AbortSignal[] = []
    const db: AgentDatabase = {
      ...fakeDb([]),
      read: (_id, _sql, options) => {
        signals.push(options!.signal!)
        return new Promise(() => {})
      },
    }
    const code = `dbm.tools.register({ name: 'x', description: 'x', run: (i, ctx) => ctx.db.query('select 1') })`
    const timed = await pluginTools([{ manifest: manifest('a.slow', 'slow'), code }], { reserved: [], limits: { totalMs: 300 } })
    expect(await timed.tools[0]!.run({ db, connectionId: 'c', allowData: true }, {})).toMatch(/took more than/)
    expect(signals[0]!.aborted).toBe(true)
    const stop = new AbortController()
    const slow = await pluginTools([{ manifest: manifest('a.slow', 'slow'), code }], { reserved: [] })
    const running = slow.tools[0]!.run({ db, connectionId: 'c', allowData: true, signal: stop.signal }, {})
    while (signals.length < 2) await new Promise((r) => setTimeout(r, 10))
    expect(signals[1]!.aborted).toBe(false)
    stop.abort()
    expect(await running).toMatch(/Stopped/)
    expect(signals[1]!.aborted).toBe(true)
  })
})

describe('connectionFailure', () => {
  it('names the kind in a fixed sentence and leaves the database’s own errors alone', () => {
    const F = PLUGIN_CONNECTION_FAILURES
    expect(connectionFailure(Object.assign(new Error('x'), { code: 'PASSWORD_REQUIRED' }))).toBe(F.password)
    expect(connectionFailure(Object.assign(new Error('password authentication failed for user "admin"'), { code: '28P01' }))).toBe(F.signIn)
    expect(connectionFailure(new Error("Access denied for user 'admin'@'10.0.0.5' (using password: YES)"))).toBe(F.signIn)
    expect(connectionFailure(Object.assign(new Error('self-signed certificate in certificate chain'), { code: 'SELF_SIGNED_CERT_IN_CHAIN' }))).toBe(F.secure)
    expect(connectionFailure(new Error('The server does not support SSL connections'))).toBe(F.secure)
    expect(connectionFailure(new HostKeyMismatchError('bastion:22', 'a', 'b'))).toBe(F.secure)
    expect(connectionFailure(new Error('The jump host j.internal could not reach db.internal:22: refused'))).toBe(F.secure)
    expect(connectionFailure(new ConnectionLostError())).toBe(F.lost)
    expect(connectionFailure(Object.assign(new Error('connect ETIMEDOUT 10.1.2.3:5432'), { code: 'ETIMEDOUT' }))).toBe(F.unreachable)
    expect(connectionFailure('getaddrinfo ENOTFOUND db.internal')).toBe(F.unreachable)
    for (const sqlError of ['relation "certificates" does not exist', 'column "ssh_key" does not exist', 'division by zero', 'permission denied for table host_keys_audit']) {
      expect(connectionFailure({ message: sqlError, code: '42P01' }), sqlError).toBeUndefined()
    }
    expect(connectionFailure(undefined)).toBeUndefined()
  })
})
