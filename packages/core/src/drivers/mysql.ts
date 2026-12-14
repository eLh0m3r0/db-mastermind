import type { Connection as CallbackConnection } from 'mysql2'
import mysql from 'mysql2/promise'
import type { FieldPacket, Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise'
import net from 'node:net'
import tls from 'node:tls'
import { noTlsOnServer } from '../tls.js'
import { mariadbDialect, mysqlDialect } from '../dialect.js'
import {
  checkAffected, batchesFromEvents,
  ConnectionLostError,
  elapsed,
  isShortLivedSession,
  QueryCancelledError,
  ReadOnlyViolationError,
  SessionTransactions,
  type DatabaseDriver,
  type IntrospectOptions,
  type StreamBatch,
  type StreamOptions,
} from '../driver.js'
import type { BuiltQuery } from '../filters.js'
import { openSshTunnel, type SshTunnel } from '../ssh.js'
import type {
  ConnectionConfig,
  QueryOptions,
  QueryResult,
  ResultField,
  IndexInfo,
  SchemaSnapshot,
  ServerInfo,
  TableInfo,
  TransactionState,
} from '../types.js'
import { normalizeValue } from '../values.js'

const SYSTEM_SCHEMAS = ['mysql', 'information_schema', 'performance_schema', 'sys']

const TYPE_NAMES: Record<number, string> = Object.fromEntries(
  Object.entries((mysql as unknown as { Types: Record<string, number> }).Types ?? {}).map(([name, code]) => [
    code,
    name.toLowerCase(),
  ]),
)

type RawRow = Record<string, unknown>

/**
 * A column default as SQL. MySQL's catalog gives a literal bare (`pending`) and an expression without its
 * parentheses (`uuid()`); MariaDB's already gives SQL (`'pending'`). Everything else here (DDL, compare, the
 * model) expects SQL, as the other databases report it.
 */
export function mysqlDefaultSql(raw: string, extra: string, mariadb: boolean): string {
  if (mariadb) return raw
  if (/^(current_timestamp|now)(\(\d*\))?$/i.test(raw)) return raw
  if (/default_generated/i.test(extra)) return /^\(.*\)$/s.test(raw) ? raw : `(${raw})`
  if (/^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(raw) || /^(b'[01]*'|0x[0-9a-f]+)$/i.test(raw)) return raw
  return `'${raw.replaceAll('\\', '\\\\').replaceAll("'", "''")}'`
}

/** Driver for MySQL and MariaDB (same wire protocol, slightly different catalogs). */
export class MysqlDriver implements DatabaseDriver {
  readonly dialect
  private pool?: Pool
  private tunnel?: SshTunnel
  private sessions = new Map<string, PoolConnection>()
  private sessionPool?: Pool

  constructor(readonly config: ConnectionConfig) {
    this.dialect = config.driver === 'mariadb' ? mariadbDialect : mysqlDialect
  }

  async connect(): Promise<void> {
    const host = this.config.host ?? 'localhost'
    const port = this.config.port ?? 3306
    if (this.config.ssh?.enabled) this.tunnel = await openSshTunnel(this.config.ssh, host, port)
    const tunnel = this.tunnel
    const mode = this.config.ssl?.mode ?? 'disable'
    const makePool = (tls: boolean, connectionLimit = 6) =>
      mysql.createPool({
        // Through a tunnel the socket goes to its local end while mysql2 keeps the real host name, which TLS
        // verification (verify-full) checks the certificate against.
        host,
        port,
        ...(tunnel ? { stream: () => net.connect(tunnel.localPort, tunnel.localHost) } : {}),
        user: this.config.user,
        password: this.config.password,
        database: this.config.database || undefined,
        ssl:
          tls && mode !== 'disable'
            ? {
                rejectUnauthorized: mode === 'verify-ca' || mode === 'verify-full',
                verifyIdentity: mode === 'verify-full',
                ca: this.config.ssl?.ca || undefined,
                cert: this.config.ssl?.cert || undefined,
                key: this.config.ssl?.key || undefined,
              }
            : undefined,
        connectionLimit,
        connectTimeout: 15_000,
        dateStrings: true,
        supportBigNumbers: true,
        decimalNumbers: false,
        multipleStatements: false,
        enableKeepAlive: true,
        charset: 'utf8mb4',
        // Keep JSON as the exact text the server sent (consistent with other drivers, editable).
        typeCast: (field, next) => {
          if (field.type === 'JSON') return field.string('utf8')
          const value = next()
          // MariaDB reports JSON as BLOB with a json format hint, which mysql2 parses into objects.
          if (
            value !== null &&
            typeof value === 'object' &&
            !Buffer.isBuffer(value) &&
            !(value instanceof Date)
          ) {
            return JSON.stringify(value)
          }
          return value
        },
      })
    // Raw (callback) connections: enforce read-only before a pool hands them out.
    const guard = (pool: Pool) => {
      if (this.config.readOnly) pool.pool.on('connection', (conn) => conn.query('SET SESSION TRANSACTION READ ONLY'))
      return pool
    }
    let tlsUsed = true
    this.pool = guard(makePool(true))
    try {
      const conn = await this.pool.getConnection()
      try {
        // mysql2 checks the name in the certificate only for host names; an IP address passes unchecked.
        if (mode === 'verify-full' && net.isIP(host)) {
          const socket = (conn.connection as unknown as { stream?: { getPeerCertificate?: () => tls.PeerCertificate } }).stream
          const mismatch = tls.checkServerIdentity(host, socket?.getPeerCertificate?.() ?? ({} as tls.PeerCertificate))
          if (mismatch) throw mismatch
        }
      } finally {
        conn.release()
      }
    } catch (err) {
      if (this.config.ssl?.mode !== 'prefer' || !noTlsOnServer(err)) throw err
      await this.pool.end().catch(() => {})
      tlsUsed = false
      this.pool = guard(makePool(false))
      const conn = await this.pool.getConnection()
      conn.release()
    }
    // Editor tabs keep a connection until they close: from a pool without a limit, so nine tabs never starve the
    // grid, the explorer or KILL QUERY (they waited forever on the 6-connection pool).
    this.sessionPool = guard(makePool(tlsUsed, 0))
  }

  async close(): Promise<void> {
    for (const conn of this.sessions.values()) {
      this.forgetSessionListener(conn)
      conn.release()
    }
    this.sessions.clear()
    await this.pool?.end()
    this.pool = undefined
    await this.sessionPool?.end().catch(() => {})
    this.sessionPool = undefined
    await this.tunnel?.close()
    this.tunnel = undefined
  }

  /** Whether any of the pools was made with multipleStatements (never, by makePool: asserted, not assumed). */
  private multipleStatements(): boolean {
    const on = (p: Pool | undefined) => !!(p as unknown as { config?: { connectionConfig?: { multipleStatements?: boolean } } } | undefined)?.config?.connectionConfig?.multipleStatements
    return on(this.pool) || on(this.sessionPool)
  }

  private get activePool(): Pool {
    if (!this.pool) throw new Error('Not connected')
    return this.pool
  }

  private async acquire(session?: string): Promise<{ conn: PoolConnection; release: () => void }> {
    if (!session) {
      const conn = await this.activePool.getConnection()
      return { conn, release: () => conn.release() }
    }
    this.transactions.check(session)
    let conn = this.sessions.get(session)
    if (!conn) {
      // Two first statements of a session at once share the one connection being opened (never two, one orphaned).
      let opening = this.opening.get(session)
      if (!opening) {
        opening = (async () => {
          // Sessions core opens and releases within one call borrow from the bounded pool.
          const c = isShortLivedSession(session) || !this.sessionPool ? await this.activePool.getConnection() : await this.sessionPool.getConnection()
          const onError = () => {
            this.forgetSessionListener(c)
            if (this.sessions.get(session) !== c) return
            this.sessions.delete(session)
            this.serverInTransaction.delete(session)
            this.transactions.dropped(session)
            c.destroy()
          }
          ;(c.connection as unknown as CallbackConnection).on('error', onError)
          this.sessionListeners.set(c, onError)
          // A new connection has no transaction, whatever the last one's OK packet said.
          this.serverInTransaction.delete(session)
          this.sessions.set(session, c)
          return c
        })().finally(() => this.opening.delete(session))
        this.opening.set(session, opening)
      }
      conn = await opening
    }
    return { conn, release: () => {} }
  }

  private opening = new Map<string, Promise<PoolConnection>>()

  /**
   * The 'error' listener a session put on its connection. A script-/copy-/explain- session's connection goes back to
   * the pool and is lent again: the listener goes with the session, or each borrowing adds one more (Node's
   * MaxListenersExceededWarning after ten). mysql2's pool connection keeps its own listener.
   */
  private sessionListeners = new WeakMap<PoolConnection, () => void>()

  private forgetSessionListener(conn: PoolConnection): void {
    const listener = this.sessionListeners.get(conn)
    if (!listener) return
    ;(conn.connection as unknown as CallbackConnection).off('error', listener)
    this.sessionListeners.delete(conn)
  }

  /**
   * SERVER_STATUS_IN_TRANS from the server's last OK packet per session: it follows implicit commits (DDL, LOCK
   * TABLES) and deadlock rollbacks, which parsing the SQL would miss. Reads don't change it.
   */
  private serverInTransaction = new Map<string, boolean>()

  serverSessionIds(): Record<string, string> {
    return Object.fromEntries([...this.sessions].map(([session, conn]) => [session, String(conn.threadId)]))
  }

  async transactionState(session: string): Promise<TransactionState> {
    if (!this.sessions.has(session)) return 'none'
    return (this.serverInTransaction.get(session) ?? this.transactions.isOpen(session)) ? 'open' : 'none'
  }

  async releaseSession(session: string): Promise<void> {
    this.serverInTransaction.delete(session)
    this.transactions.released(session)
    const conn = this.sessions.get(session)
    this.sessions.delete(session)
    if (!conn) return
    await conn.query('ROLLBACK').catch(() => {})
    this.forgetSessionListener(conn)
    // A tab's connection carries its variables, SET options and temporary tables: closed, never lent to the next tab.
    // A guarded run's connection is closed too: named locks (GET_LOCK) and session state go with it.
    if (/^readonly-/.test(session)) conn.destroy()
    else if (isShortLivedSession(session) || !this.sessionPool) conn.release()
    else conn.destroy()
  }

  private async killQuery(threadId: number): Promise<void> {
    await (this.sessionPool ?? this.activePool).query(`KILL QUERY ${Number(threadId)}`).catch(() => {})
  }

  private transactions = new SessionTransactions()

  async execute(sql: string, options: QueryOptions = {}): Promise<QueryResult[]> {
    // One statement per query is the server's own rule while multipleStatements is off: SQL nobody confirmed never
    // runs on a connection where it is on.
    if (options.unconfirmed && this.multipleStatements()) throw new ReadOnlyViolationError('This connection runs several statements in one query: SQL nobody confirmed is not run on it.')
    try {
      return await this.executeTracked(sql, options)
    } catch (err) {
      throw this.tunnel?.explain(err) ?? err
    }
  }

  private async executeTracked(sql: string, options: QueryOptions = {}): Promise<QueryResult[]> {
    const session = options.session
    try {
      const results = await this.executeOnce(sql, options)
      if (session) {
        this.transactions.ran(session, sql)
        const open = this.serverInTransaction.get(session)
        if (open !== undefined) this.transactions.set(session, open)
      }
      return results
    } catch (err) {
      if (!session) throw err
      // A deadlock rolls back the whole transaction (ER_LOCK_DEADLOCK).
      if ((err as { errno?: number }).errno === 1213) {
        this.serverInTransaction.set(session, false)
        this.transactions.set(session, false)
        throw err
      }
      // The connection died under the statement: its transaction is gone; don't let the next one autocommit unnoticed.
      if ((err as { fatal?: boolean }).fatal) {
        const conn = this.sessions.get(session)
        this.sessions.delete(session)
        if (conn) this.forgetSessionListener(conn)
        conn?.destroy()
        this.serverInTransaction.delete(session)
        const open = this.transactions.isOpen(session)
        this.transactions.released(session)
        if (open) throw new ConnectionLostError()
      } else {
        this.transactions.ran(session, sql)
        // A failed statement can still have committed (DDL commits before it runs): ask the server again. `DO 0`'s
        // OK packet carries the current SERVER_STATUS_IN_TRANS.
        // (Not after a cancel: the KILL already settled, and the statement it stopped committed nothing new.)
        if (this.sessions.has(session) && !(err instanceof QueryCancelledError)) {
          await this.executeOnce('DO 0', { session }).catch(() => this.serverInTransaction.delete(session))
          const open = this.serverInTransaction.get(session)
          if (open !== undefined) this.transactions.set(session, open)
        }
      }
      throw err
    }
  }

  /** The last statement of each session: the next one starts only after it, and after its KILL QUERY landed. */
  private sessionTail = new Map<string, Promise<void>>()

  /**
   * A tab's grid load, count, profile and save share its session connection. mysql2 would send a queued statement as
   * soon as the cancelled one ends, and a KILL QUERY that arrives later stops that one instead: a session's statements
   * run one after another, each after the previous one's KILL completed.
   */
  private async executeOnce(sql: string, options: QueryOptions = {}): Promise<QueryResult[]> {
    const session = options.session
    if (!session) return this.executeOnceNow(sql, options)
    const previous = this.sessionTail.get(session)
    let done!: () => void
    const tail = new Promise<void>((resolve) => (done = resolve))
    this.sessionTail.set(session, tail)
    try {
      await previous
      return await this.executeOnceNow(sql, options)
    } finally {
      done()
      if (this.sessionTail.get(session) === tail) this.sessionTail.delete(session)
    }
  }

  private async executeOnceNow(sql: string, options: QueryOptions = {}): Promise<QueryResult[]> {
    if (options.signal?.aborted) throw new QueryCancelledError()
    const { conn, release } = await this.acquire(options.session)
    const threadId = conn.threadId
    const maxRows = options.maxRows ?? Number.POSITIVE_INFINITY
    const start = process.hrtime.bigint()
    let warnings = 0

    try {
      const results = await new Promise<QueryResult[]>((resolve, reject) => {
        const results: QueryResult[] = []
        let current: QueryResult | undefined
        let settled = false
        let stoppedEarly = false
        let cancelled = false
        let killed: Promise<void> = Promise.resolve()

        const finish = async () => {
          if (settled) return
          settled = true
          // Never hand the connection back before a pending KILL QUERY has landed,
          // otherwise it could interrupt the next statement on this connection.
          await killed
          const durationMs = elapsed(start)
          for (const r of results) r.durationMs = durationMs
          resolve(results)
        }
        const onAbort = () => {
          cancelled = true
          killed = this.killQuery(threadId)
        }
        options.signal?.addEventListener('abort', onAbort, { once: true })

        // The callback API streams rows, which lets us stop reading after maxRows.
        const raw = conn.connection as unknown as CallbackConnection
        const query = raw.query({ sql, values: options.params, rowsAsArray: true })
        query.on('fields', (fields: FieldPacket[] | undefined) => {
          // Statements without a result set still emit 'fields' (with undefined).
          if (!fields) return
          current = {
            fields: fields.map((f): ResultField => ({
              name: f.name,
              dataType: TYPE_NAMES[f.columnType ?? f.type ?? -1],
            })),
            rows: [],
            rowCount: 0,
            command: 'SELECT',
            durationMs: 0,
          }
          results.push(current)
        })
        query.on('result', (row: unknown) => {
          if (Array.isArray(row)) {
            if (!current) return
            if (current.rows.length < maxRows) {
              current.rows.push(row.map(normalizeValue))
              current.rowCount = current.rows.length
            } else if (!stoppedEarly) {
              current.truncated = true
              stoppedEarly = true
              killed = this.killQuery(threadId)
            }
            return
          }
          const header = row as ResultSetHeader
          warnings += header.warningStatus ?? 0
          if (options.session && typeof header.serverStatus === 'number') this.serverInTransaction.set(options.session, (header.serverStatus & 1) !== 0)
          current = undefined
          // CALL returns a trailing OK packet after its result sets; don't show it as a separate result.
          if (results.length > 0 && results.at(-1)!.fields.length > 0 && /^\s*call\b/i.test(sql)) return
          results.push({
            fields: [],
            rows: [],
            rowCount: header.affectedRows ?? 0,
            affectedRows: header.affectedRows ?? 0,
            command: sql.trim().split(/\s+/, 1)[0]?.toUpperCase(),
            durationMs: 0,
          })
        })
        query.on('error', (err: Error & { code?: string }) => {
          options.signal?.removeEventListener('abort', onAbort)
          if (stoppedEarly && err.code === 'ER_QUERY_INTERRUPTED') return void finish()
          if (settled) return
          settled = true
          void killed.then(() => reject(cancelled ? new QueryCancelledError() : err))
        })
        query.on('end', () => {
          options.signal?.removeEventListener('abort', onAbort)
          if (cancelled && !settled) {
            settled = true
            void killed.then(() => reject(new QueryCancelledError()))
            return
          }
          void finish()
        })
      })
      // Data truncated, a duplicate skipped by INSERT IGNORE, a NULL turned into a default: the server only says
      // "1 warning" in the OK packet; SHOW WARNINGS (on the same connection) has the text.
      if (warnings > 0) {
        const [rows] = await conn.query<RowDataPacket[]>('SHOW WARNINGS').catch(() => [[] as RowDataPacket[]])
        const messages = rows.map((w) => `${String(w.Level ?? 'Warning').toUpperCase()} ${w.Code ?? ''}: ${w.Message ?? ''}`.replace(' :', ':'))
        if (messages.length && results[0]) results[0].messages = messages
      }
      return results
    } finally {
      release()
    }
  }

  async *stream(sql: string, options: StreamOptions = {}): AsyncGenerator<StreamBatch> {
    if (options.signal?.aborted) throw new QueryCancelledError()
    if (options.unconfirmed && this.multipleStatements()) throw new ReadOnlyViolationError('This connection runs several statements in one query: SQL nobody confirmed is not run on it.')
    const session = options.session
    const conn = session ? (await this.acquire(session)).conn : await this.activePool.getConnection()
    const raw = conn.connection as unknown as CallbackConnection
    const threadId = conn.threadId
    let killed: Promise<void> = Promise.resolve()
    let cancelled = false
    let finished = false
    const onAbort = () => {
      cancelled = true
      killed = this.killQuery(threadId)
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    try {
      yield* batchesFromEvents(
        {
          start: (h) => {
            let seenFields = false
            let firstDone = false
            const query = raw.query({ sql, values: options.params, rowsAsArray: true })
            query.on('fields', (fields: FieldPacket[] | undefined) => {
              if (!fields) return
              // Only the first result set is streamed.
              if (seenFields) firstDone = true
              seenFields = true
              if (!firstDone)
                h.fields(
                  fields.map((f): ResultField => ({
                    name: f.name,
                    dataType: TYPE_NAMES[f.columnType ?? f.type ?? -1],
                  })),
                )
            })
            query.on('result', (row: unknown) => {
              if (Array.isArray(row) && !firstDone) h.row(row.map(normalizeValue))
            })
            query.on('error', (err: Error) => {
              finished = true
              h.error(cancelled ? new QueryCancelledError() : err)
            })
            query.on('end', () => {
              finished = true
              h.end()
            })
          },
          pause: () => raw.pause(),
          resume: () => raw.resume(),
          cancel: () => {
            killed = this.killQuery(threadId)
          },
        },
        options.batchSize ?? 5000,
      )
    } finally {
      options.signal?.removeEventListener('abort', onAbort)
      if (finished) {
        if (!session) conn.release()
      } else {
        // Stopped early: the KILL ends the query server-side; the half-read connection is not reused (a session's
        // goes too, and its transaction with it).
        await killed
        if (session && this.sessions.get(session) === conn) {
          this.sessions.delete(session)
          this.serverInTransaction.delete(session)
          this.transactions.released(session)
        }
        conn.destroy()
      }
    }
  }

  async transaction(statements: BuiltQuery[], options: { lockTimeoutMs?: number } = {}): Promise<number[]> {
    const conn = await this.activePool.getConnection()
    // Session-wide in MySQL: set back before the connection returns to the pool.
    const wait = options.lockTimeoutMs ? Math.max(1, Math.round(options.lockTimeoutMs / 1000)) : undefined
    try {
      if (wait) await conn.query(`SET SESSION innodb_lock_wait_timeout = ${wait}`)
      await conn.beginTransaction()
      const affected: number[] = []
      for (const s of statements) {
        const [r] = await conn.query<ResultSetHeader>(s.sql, s.params)
        affected.push(checkAffected(s, r.affectedRows ?? 0))
      }
      await conn.commit()
      return affected
    } catch (err) {
      await conn.rollback().catch(() => {})
      throw err
    } finally {
      if (wait) await conn.query('SET SESSION innodb_lock_wait_timeout = DEFAULT').catch(() => conn.destroy())
      conn.release()
    }
  }

  async serverInfo(): Promise<ServerInfo> {
    const [rows] = await this.activePool.query<RowDataPacket[]>('SELECT VERSION() AS v, @@SESSION.sql_mode AS m')
    const v = String(rows[0]?.v ?? '')
    const mode = String(rows[0]?.m ?? '')
    return { product: /mariadb/i.test(v) ? 'MariaDB' : 'MySQL', version: v.split('-')[0] ?? v, sqlModes: { noBackslashEscapes: /NO_BACKSLASH_ESCAPES/i.test(mode), ansiQuotes: /ANSI_QUOTES/i.test(mode) } }
  }

  async listDatabases(): Promise<string[]> {
    const [rows] = await this.activePool.query<RowDataPacket[]>('SHOW DATABASES')
    return rows
      .map((r) => String(Object.values(r)[0]))
      .filter((d) => !SYSTEM_SCHEMAS.includes(d.toLowerCase()))
  }

  private async rows(sql: string, params: unknown[] = []): Promise<RawRow[]> {
    const [rows] = await this.activePool.query<RowDataPacket[]>(sql, params)
    return rows as RawRow[]
  }

  async introspect(options: IntrospectOptions = {}): Promise<SchemaSnapshot> {
    const [meta] = await this.rows('SELECT DATABASE() AS db')
    const currentDb = (meta?.db as string | null) ?? undefined
    let schemas = options.schemas
    if (!schemas?.length) schemas = currentDb ? [currentDb] : await this.listDatabases()
    if (schemas.length === 0) {
      return {
        database: currentDb,
        schemas: [],
        tables: [],
        routines: [],
        capturedAt: new Date().toISOString(),
      }
    }
    const inList = schemas.map(() => '?').join(', ')

    const [tables, columns, fks, stats, routines] = await Promise.all([
      this.rows(
        `SELECT t.TABLE_SCHEMA AS s, t.TABLE_NAME AS t, t.TABLE_TYPE AS type, t.TABLE_COMMENT AS comment, t.TABLE_ROWS AS est,
                v.VIEW_DEFINITION AS definition
           FROM information_schema.TABLES t
           LEFT JOIN information_schema.VIEWS v ON v.TABLE_SCHEMA = t.TABLE_SCHEMA AND v.TABLE_NAME = t.TABLE_NAME
          WHERE t.TABLE_SCHEMA IN (${inList}) ORDER BY t.TABLE_SCHEMA, t.TABLE_NAME`,
        schemas,
      ),
      this.rows(
        `SELECT TABLE_SCHEMA AS s, TABLE_NAME AS t, COLUMN_NAME AS name, ORDINAL_POSITION AS ord, COLUMN_TYPE AS type,
                IS_NULLABLE AS nullable, COLUMN_DEFAULT AS def, EXTRA AS extra, COLUMN_KEY AS col_key, GENERATION_EXPRESSION AS gen,
                COLUMN_COMMENT AS comment, CHARACTER_MAXIMUM_LENGTH AS max_len, VERSION() AS ver
           FROM information_schema.COLUMNS WHERE TABLE_SCHEMA IN (${inList})
          ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION`,
        schemas,
      ),
      this.rows(
        `SELECT k.TABLE_SCHEMA AS s, k.TABLE_NAME AS t, k.CONSTRAINT_NAME AS name, k.COLUMN_NAME AS col,
                k.REFERENCED_TABLE_SCHEMA AS ref_s, k.REFERENCED_TABLE_NAME AS ref_t, k.REFERENCED_COLUMN_NAME AS ref_col,
                r.UPDATE_RULE AS on_update, r.DELETE_RULE AS on_delete
           FROM information_schema.KEY_COLUMN_USAGE k
           JOIN information_schema.REFERENTIAL_CONSTRAINTS r
             ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME AND r.TABLE_NAME = k.TABLE_NAME
          WHERE k.TABLE_SCHEMA IN (${inList}) AND k.REFERENCED_TABLE_NAME IS NOT NULL
          ORDER BY k.TABLE_SCHEMA, k.TABLE_NAME, k.CONSTRAINT_NAME, k.ORDINAL_POSITION`,
        schemas,
      ),
      this.rows(
        // SELECT *: EXPRESSION (functional key parts) exists in MySQL 8 only, not in 5.7 or MariaDB.
        `SELECT *, TABLE_SCHEMA AS s, TABLE_NAME AS t, INDEX_NAME AS name, NON_UNIQUE AS non_unique,
                COLUMN_NAME AS col, INDEX_TYPE AS method
           FROM information_schema.STATISTICS WHERE TABLE_SCHEMA IN (${inList})
          ORDER BY TABLE_SCHEMA, TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`,
        schemas,
      ),
      this.rows(
        `SELECT ROUTINE_SCHEMA AS s, ROUTINE_NAME AS name, ROUTINE_TYPE AS kind, DTD_IDENTIFIER AS result
           FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA IN (${inList}) ORDER BY ROUTINE_SCHEMA, ROUTINE_NAME`,
        schemas,
      ),
    ])

    const key = (s: unknown, t: unknown) => `${String(s)}\u0000${String(t)}`
    const byKey = new Map<string, TableInfo>()
    for (const t of tables) {
      const type = String(t.type)
      byKey.set(key(t.s, t.t), {
        schema: String(t.s),
        name: String(t.t),
        type: type === 'VIEW' || type === 'SYSTEM VIEW' ? 'view' : 'table',
        comment: t.comment ? String(t.comment) : null,
        rowEstimate: t.est === null || t.est === undefined ? null : Number(t.est),
        definition: t.definition ? String(t.definition) : null,
        columns: [],
        primaryKey: [],
        foreignKeys: [],
        indexes: [],
      })
    }
    for (const c of columns) {
      const t = byKey.get(key(c.s, c.t))
      if (!t) continue
      const extra = String(c.extra ?? '').toLowerCase()
      t.columns.push({
        name: String(c.name),
        ordinal: Number(c.ord),
        dataType: String(c.type),
        nullable: c.nullable === 'YES',
        // (A generated column's expression is its "default": MySQL keeps it apart, in GENERATION_EXPRESSION.)
        defaultValue: /\b(virtual|stored|persistent) generated\b/.test(extra) && c.gen ? String(c.gen) : c.def === null || c.def === undefined ? null : mysqlDefaultSql(String(c.def), extra, /mariadb/i.test(String(c.ver ?? ''))),
        isPrimaryKey: c.col_key === 'PRI',
        isIdentity: extra.includes('auto_increment'),
        // (DEFAULT_GENERATED is an expression default, not a generated column.)
        isGenerated: /\b(virtual|stored|persistent) generated\b/.test(extra),
        ...(/\b(virtual|stored|persistent) generated\b/.test(extra) ? { generatedStored: /\b(stored|persistent) generated\b/.test(extra) } : {}),
        maxLength: c.max_len === null || c.max_len === undefined ? null : Number(c.max_len),
        comment: c.comment ? String(c.comment) : null,
      })
    }
    // Each index's key parts as written, for its CREATE INDEX text.
    const keyParts = new Map<IndexInfo, string[]>()
    for (const s of stats) {
      const t = byKey.get(key(s.s, s.t))
      if (!t) continue
      const name = String(s.name)
      let ix = t.indexes.find((i) => i.name === name)
      if (!ix) {
        ix = {
          name,
          columns: [],
          unique: Number(s.non_unique) === 0,
          primary: name === 'PRIMARY',
          method: String(s.method ?? ''),
        }
        t.indexes.push(ix)
      }
      // A key part is a column, a column prefix (TEXT columns need one: email(20)) or an expression ((lower(email))).
      const expression = s.EXPRESSION === null || s.EXPRESSION === undefined ? undefined : String(s.EXPRESSION)
      if (s.col !== null && s.col !== undefined) ix.columns.push(String(s.col))
      else if (expression) ix.columns.push(`(${expression})`)
      if (ix.primary) t.primaryKey = ix.columns
      else {
        const part = (expression ? `(${expression})` : `${this.dialect.quoteIdent(String(s.col))}${s.SUB_PART ? `(${Number(s.SUB_PART)})` : ''}`) + (s.COLLATION === 'D' ? ' DESC' : '')
        const parts = [...(keyParts.get(ix) ?? []), part]
        keyParts.set(ix, parts)
        const kind = /^(FULLTEXT|SPATIAL)$/i.test(ix.method ?? '') ? `${String(ix.method).toUpperCase()} ` : ix.unique ? 'UNIQUE ' : ''
        ix.definitionDriver = this.config.driver
        ix.definition = `CREATE ${kind}INDEX ${this.dialect.quoteIdent(name)} ON ${this.dialect.quoteIdent(String(s.s))}.${this.dialect.quoteIdent(String(s.t))} (${parts.join(', ')})`
      }
    }
    for (const fk of fks) {
      const t = byKey.get(key(fk.s, fk.t))
      if (!t) continue
      const name = String(fk.name)
      let entry = t.foreignKeys.find((f) => f.name === name)
      if (!entry) {
        entry = {
          name,
          columns: [],
          refSchema: String(fk.ref_s),
          refTable: String(fk.ref_t),
          refColumns: [],
          onUpdate: String(fk.on_update),
          onDelete: String(fk.on_delete),
        }
        t.foreignKeys.push(entry)
      }
      entry.columns.push(String(fk.col))
      entry.refColumns.push(String(fk.ref_col))
    }

    // Check constraints (MySQL 8.0.16 and later; MariaDB names them per table and is left out here).
    if (!columns.some((c) => /mariadb/i.test(String(c.ver ?? '')))) {
      try {
        const checks = await this.rows(
          `SELECT tc.TABLE_SCHEMA AS s, tc.TABLE_NAME AS t, tc.CONSTRAINT_NAME AS name, cc.CHECK_CLAUSE AS clause
             FROM information_schema.TABLE_CONSTRAINTS tc
             JOIN information_schema.CHECK_CONSTRAINTS cc ON cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
            WHERE tc.CONSTRAINT_TYPE = 'CHECK' AND tc.TABLE_SCHEMA IN (${inList})
            ORDER BY tc.TABLE_SCHEMA, tc.TABLE_NAME, tc.CONSTRAINT_NAME`,
          schemas,
        )
        for (const t of byKey.values()) if (t.type === 'table') t.checks = []
        for (const row of checks) {
          // The catalog shows the clause with its quotes and backslashes escaped (`_utf8mb4\'x\'`): as SQL again.
          const clause = String(row.clause ?? '').replace(/\\(.)/gs, '$1')
          byKey.get(key(row.s, row.t))?.checks?.push({ name: String(row.name), expression: /^\(.*\)$/s.test(clause) ? clause.slice(1, -1) : clause })
        }
      } catch {
        for (const t of byKey.values()) delete t.checks
      }
    }

    return {
      database: currentDb,
      defaultSchema: currentDb,
      schemas,
      tables: [...byKey.values()],
      routines: routines.map((r) => ({
        schema: String(r.s),
        name: String(r.name),
        kind: String(r.kind) === 'PROCEDURE' ? 'procedure' : 'function',
        returnType: r.result ? String(r.result) : null,
      })),
      capturedAt: new Date().toISOString(),
    }
  }
}
