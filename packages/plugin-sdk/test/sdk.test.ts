import { MessageChannel, type MessagePort } from 'node:worker_threads'
import { afterAll, describe, expect, it } from 'vitest'

// sdk.js as a frame loads it, with a stand-in window and document: the app's side of the port is a Node MessagePort,
// whose structured clone refuses functions as a browser's does.
const handlers = new Map<string, (event: unknown) => void>()
const parent = {}
const fakeWindow = { parent, addEventListener: (type: string, fn: (event: unknown) => void) => handlers.set(type, fn) }
Object.assign(globalThis, { window: fakeWindow, document: { documentElement: { lang: '', setAttribute() {}, removeAttribute() {} } } })
const sdk = (await import('../sdk.js')) as { default: DbmLike; DbmError: new (e: unknown) => Error & { code: string; position?: number } }
const dbm = sdk.default

interface DbmLike {
  ready: Promise<unknown>
  db: { query(sql: string): Promise<unknown> }
  ui: { setTitle(t: string): void; copyText(t: unknown): Promise<void> }
  storage: { local: { set(k: string, v: unknown): Promise<void>; get(k: string): Promise<unknown> } }
}

const channel = new MessageChannel()
const app: MessagePort = channel.port2
const received: { id?: number; method?: string; type?: string }[] = []
app.on('message', (m: { id?: number; method?: string; type?: string }) => {
  received.push(m)
  if (typeof m.id === 'number') app.postMessage({ id: m.id, ok: true, value: m.method })
})
afterAll(() => {
  channel.port1.close()
  app.close()
})
const settle = () => new Promise((r) => setTimeout(r, 30))

describe('plugin SDK (sdk.js)', () => {
  it('a value the port can’t carry fails that call alone as INVALID, queued before the handshake or sent after it', async () => {
    // Before the app's port arrives: three calls queue, the middle one carries a function.
    const first = dbm.db.query('SELECT 1')
    const bad = dbm.storage.local.set('a', { run: () => 1 })
    dbm.ui.setTitle('after')
    const last = dbm.storage.local.get('b')
    handlers.get('message')!({ source: parent, data: { type: 'dbm:init' }, ports: [channel.port1] })
    // (Node's MessagePort answers through onmessage like a browser's.)
    await expect(bad).rejects.toMatchObject({ name: 'DbmError', code: 'INVALID', message: 'The value can’t be sent: it must be plain data.' })
    expect(await first).toBe('db.query')
    expect(await last).toBe('storage.local.get')
    await settle()
    expect(received.map((m) => m.type ?? m.method)).toEqual(['ready', 'db.query', 'ui.setTitle', 'storage.local.get'])

    // After the handshake: the same, and the calls after it go on.
    const sent = received.length
    await expect(dbm.ui.copyText(() => 'x')).rejects.toMatchObject({ code: 'INVALID' })
    expect(await dbm.storage.local.get('c')).toBe('storage.local.get')
    await settle()
    expect(received.slice(sent).map((m) => m.method)).toEqual(['storage.local.get'])
  })

  it('DbmError: the app’s answers, and a plugin’s own (new DbmError(text) is UNKNOWN)', () => {
    const own = new sdk.DbmError('Nothing to show')
    expect(own).toBeInstanceOf(Error)
    expect(own).toMatchObject({ name: 'DbmError', message: 'Nothing to show', code: 'UNKNOWN' })
    expect(own.position).toBeUndefined()
    expect(new sdk.DbmError({ code: 'SQL', message: 'syntax error', position: 7 })).toMatchObject({ code: 'SQL', message: 'syntax error', position: 7 })
    expect(new sdk.DbmError(undefined)).toMatchObject({ code: 'UNKNOWN', message: 'Unknown error' })
  })
})
