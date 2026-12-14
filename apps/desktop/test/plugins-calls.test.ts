import { mkdirSync, mkdtempSync, readFileSync, existsSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { open as openFile } from 'node:fs/promises'
import { describe, expect, it, vi } from 'vitest'
import { checkPluginManifest, ConnectionLostError, KnowledgeBase, PLUGIN_ERROR_CODES, ReadOnlyViolationError, type ConnectionConfig, type PluginManifest, type RunScriptOptions, type StatementOutcome } from '@dbmastermind/core'
import { PLUGIN_METHODS, readCall, jsonData, suggestedFileName } from '../src/main/plugins/call-table'
import { PLUGIN_TAB_LIMITS, PLUGIN_UNEXPECTED, PluginCalls, type PluginCallHost } from '../src/main/plugins/calls'
import { LocalStore } from '../src/main/plugins/local-store'
import { ConnectionQueue } from '../src/main/plugins/queue'
import { API_METHODS } from '../src/shared/api'

const tmp = () => mkdtempSync(join(tmpdir(), 'dbm-plugin-calls-'))

/**
 * Every method of API version 0 with the permission it needs, one good call, and bad calls that must be refused. A
 * member added to the table without a row here fails the first test.
 */
const ROWS: Record<string, { permission?: 'read'; good: Record<string, unknown>; bad: Record<string, unknown>[] }> = {
  'db.query': { permission: 'read', good: { sql: 'SELECT 1', params: { a: 1 }, maxRows: 10, timeoutMs: 1000, queryId: 'q1' }, bad: [{}, { sql: 1 }, { sql: ' ' }, { sql: 'x', params: { 'a b': 1 } }, { sql: 'x', params: { a: {} } }, { sql: 'x', maxRows: 0 }, { sql: 'x', maxRows: 1.5 }, { sql: 'x', timeoutMs: '5' }, { sql: 'x', queryId: '../x' }, { sql: 'x', connectionId: 'c2' }] },
  'db.cancel': { permission: 'read', good: { queryId: 'q1' }, bad: [{}, { queryId: 'a b' }] },
  'db.schema': { permission: 'read', good: { refresh: true }, bad: [{ refresh: 'yes' }, { connection: 'x' }] },
  'ui.setTitle': { good: { title: 'Hi' }, bad: [{}, { title: '' }, { title: 3 }] },
  'ui.toast': { good: { message: 'Hi', kind: 'success' }, bad: [{ message: '' }, { message: 'x', kind: 'warning' }] },
  'ui.openQuery': { good: { sql: 'SELECT 1', title: 'T' }, bad: [{}, { sql: 'x', connectionId: 'other' }] },
  'ui.openTable': { good: { schema: 'public', name: 't' }, bad: [{}, { name: '' }, { name: 't', connectionId: 'other' }] },
  'ui.openView': { good: { viewId: 'main', payload: { a: 1 }, beside: true }, bad: [{}, { viewId: 'main', payload: new Date() }, { viewId: 'main', pluginId: 'other' }, { viewId: 'main', payload: 'x'.repeat(300_000) }] },
  'ui.copyText': { good: { text: 'x' }, bad: [{}, { text: 1 }] },
  'ui.createFile': { good: { suggestedName: 'a.csv' }, bad: [{}, { suggestedName: 'a.csv', path: '/tmp/a.csv' }] },
  'file.write': { good: { handle: 'h', text: 'x' }, bad: [{ handle: 'h' }, { text: 'x' }] },
  'file.close': { good: { handle: 'h' }, bad: [{}] },
  'file.abort': { good: { handle: 'h' }, bad: [{}] },
  'ui.askAssistant': { good: { text: 'explain this' }, bad: [{}, { text: '   ' }] },
  'state.set': { good: { value: { a: 1 } }, bad: [{}, { value: new Map() }, { value: 'x'.repeat(300_000) }] },
}
for (const scope of ['local', 'plugin', 'shared']) {
  ROWS[`storage.${scope}.get`] = { good: { key: 'a.b-c_1' }, bad: [{}, { key: '../x' }, { key: '.hidden' }, { key: 'a/b' }, { key: 'a'.repeat(65) }, { key: 'x', connectionId: 'c' }] }
  ROWS[`storage.${scope}.set`] = { good: { key: 'a', value: { n: 1 } }, bad: [{ key: 'a' }, { key: 'a', value: NaN }, { key: 'a', value: () => 1 }, { key: '..', value: 1 }, { key: 'a', value: 'x'.repeat(1024 * 1024 + 1) }] }
  ROWS[`storage.${scope}.remove`] = { good: { key: 'a' }, bad: [{}, { key: 'a\\b' }] }
  ROWS[`storage.${scope}.keys`] = { good: {}, bad: [{ prefix: 'a' }] }
}

describe('the call table', () => {
  it('has a row here for every method, and nothing else is a method', () => {
    expect(Object.keys(PLUGIN_METHODS).sort()).toEqual(Object.keys(ROWS).sort())
    for (const m of ['db.write', 'db.execute', 'connection.list', 'fs.read', 'toString', '__proto__', 'constructor', 'hasOwnProperty']) {
      expect(() => readCall(m, {}, ['read', 'ai-tools'])).toThrow(/Unknown method/)
    }
  })

  it('every method: the permission it needs, a good call, bad arguments refused as INVALID or LIMIT', () => {
    for (const [method, row] of Object.entries(ROWS)) {
      expect(() => readCall(method, row.good, ['read']), method).not.toThrow()
      if (row.permission) {
        let code: string | undefined
        try {
          readCall(method, row.good, [])
        } catch (err) {
          code = (err as { code?: string }).code
        }
        expect(code, `${method} without permission`).toBe('PERMISSION')
      } else expect(() => readCall(method, row.good, []), method).not.toThrow()
      for (const bad of row.bad) {
        let code: string | undefined
        try {
          readCall(method, bad, ['read'])
        } catch (err) {
          code = (err as { code?: string }).code
        }
        expect(['INVALID', 'LIMIT'], `${method} ${JSON.stringify(bad).slice(0, 80)}`).toContain(code)
      }
      for (const notAnObject of [null, 'x', 1, [1], new Date()]) {
        expect(() => readCall(method, notAnObject, ['read']), method).toThrow()
      }
    }
  })

  it('caps rows and time at the limits', () => {
    expect(readCall('db.query', { sql: 'x', maxRows: 50_001, timeoutMs: 999_999 }, ['read']).args).toMatchObject({ maxRows: 50_000, timeoutMs: 300_000 })
    expect(readCall('db.query', { sql: 'x' }, ['read']).args).toMatchObject({ maxRows: 1000, timeoutMs: 30_000 })
  })

  it('no method takes a connection, a plugin or a path', () => {
    for (const method of Object.keys(ROWS)) {
      for (const key of ['connectionId', 'connection', 'pluginId', 'path', 'filePath', 'tabId']) {
        expect(() => readCall(method, { ...ROWS[method]!.good, [key]: 'x' }, ['read']), `${method}.${key}`).toThrow(/Unknown argument/)
      }
    }
  })

  it('reads JSON only and cleans suggested file names', () => {
    expect(jsonData({ a: [1, 'x', null, true] }, 'v', 100)).toBe('{"a":[1,"x",null,true]}')
    expect(() => jsonData({ d: new Date() }, 'v', 1000)).toThrow(/JSON/)
    expect(() => jsonData(new Uint8Array(2), 'v', 1000)).toThrow(/JSON/)
    expect(() => jsonData(Infinity, 'v', 1000)).toThrow(/NaN/)
    let deep: unknown = 1
    for (let i = 0; i < 70; i++) deep = [deep]
    expect(() => jsonData(deep, 'v', 1e6)).toThrow(/nested/)
    expect(suggestedFileName('../../etc/passwd')).toBe('passwd')
    expect(suggestedFileName('C:\\Windows\\x.dll')).toBe('x.dll')
    expect(suggestedFileName('a<b>:c?.csv')).toBe('a_b__c_.csv')
    expect(suggestedFileName('...')).toBe('export.txt')
    expect(suggestedFileName('re\u202Eport.csv')).toBe('report.csv')
  })

  it('the API list has every plugin method of the window', () => {
    for (const m of ['pluginOpenTab', 'pluginCall', 'pluginCloseTab', 'listPlugins', 'installPlugin']) expect(API_METHODS).toContain(m)
  })
})

describe('local storage', () => {
  it('keeps keys per connection and per plugin, writes atomically, counts the limit', async () => {
    const root = tmp()
    const store = new LocalStore(root)
    await store.set({ connectionId: 'c1' }, 'a', '{"x":1}')
    await store.set({ connectionId: '../../evil' }, 'a', '2')
    await store.set({ plugin: true }, 'a', '"p"')
    expect(await store.get({ connectionId: 'c1' }, 'a')).toEqual({ x: 1 })
    expect(await store.get({ connectionId: '../../evil' }, 'a')).toBe(2)
    expect(await store.get({ plugin: true }, 'a')).toBe('p')
    expect(await store.get({ connectionId: 'c2' }, 'a')).toBeUndefined()
    expect(await store.get({ connectionId: 'c1' }, 'constructor')).toBeUndefined()
    // Connection files are named by a hash: no id names another file.
    expect(readdirSync(join(root, 'connections')).every((f) => /^[0-9a-f]{40}\.json$/.test(f))).toBe(true)
    expect(readdirSync(root).sort()).toEqual(['connections', 'plugin.json'])
    await Promise.all(Array.from({ length: 20 }, (_, i) => store.set({ plugin: true }, `k${i}`, String(i))))
    expect((await store.keys({ plugin: true })).length).toBe(21)
    await store.remove({ plugin: true }, 'k3')
    expect(await store.get({ plugin: true }, 'k3')).toBeUndefined()
    expect(readdirSync(root).filter((f) => f.endsWith('.tmp'))).toEqual([])
    const big = JSON.stringify('x'.repeat(1024 * 1024 - 10))
    let error: unknown
    try {
      for (let i = 0; i < 40; i++) await store.set({ connectionId: `c${i}` }, 'big', big)
    } catch (err) {
      error = err
    }
    expect((error as { code?: string }).code).toBe('LIMIT')
  })
})

describe('the per-connection queue', () => {
  it('runs at most three at a time and starts the rest in the order they came, one per freed slot; a cancelled wait leaves the line', async () => {
    const q = new ConnectionQueue(3)
    const started: number[] = []
    const gates = new Map<number, () => void>()
    const job = (n: number, signal?: AbortSignal) =>
      q.run('c', signal, async () => {
        started.push(n)
        await new Promise<void>((r) => gates.set(n, r))
        return n
      })
    const tick = () => new Promise((r) => setTimeout(r, 5))
    const cancel = new AbortController()
    const runs = [job(1), job(2), job(3), job(4, cancel.signal), job(5), job(6), job(7)]
    const other = q.run('other', undefined, async () => 'other')
    await tick()
    expect(started).toEqual([1, 2, 3])
    expect(q.load('c')).toEqual({ running: 3, waiting: 4 })
    expect(await other).toBe('other')
    cancel.abort(new Error('stop'))
    await expect(runs[3]).rejects.toThrow('stop')
    expect(q.load('c')).toEqual({ running: 3, waiting: 3 })
    // Freeing one slot at a time starts exactly the next one in line, whichever slot was freed.
    gates.get(2)!()
    await tick()
    expect(started).toEqual([1, 2, 3, 5])
    gates.get(5)!()
    await tick()
    expect(started).toEqual([1, 2, 3, 5, 6])
    gates.get(1)!()
    await tick()
    expect(started).toEqual([1, 2, 3, 5, 6, 7])
    for (const n of [3, 6, 7]) gates.get(n)!()
    expect(await Promise.all([runs[0], runs[1], runs[2], runs[4], runs[5], runs[6]])).toEqual([1, 2, 3, 5, 6, 7])
    expect(q.load('c')).toEqual({ running: 0, waiting: 0 })
  })
})

// ---- PluginCalls with a fake app ----

const manifestOf = (raw: object): PluginManifest => {
  const r = checkPluginManifest(raw)
  if ('problems' in r) throw new Error(r.problems.join(' '))
  return r.manifest
}

const MANIFEST = manifestOf({
  id: 'example.hello',
  name: 'Hello',
  version: '1.0.0',
  apiVersion: 0,
  permissions: ['read'],
  contributes: { views: [{ id: 'main', title: 'Hello', entry: 'index.html', scope: 'connection', when: { tables: [{ columns: ['id'] }] } }, { id: 'detail', title: 'Detail', entry: 'detail.html', scope: 'table' }] },
})

function fakeHost(over: Partial<PluginCallHost> & { manifest?: PluginManifest; runnable?: boolean } = {}) {
  const ran: { id: string; sql: string; options: RunScriptOptions }[] = []
  const config: ConnectionConfig = { id: 'c1', name: 'Shop', driver: 'postgres', host: 'db.internal', user: 'admin', password: 'secret', database: 'shop' }
  const data = tmp()
  const host: PluginCallHost = {
    registry: {
      runnable: (id) => (id === 'example.hello' && over.runnable !== false ? ({ record: { id, source: 'file', enabled: true, installedAt: '' }, root: data, manifest: over.manifest ?? MANIFEST } as never) : undefined),
      dataFolderOf: (id) => join(data, 'plugin-data', id),
    },
    appVersion: '1.6.0',
    platform: 'mac',
    language: () => 'en',
    connection: (id) => {
      if (id !== 'c1') throw new Error('no such connection')
      return config
    },
    serverInfo: () => ({ product: 'PostgreSQL', version: '17.1' }) as never,
    isOpen: () => true,
    userDisconnected: () => false,
    ensureConnected: async () => {},
    windowFocused: () => true,
    runScript: async (id, sql, options): Promise<StatementOutcome[]> => {
      ran.push({ id, sql, options })
      return [{ sql, start: 0, end: sql.length, durationMs: 1, results: [{ fields: [{ name: 'n', dataType: 'int4' }], rows: [[1], [2], [3]], rowCount: 3, durationMs: 1 } as never] }]
    },
    schema: async () => ({ tables: [{ schema: 'shop', name: 'customers', type: 'table', columns: [{ name: 'id', dataType: 'int4', nullable: false, isPrimaryKey: true }], indexes: [], foreignKeys: [] }] }) as never,
    knowledge: () => undefined,
    assistantAllowed: () => true,
    saveDialog: async () => null,
    copyText: () => {},
    ...over,
  }
  return { host, ran, data }
}

async function opened(calls: PluginCalls, extra: object = {}) {
  const r = await calls.openTab({ tabId: 't1', owner: 1, pluginId: 'example.hello', viewId: 'main', connectionId: 'c1', visible: true, ...extra }, () => 'ok')
  if (!r.ok) throw new Error(r.message)
  return r
}

describe('plugin tabs and calls', () => {
  it('opens a tab with a context that never names the host, user or password', async () => {
    const { host } = fakeHost()
    const calls = new PluginCalls(host)
    const r = await opened(calls, { target: { table: { schema: 'shop', name: 'customers' } } })
    expect(r.url).toBe('dbm-plugin://example.hello/index.html')
    expect(r.context.connection).toEqual({ name: 'Shop', driver: 'postgres', product: 'PostgreSQL', serverVersion: '17.1', database: 'shop', readOnly: false, connected: true })
    expect(JSON.stringify(r.context)).not.toMatch(/db\.internal|admin|secret/)
    expect(r.context.matches).toEqual([{ schema: 'shop', name: 'customers' }])
    const gone = await calls.openTab({ tabId: 't2', owner: 1, pluginId: 'example.other', viewId: 'main', connectionId: 'c1' }, () => undefined)
    expect(gone).toMatchObject({ ok: false, reason: 'not-installed' })
    expect(await calls.openTab({ tabId: 't3', owner: 1, pluginId: 'example.hello', viewId: 'nope', connectionId: 'c1' }, () => 'ok')).toMatchObject({ ok: false, reason: 'no-view' })
    expect(await calls.openTab({ tabId: 't4', owner: 1, pluginId: 'example.hello', viewId: 'main', connectionId: 'c9' }, () => 'ok')).toMatchObject({ ok: false, reason: 'no-connection' })
  })

  it('answers only calls of an open tab of the same window', async () => {
    const { host, ran } = fakeHost()
    const calls = new PluginCalls(host)
    await opened(calls)
    expect(await calls.call(2, 't1', 'db.query', { sql: 'SELECT 1' })).toMatchObject({ ok: false, error: { code: 'INVALID' } })
    expect(await calls.call(1, 'nope', 'db.query', { sql: 'SELECT 1' })).toMatchObject({ ok: false, error: { code: 'INVALID' } })
    expect(await calls.call(1, { toString: () => 't1' }, 'db.query', { sql: 'SELECT 1' })).toMatchObject({ ok: false, error: { code: 'INVALID' } })
    expect(ran).toEqual([])
    const r = await calls.call(1, 't1', 'db.query', { sql: 'SELECT n FROM t WHERE a = :a', params: { a: 5 }, maxRows: 2 })
    expect(r).toMatchObject({ ok: true, value: { columns: [{ name: 'n', type: 'int4' }], rows: [[1], [2]], truncated: true } })
    expect(ran[0]).toMatchObject({ id: 'c1', options: { readOnly: true, maxRows: 2, parameterValues: { a: '5' }, timeoutMs: 30_000 } })
    calls.closeTab('t1')
    expect(await calls.call(1, 't1', 'ui.setTitle', { title: 'x' })).toMatchObject({ ok: false, error: { code: 'INVALID' } })
  })

  it('refuses two statements, an uninstalled plugin, and a plugin without the read permission', async () => {
    const { host, ran } = fakeHost()
    const calls = new PluginCalls(host)
    await opened(calls)
    expect(await calls.call(1, 't1', 'db.query', { sql: 'SELECT 1; SELECT 2' })).toMatchObject({ ok: false, error: { code: 'REFUSED' } })
    expect(ran).toEqual([])
    const noRead = new PluginCalls(fakeHost({ manifest: manifestOf({ ...JSON.parse(JSON.stringify(MANIFEST)), permissions: [] }) }).host)
    await opened(noRead)
    expect(await noRead.call(1, 't1', 'db.query', { sql: 'SELECT 1' })).toMatchObject({ ok: false, error: { code: 'PERMISSION' } })
    expect(await noRead.call(1, 't1', 'db.schema', {})).toMatchObject({ ok: false, error: { code: 'PERMISSION' } })
    expect(await noRead.call(1, 't1', 'ui.setTitle', { title: 'ok' })).toMatchObject({ ok: true })
    const removed = fakeHost()
    const c2 = new PluginCalls(removed.host)
    await opened(c2)
    ;(removed.host.registry as { runnable: unknown }).runnable = () => undefined
    expect(await c2.call(1, 't1', 'ui.setTitle', { title: 'x' })).toMatchObject({ ok: false, error: { code: 'PERMISSION' } })
  })

  it('maps errors to codes: SQL, REFUSED, TIMEOUT, CANCELLED (closing the tab cancels), DISCONNECTED', async () => {
    let mode = 'sql'
    const { host } = fakeHost({
      runScript: async (_id, sql, options) => {
        if (mode === 'sql') return [{ sql, start: 0, end: 1, durationMs: 1, error: { message: 'relation "x" does not exist', position: 15 } }]
        if (mode === 'refused') throw new ReadOnlyViolationError('Only reads.')
        await new Promise((resolve) => options.signal!.addEventListener('abort', resolve))
        return [{ sql, start: 0, end: 1, durationMs: 1, error: { message: 'canceling statement', code: 'CANCELLED' } }]
      },
    })
    const calls = new PluginCalls(host)
    await opened(calls)
    expect(await calls.call(1, 't1', 'db.query', { sql: 'SELECT * FROM x' })).toEqual({ ok: false, error: { code: 'SQL', message: 'relation "x" does not exist', position: 15 } })
    mode = 'refused'
    expect(await calls.call(1, 't1', 'db.query', { sql: 'SELECT 1' })).toMatchObject({ ok: false, error: { code: 'REFUSED' } })
    mode = 'wait'
    expect(await calls.call(1, 't1', 'db.query', { sql: 'SELECT 1', timeoutMs: 150 })).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } })
    const running = calls.call(1, 't1', 'db.query', { sql: 'SELECT 1', queryId: 'q7' })
    await new Promise((r) => setTimeout(r, 20))
    expect(await calls.call(1, 't1', 'db.cancel', { queryId: 'q7' })).toEqual({ ok: true })
    expect(await running).toMatchObject({ ok: false, error: { code: 'CANCELLED' } })
    const closing = calls.call(1, 't1', 'db.query', { sql: 'SELECT 1' })
    await new Promise((r) => setTimeout(r, 20))
    calls.closeTab('t1')
    expect(await closing).toMatchObject({ ok: false, error: { code: 'CANCELLED' } })
    const down = new PluginCalls(fakeHost({ isOpen: () => false, ensureConnected: async () => Promise.reject(new Error('connect ECONNREFUSED 127.0.0.1:5432')) }).host)
    await opened(down)
    expect(await down.call(1, 't1', 'db.query', { sql: 'SELECT 1' })).toMatchObject({ ok: false, error: { code: 'DISCONNECTED' } })
    for (const answer of [await down.call(1, 't1', 'nope', {})]) expect(PLUGIN_ERROR_CODES).toContain((answer as { error: { code: string } }).error.code)
  })

  it('UI calls come back as instructions for the page; openView only for the plugin’s own views', async () => {
    const { host } = fakeHost()
    const calls = new PluginCalls(host)
    await opened(calls)
    expect(await calls.call(1, 't1', 'ui.openQuery', { sql: 'SELECT 1' })).toEqual({ ok: true, instruction: { kind: 'openQuery', sql: 'SELECT 1' } })
    expect(await calls.call(1, 't1', 'ui.openView', { viewId: 'detail', payload: { id: 1 } })).toEqual({ ok: true, instruction: { kind: 'openView', viewId: 'detail', title: 'Detail', beside: false, payload: { id: 1 } } })
    expect(await calls.call(1, 't1', 'ui.openView', { viewId: 'other' })).toMatchObject({ ok: false, error: { code: 'INVALID' } })
    expect(await calls.call(1, 't1', 'state.set', { value: { page: 2 } })).toEqual({ ok: true, instruction: { kind: 'state', value: { page: 2 } } })
  })

  it('askAssistant only where AI may see data', async () => {
    const allowed = new PluginCalls(fakeHost().host)
    await opened(allowed)
    expect(await allowed.call(1, 't1', 'ui.askAssistant', { text: 'why?' })).toEqual({ ok: true, instruction: { kind: 'askAssistant', text: 'why?' } })
    const refused = new PluginCalls(fakeHost({ assistantAllowed: () => false }).host)
    await opened(refused)
    expect(await refused.call(1, 't1', 'ui.askAssistant', { text: 'why?' })).toMatchObject({ ok: false, error: { code: 'PERMISSION' } })
  })

  it('files: the save dialog decides the path, at most two open, writes append, abort removes', async () => {
    const dir = tmp()
    let n = 0
    const { host } = fakeHost({ saveDialog: async (name) => (name === 'cancel.csv' ? null : join(dir, `${n++}-${name}`)) })
    const calls = new PluginCalls(host)
    await opened(calls)
    expect(await calls.call(1, 't1', 'ui.createFile', { suggestedName: 'cancel.csv' })).toEqual({ ok: true, value: null })
    const a = (await calls.call(1, 't1', 'ui.createFile', { suggestedName: '../a.csv' })) as { value: string }
    expect(a.value).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(JSON.stringify(a)).not.toContain(dir)
    await calls.call(1, 't1', 'file.write', { handle: a.value, text: 'x,' })
    await calls.call(1, 't1', 'file.write', { handle: a.value, text: 'y\n' })
    expect(await calls.call(1, 't1', 'file.close', { handle: a.value })).toEqual({ ok: true })
    expect(readFileSync(join(dir, '0-a.csv'), 'utf8')).toBe('x,y\n')
    expect(await calls.call(1, 't1', 'file.write', { handle: a.value, text: 'z' })).toMatchObject({ ok: false, error: { code: 'INVALID' } })
    const b = (await calls.call(1, 't1', 'ui.createFile', { suggestedName: 'b.csv' })) as { value: string }
    const c = (await calls.call(1, 't1', 'ui.createFile', { suggestedName: 'c.csv' })) as { value: string }
    expect(await calls.call(1, 't1', 'ui.createFile', { suggestedName: 'd.csv' })).toMatchObject({ ok: false, error: { code: 'LIMIT' } })
    await calls.call(1, 't1', 'file.abort', { handle: b.value })
    expect(existsSync(join(dir, '1-b.csv'))).toBe(false)
    calls.closeTab('t1')
    expect(c.value).toBeTruthy()
  })

  it('storage: local per connection, forPlugin across connections, shared in the knowledge base', async () => {
    const kbDir = tmp()
    const { host } = fakeHost({ knowledge: () => new KnowledgeBase(kbDir) })
    const calls = new PluginCalls(host)
    const r = await opened(calls)
    expect(r.sharedStorage).toBe(true)
    expect(await calls.call(1, 't1', 'storage.local.set', { key: 'filter', value: { level: 'error' } })).toEqual({ ok: true })
    expect(await calls.call(1, 't1', 'storage.local.get', { key: 'filter' })).toEqual({ ok: true, value: { level: 'error' } })
    expect(await calls.call(1, 't1', 'storage.plugin.get', { key: 'filter' })).toEqual({ ok: true, value: undefined })
    expect(await calls.call(1, 't1', 'storage.shared.set', { key: 'notes', value: ['a'] })).toEqual({ ok: true })
    expect(readFileSync(join(kbDir, 'plugins/example.hello/notes.json'), 'utf8')).toBe('[\n  "a"\n]\n')
    expect(await calls.call(1, 't1', 'storage.shared.keys', {})).toEqual({ ok: true, value: ['notes'] })
    const none = new PluginCalls(fakeHost().host)
    await opened(none)
    expect(await none.call(1, 't1', 'storage.shared.get', { key: 'notes' })).toMatchObject({ ok: false, error: { code: 'LIMIT' } })
    // A shared file that can't be read (a folder in its place, too large) is a sentence without the folder's path.
    mkdirSync(join(kbDir, 'plugins/example.hello/dir.json'))
    const unreadable = await calls.call(1, 't1', 'storage.shared.get', { key: 'dir' })
    expect(unreadable).toMatchObject({ ok: false, error: { code: 'UNKNOWN', message: 'The shared value dir could not be read.' } })
    writeFileSync(join(kbDir, 'plugins/example.hello/big.json'), `"${'x'.repeat(4 * 1024 * 1024)}"`)
    expect(await calls.call(1, 't1', 'storage.shared.get', { key: 'big' })).toMatchObject({ ok: false, error: { code: 'LIMIT', message: 'The shared value big is larger than 4 MB (the file was edited by hand?).' } })
  })

  it('only the tab in front may touch the clipboard, open tabs, ask the assistant or open a save dialog', async () => {
    let focused = true
    const copied: string[] = []
    let dialogs = 0
    const { host } = fakeHost({ windowFocused: () => focused, copyText: (t) => void copied.push(t), saveDialog: async () => (dialogs++, null) })
    const calls = new PluginCalls(host)
    await opened(calls, { visible: false })
    const gestures: [string, object][] = [
      ['ui.copyText', { text: 'x' }],
      ['ui.askAssistant', { text: 'why?' }],
      ['ui.openQuery', { sql: 'SELECT 1' }],
      ['ui.openTable', { name: 't' }],
      ['ui.openView', { viewId: 'detail' }],
      ['ui.createFile', { suggestedName: 'a.csv' }],
    ]
    for (const [method, args] of gestures) expect(await calls.call(1, 't1', method, args), method).toMatchObject({ ok: false, error: { code: 'PERMISSION' } })
    // Other calls still work in the background (a view keeps loading its data).
    expect(await calls.call(1, 't1', 'db.query', { sql: 'SELECT 1' })).toMatchObject({ ok: true })
    calls.setVisible(2, 't1', true)
    expect(await calls.call(1, 't1', 'ui.copyText', { text: 'x' })).toMatchObject({ ok: false, error: { code: 'PERMISSION' } })
    calls.setVisible(1, 't1', true)
    focused = false
    expect(await calls.call(1, 't1', 'ui.copyText', { text: 'x' })).toMatchObject({ ok: false, error: { code: 'PERMISSION' } })
    focused = true
    for (const [method, args] of gestures) expect(await calls.call(1, 't1', method, args), method).toMatchObject({ ok: true })
    expect(copied).toEqual(['x'])
    expect(dialogs).toBe(1)
  })

  it('rate limits: tab-opening calls 10 per 10 s (LIMIT), toasts 5 per 10 s (the rest dropped quietly), texts bounded and cleaned', async () => {
    vi.useFakeTimers({ now: 1_000_000, toFake: ['Date'] })
    try {
      const calls = new PluginCalls(fakeHost().host)
      await opened(calls)
      for (let i = 0; i < 10; i++) expect(await calls.call(1, 't1', i % 2 ? 'ui.openTable' : 'ui.openQuery', i % 2 ? { name: 't' } : { sql: 'SELECT 1' })).toMatchObject({ ok: true })
      expect(await calls.call(1, 't1', 'ui.openView', { viewId: 'detail' })).toMatchObject({ ok: false, error: { code: 'LIMIT' } })
      vi.setSystemTime(1_000_000 + 10_001)
      expect(await calls.call(1, 't1', 'ui.openView', { viewId: 'detail' })).toMatchObject({ ok: true, instruction: { kind: 'openView' } })
      const toasts = []
      for (let i = 0; i < 8; i++) toasts.push(await calls.call(1, 't1', 'ui.toast', { message: `n${i}` }))
      expect(toasts.filter((t) => 'instruction' in t && t.instruction)).toHaveLength(5)
      expect(toasts.every((t) => t.ok)).toBe(true)
      vi.setSystemTime(1_000_000 + 20_002)
      const long = (await calls.call(1, 't1', 'ui.toast', { message: `\u202eevil\u0007 ${'x'.repeat(500)}` })) as { instruction: { message: string } }
      expect(long.instruction.message).toHaveLength(300)
      expect(long.instruction.message.startsWith('evil x')).toBe(true)
      const title = (await calls.call(1, 't1', 'ui.setTitle', { title: `\u2066Bank\u2069 ${'y'.repeat(200)}` })) as { instruction: { title: string } }
      expect(title.instruction.title).toHaveLength(80)
      expect(title.instruction.title.startsWith('Bank y')).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('one save dialog at a time, whichever tab asks', async () => {
    let answer: (p: string | null) => void = () => {}
    const { host } = fakeHost({ saveDialog: () => new Promise((r) => (answer = r)) })
    const calls = new PluginCalls(host)
    await opened(calls)
    await calls.openTab({ tabId: 't2', owner: 1, pluginId: 'example.hello', viewId: 'main', connectionId: 'c1', visible: true }, () => 'ok')
    const first = calls.call(1, 't1', 'ui.createFile', { suggestedName: 'a.csv' })
    await new Promise((r) => setTimeout(r, 5))
    expect(await calls.call(1, 't2', 'ui.createFile', { suggestedName: 'b.csv' })).toMatchObject({ ok: false, error: { code: 'LIMIT' } })
    answer(null)
    expect(await first).toEqual({ ok: true, value: null })
    const again = calls.call(1, 't2', 'ui.createFile', { suggestedName: 'b.csv' })
    await new Promise((r) => setTimeout(r, 5))
    answer(null)
    expect(await again).toEqual({ ok: true, value: null })
  })

  it('at most 20 statements of one tab wait or run; the 21st is LIMIT, and the count goes down as they end', async () => {
    const release: (() => void)[] = []
    const { host } = fakeHost({
      runScript: async (_id, sql) => {
        await new Promise<void>((r) => release.push(r))
        return [{ sql, start: 0, end: 1, durationMs: 1, results: [] }]
      },
    })
    const calls = new PluginCalls(host)
    await opened(calls)
    const runs = Array.from({ length: PLUGIN_TAB_LIMITS.pendingStatements }, () => calls.call(1, 't1', 'db.query', { sql: 'SELECT 1' }))
    await new Promise((r) => setTimeout(r, 5))
    expect(await calls.call(1, 't1', 'db.query', { sql: 'SELECT 1' })).toMatchObject({ ok: false, error: { code: 'LIMIT' } })
    // (Three run at a time on a connection: the others wait in its line and count too.)
    let done = false
    void Promise.all(runs).then(() => (done = true))
    while (!done) {
      for (const r of release.splice(0)) r()
      await new Promise((r) => setTimeout(r, 1))
    }
    for (const r of await Promise.all(runs)) expect(r).toMatchObject({ ok: true })
    const after = calls.call(1, 't1', 'db.query', { sql: 'SELECT 1' })
    await new Promise((r) => setTimeout(r, 5))
    release.shift()!()
    expect(await after).toMatchObject({ ok: true })
  })

  it('values: depth and size are bounded while walking; __proto__ and constructor keys stay plain data', async () => {
    let deep: unknown = 1
    for (let i = 0; i < 100_000; i++) deep = [deep]
    expect(() => jsonData(deep, 'The state', 256 * 1024)).toThrow(/nested more than 64/)
    // Refused while walking, before it is serialized: 64 strings of 1 MB.
    const wide = Array.from({ length: 64 }, () => 'x'.repeat(1024 * 1024))
    const stringify = vi.spyOn(JSON, 'stringify')
    expect(() => jsonData(wide, 'The payload', 256 * 1024)).toThrow(/larger than 256 KB/)
    expect(stringify).not.toHaveBeenCalled()
    stringify.mockRestore()
    expect(() => jsonData('['.repeat(1024 * 1024), 'The payload', 256 * 1024)).toThrow(/larger than 256 KB/)

    const hostile = JSON.parse('{"__proto__": {"polluted": 1}, "constructor": {"prototype": {"polluted": 2}}}') as object
    const kbDir = tmp()
    const { host, ran } = fakeHost({ knowledge: () => new KnowledgeBase(kbDir) })
    const calls = new PluginCalls(host)
    await opened(calls, { payload: hostile, state: hostile })
    for (const scope of ['local', 'plugin', 'shared']) {
      expect(await calls.call(1, 't1', `storage.${scope}.set`, { key: 'v', value: hostile })).toEqual({ ok: true })
      const back = (await calls.call(1, 't1', `storage.${scope}.get`, { key: 'v' })) as { value: object }
      expect(Object.hasOwn(back.value, '__proto__')).toBe(true)
      expect(Object.getPrototypeOf(back.value)).toBe(Object.prototype)
    }
    expect(await calls.call(1, 't1', 'state.set', { value: hostile })).toMatchObject({ ok: true })
    expect(await calls.call(1, 't1', 'ui.openView', { viewId: 'detail', payload: hostile })).toMatchObject({ ok: true })
    expect(await calls.call(1, 't1', 'db.query', { sql: 'SELECT :a', params: JSON.parse('{"__proto__": "x"}') as object })).toMatchObject({ ok: false, error: { code: 'INVALID' } })
    expect(await calls.call(1, 't1', 'db.query', { sql: 'SELECT :constructor', params: { constructor: 'c' } })).toMatchObject({ ok: true })
    expect(Object.getPrototypeOf(ran.at(-1)!.options.parameterValues)).toBe(null)
    expect(await calls.call(1, 't1', 'storage.local.set', JSON.parse('{"key": "a", "value": 1, "__proto__": {"key": "../x"}}') as object)).toMatchObject({ ok: false, error: { code: 'INVALID' } })
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined()
  })

  it('connects on demand only from the tab in front, never a connection the user disconnected, never with a password prompt', async () => {
    let open = false
    let userOff = false
    let connects = 0
    let fail: Error | undefined
    const { host } = fakeHost({
      isOpen: () => open,
      userDisconnected: () => userOff,
      ensureConnected: async () => {
        connects++
        if (fail) throw fail
        open = true
      },
    })
    const calls = new PluginCalls(host)
    await opened(calls, { visible: false })
    expect(await calls.call(1, 't1', 'db.query', { sql: 'SELECT 1' })).toMatchObject({ ok: false, error: { code: 'DISCONNECTED' } })
    expect(await calls.call(1, 't1', 'db.schema', {})).toMatchObject({ ok: false, error: { code: 'DISCONNECTED' } })
    expect(connects).toBe(0)
    calls.setVisible(1, 't1', true)
    userOff = true
    expect(await calls.call(1, 't1', 'db.query', { sql: 'SELECT 1' })).toMatchObject({ ok: false, error: { code: 'DISCONNECTED', message: 'Disconnected by you: connect it again in the app.' } })
    expect(connects).toBe(0)
    userOff = false
    fail = Object.assign(new Error('password authentication failed'), { code: 'PASSWORD_REQUIRED' })
    expect(await calls.call(1, 't1', 'db.query', { sql: 'SELECT 1' })).toMatchObject({ ok: false, error: { code: 'DISCONNECTED', message: expect.stringMatching(/needs a password/) } })
    fail = undefined
    expect(await calls.call(1, 't1', 'db.query', { sql: 'SELECT 1' })).toMatchObject({ ok: true })
    expect(connects).toBe(2)
  })

  it('a statement that finishes after the deadline or a cancel is TIMEOUT or CANCELLED, not an answer', async () => {
    const { host } = fakeHost({
      runScript: async (_id, sql, options) => {
        await new Promise((resolve) => options.signal!.addEventListener('abort', resolve))
        await new Promise((r) => setTimeout(r, 20))
        // (A driver that ignores the abort and returns rows anyway.)
        return [{ sql, start: 0, end: 1, durationMs: 1, results: [{ fields: [{ name: 'n' }], rows: [[1]], rowCount: 1, durationMs: 1 } as never] }]
      },
    })
    const calls = new PluginCalls(host)
    await opened(calls)
    expect(await calls.call(1, 't1', 'db.query', { sql: 'SELECT 1', timeoutMs: 100 })).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } })
    const running = calls.call(1, 't1', 'db.query', { sql: 'SELECT 1', queryId: 'q1' })
    await new Promise((r) => setTimeout(r, 10))
    await calls.call(1, 't1', 'db.cancel', { queryId: 'q1' })
    expect(await running).toMatchObject({ ok: false, error: { code: 'CANCELLED' } })
  })

  it('a slow connect attempt does not hold the query past its deadline, and the slot is free again', async () => {
    let open = false
    const { host } = fakeHost({ isOpen: () => open, ensureConnected: () => new Promise(() => {}) })
    const calls = new PluginCalls(host)
    await opened(calls)
    const started = Date.now()
    const answers = await Promise.all([1, 2, 3, 4].map(() => calls.call(1, 't1', 'db.query', { sql: 'SELECT 1', timeoutMs: 150 })))
    for (const a of answers) expect(a).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } })
    expect(Date.now() - started).toBeLessThan(1000)
    open = true
    expect(await calls.call(1, 't1', 'db.query', { sql: 'SELECT 1', timeoutMs: 150 })).toMatchObject({ ok: true })
  })

  it('files: at most 4 GB each; a failed write closes the file and says so', async () => {
    const dir = tmp()
    const { host } = fakeHost({ saveDialog: async (name) => join(dir, name) })
    const calls = new PluginCalls(host)
    await opened(calls)
    const saved = PLUGIN_TAB_LIMITS.fileBytes
    PLUGIN_TAB_LIMITS.fileBytes = 10
    try {
      const a = (await calls.call(1, 't1', 'ui.createFile', { suggestedName: 'a.csv' })) as { value: string }
      expect(await calls.call(1, 't1', 'file.write', { handle: a.value, text: '12345678' })).toEqual({ ok: true })
      expect(await calls.call(1, 't1', 'file.write', { handle: a.value, text: '123' })).toMatchObject({ ok: false, error: { code: 'LIMIT', message: 'A file is at most 4 GB.' } })
      expect(await calls.call(1, 't1', 'file.close', { handle: a.value })).toEqual({ ok: true })
    } finally {
      PLUGIN_TAB_LIMITS.fileBytes = saved
    }
    const probe = await openFile(join(dir, 'probe'), 'w')
    const proto = Object.getPrototypeOf(probe) as { appendFile: (...a: unknown[]) => Promise<void> }
    await probe.close()
    const spy = vi.spyOn(proto, 'appendFile').mockRejectedValueOnce(Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }))
    try {
      const b = (await calls.call(1, 't1', 'ui.createFile', { suggestedName: 'b.csv' })) as { value: string }
      expect(await calls.call(1, 't1', 'file.write', { handle: b.value, text: 'x' })).toMatchObject({ ok: false, error: { code: 'UNKNOWN', message: 'The file could not be written, so it was closed.' } })
      expect(await calls.call(1, 't1', 'file.write', { handle: b.value, text: 'x' })).toMatchObject({ ok: false, error: { code: 'INVALID' } })
      // The usual catch block (abort, or close) after a failed write works quietly; abort removes what was written.
      expect(existsSync(join(dir, 'b.csv'))).toBe(true)
      expect(await calls.call(1, 't1', 'file.abort', { handle: b.value })).toEqual({ ok: true })
      expect(existsSync(join(dir, 'b.csv'))).toBe(false)
      expect(await calls.call(1, 't1', 'file.abort', { handle: b.value })).toMatchObject({ ok: false, error: { code: 'INVALID' } })
    } finally {
      spy.mockRestore()
    }
    const spy2 = vi.spyOn(proto, 'appendFile').mockRejectedValue(Object.assign(new Error('EIO'), { code: 'EIO' }))
    try {
      const c = (await calls.call(1, 't1', 'ui.createFile', { suggestedName: 'c.csv' })) as { value: string }
      expect(await calls.call(1, 't1', 'file.write', { handle: c.value, text: 'x' })).toMatchObject({ ok: false, error: { code: 'UNKNOWN' } })
      expect(await calls.call(1, 't1', 'file.close', { handle: c.value })).toEqual({ ok: true })
      expect(existsSync(join(dir, 'c.csv'))).toBe(true)
      // Remembered for a while only (16 per tab): the oldest is forgotten.
      const handles: string[] = []
      for (let i = 0; i < 17; i++) {
        const h = (await calls.call(1, 't1', 'ui.createFile', { suggestedName: `f${i}.csv` })) as { value: string }
        await calls.call(1, 't1', 'file.write', { handle: h.value, text: 'x' })
        handles.push(h.value)
      }
      expect(await calls.call(1, 't1', 'file.close', { handle: handles[0] })).toMatchObject({ ok: false, error: { code: 'INVALID' } })
      expect(await calls.call(1, 't1', 'file.close', { handle: handles[16] })).toEqual({ ok: true })
    } finally {
      spy2.mockRestore()
    }
  })

  it('errors never carry the host, user, port or a path: fixed sentences by kind, SQL errors as they are', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const leak = /10\.1\.2\.3|5432|db\.internal|admin|bastion|\/Users|secret|dbm-plugin-calls-/
    try {
      const connectFailures: [unknown, RegExp][] = [
        [Object.assign(new Error('connect ECONNREFUSED 10.1.2.3:5432'), { code: 'ECONNREFUSED' }), /can’t be reached/],
        [Object.assign(new Error('getaddrinfo ENOTFOUND db.internal'), { code: 'ENOTFOUND' }), /can’t be reached/],
        [Object.assign(new Error('password authentication failed for user "admin"'), { code: '28P01' }), /refused the sign-in/],
        [Object.assign(new Error('password authentication failed for user "admin"'), { code: 'PASSWORD_REQUIRED' }), /needs a password/],
        [Object.assign(new Error("Hostname/IP does not match certificate's altnames: Host: db.internal."), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }), /TLS or SSH/],
        [new Error('The SSH tunnel through bastion.internal:22 is not working: timed out'), /TLS or SSH/],
        [new Error("database \"secret\" does not exist (db.internal as admin)"), /connecting failed/],
      ]
      for (const [failure, expected] of connectFailures) {
        const calls = new PluginCalls(fakeHost({ isOpen: () => false, ensureConnected: async () => Promise.reject(failure) }).host)
        await opened(calls)
        for (const method of ['db.query', 'db.schema']) {
          const answer = await calls.call(1, 't1', method, method === 'db.query' ? { sql: 'SELECT 1' } : {})
          expect(answer, String(failure)).toMatchObject({ ok: false, error: { code: 'DISCONNECTED', message: expect.stringMatching(expected) } })
          expect(JSON.stringify(answer)).not.toMatch(leak)
        }
      }
      const thrown: [unknown, string][] = [
        [new ConnectionLostError(), 'DISCONNECTED'],
        [Object.assign(new Error('read ECONNRESET 10.1.2.3:5432'), { code: 'ECONNRESET' }), 'DISCONNECTED'],
        [Object.assign(new Error("ELOOP: too many symbolic links encountered, open '/Users/admin/secret/file.csv'"), { code: 'ELOOP' }), 'UNKNOWN'],
      ]
      for (const [failure, code] of thrown) {
        const calls = new PluginCalls(fakeHost({ runScript: async () => Promise.reject(failure) }).host)
        await opened(calls)
        const answer = await calls.call(1, 't1', 'db.query', { sql: 'SELECT 1' })
        expect(answer).toMatchObject({ ok: false, error: { code } })
        expect(JSON.stringify(answer)).not.toMatch(leak)
      }
      const outcome = new PluginCalls(fakeHost({ runScript: async (_id, sql) => [{ sql, start: 0, end: 1, durationMs: 1, error: { message: 'Connection terminated: db.internal:5432', code: 'ECONNRESET' } }] }).host)
      await opened(outcome)
      const lost = await outcome.call(1, 't1', 'db.query', { sql: 'SELECT 1' })
      expect(lost).toMatchObject({ ok: false, error: { code: 'DISCONNECTED' } })
      expect(JSON.stringify(lost)).not.toMatch(leak)
      // (A query can ask the database for its user; its own errors stay as they are.)
      const sql = new PluginCalls(fakeHost({ runScript: async (_id, text) => [{ sql: text, start: 0, end: 1, durationMs: 1, error: { message: 'permission denied for table admin_audit', code: '42501' } }] }).host)
      await opened(sql)
      expect(await sql.call(1, 't1', 'db.query', { sql: 'SELECT 1' })).toEqual({ ok: false, error: { code: 'SQL', message: 'permission denied for table admin_audit' } })

      // The save dialog chose a link (O_NOFOLLOW refuses it): the path stays in main.
      const dir = mkdtempSync(join(tmpdir(), 'dbm-plugin-calls-secret-'))
      symlinkSync(join(dir, 'elsewhere.csv'), join(dir, 'link.csv'))
      const files = fakeHost({ saveDialog: async () => join(dir, 'link.csv') })
      const fileCalls = new PluginCalls(files.host)
      await opened(fileCalls)
      const created = await fileCalls.call(1, 't1', 'ui.createFile', { suggestedName: 'link.csv' })
      expect(created).toEqual({ ok: false, error: { code: 'UNKNOWN', message: 'The file could not be opened for writing.' } })
      // The plugin's data folder can't be made (a file is in the way): no path either.
      writeFileSync(join(files.data, 'plugin-data'), 'x')
      const stored = await fileCalls.call(1, 't1', 'storage.plugin.set', { key: 'a', value: 1 })
      expect(stored).toEqual({ ok: false, error: { code: 'UNKNOWN', message: 'The storage could not be written.' } })
      expect(JSON.stringify(await fileCalls.call(1, 't1', 'storage.plugin.get', { key: 'a' }))).not.toMatch(leak)
      expect(PLUGIN_UNEXPECTED).not.toMatch(leak)
    } finally {
      warn.mockRestore()
    }
  })
})
