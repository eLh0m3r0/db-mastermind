import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it } from 'vitest'
import { MysqlDriver } from '../src/drivers/mysql.js'

// MySQL / MariaDB short-lived sessions (script-, copy-, explain-) borrow a connection from the bounded pool and give it
// back: the session's 'error' listener must go with the session, or the same pooled connection collects one per
// borrowing (MaxListenersExceededWarning after ten). A stand-in pool lends one connection, as a quiet pool does.
// (The real servers are checked for PostgreSQL in postgres-sessions.integration.test.ts.)
function fakePool() {
  const connection = new EventEmitter()
  // mysql2's PoolConnection keeps a listener of its own.
  connection.once('error', () => {})
  const lent = { borrowed: 0, released: 0, destroyed: 0 }
  const conn = {
    connection,
    threadId: 7,
    query: async () => [[], []],
    release: () => void lent.released++,
    destroy: () => void lent.destroyed++,
  }
  return { pool: { getConnection: async () => (lent.borrowed++, conn) }, connection, lent }
}

const warnings: Error[] = []
const onWarning = (w: Error) => void (w.name === 'MaxListenersExceededWarning' && warnings.push(w))
process.on('warning', onWarning)
afterEach(() => void (warnings.length = 0))

describe('MySQL sessions on pooled connections', () => {
  it('a script-/copy-/explain- session leaves no error listener behind', async () => {
    const driver = new MysqlDriver({ id: 'm', name: 'm', driver: 'mysql' })
    const { pool, connection, lent } = fakePool()
    Object.assign(driver as unknown as Record<string, unknown>, { pool, sessionPool: pool })
    const acquire = (session: string) => (driver as unknown as { acquire(s: string): Promise<unknown> }).acquire(session)
    const before = connection.listenerCount('error')
    for (let i = 0; i < 40; i++) {
      for (const kind of ['script', 'copy', 'explain']) {
        await acquire(`${kind}-${i}`)
        expect(connection.listenerCount('error')).toBe(before + 1)
        await driver.releaseSession(`${kind}-${i}`)
      }
    }
    expect(lent).toMatchObject({ borrowed: 120, released: 120, destroyed: 0 })
    expect(connection.listenerCount('error')).toBe(before)
    await new Promise((r) => setImmediate(r))
    expect(warnings).toEqual([])
  })

  it('a session whose connection fails: destroyed, its listener gone, nothing thrown', async () => {
    const driver = new MysqlDriver({ id: 'm', name: 'm', driver: 'mysql' })
    const { pool, connection, lent } = fakePool()
    Object.assign(driver as unknown as Record<string, unknown>, { pool, sessionPool: pool })
    await (driver as unknown as { acquire(s: string): Promise<unknown> }).acquire('script-lost')
    connection.emit('error', new Error('Connection lost: The server closed the connection.'))
    expect(lent.destroyed).toBe(1)
    expect(connection.listenerCount('error')).toBe(0)
    expect(driver.serverSessionIds()).toEqual({})
  })
})
