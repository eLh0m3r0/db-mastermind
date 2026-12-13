import { describe, expect, it } from 'vitest'
import { callSandboxTool, listSandboxTools, pluginTools, type AgentDatabase, type PluginManifest, type StatementOutcome, type ToolContext } from '../src/index.js'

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

  it('cuts long results and returns non-strings as JSON', async () => {
    const out = await call(tool(`() => 'x'.repeat(200000)`))
    expect(out.length).toBeLessThan(100_200)
    expect(out).toMatch(/cut at 100000 characters/)
    expect(await call(tool(`() => ({ a: [1, 2] })`))).toBe('{"a":[1,2]}')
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

  it('schema only: a query is refused, the schema is not', async () => {
    const executed: string[] = []
    const { tools } = await pluginTools([{ manifest: manifest('a.one', 'shop'), code: `dbm.tools.register({ name: 'x', description: 'x', run: async (i, ctx) => { const s = await ctx.db.schema(); try { await ctx.db.query('select 1') } catch (e) { return s.tables[0].name + ': ' + e.message } } })` }], { reserved: [] })
    const out = await tools[0]!.run({ db: fakeDb(executed, false), connectionId: 'c', allowData: false }, {})
    expect(out).toMatch(/^orders: Refused: the user only shares the schema/)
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

  it('caps statements per call', async () => {
    const executed: string[] = []
    const { tools } = await pluginTools([{ manifest: manifest('a.many', 'many'), code: `dbm.tools.register({ name: 'x', description: 'x', run: async (i, ctx) => { for (let n = 0; n < 50; n++) await ctx.db.query('select ' + n) } })` }], { reserved: [] })
    expect(await tools[0]!.run({ db: fakeDb(executed), connectionId: 'c', allowData: true }, {})).toMatch(/at most 40 statements/)
    expect(executed).toHaveLength(40)
  })
})
