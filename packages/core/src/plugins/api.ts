import { isPasswordProblem } from '../driver.js'
import { isUnreachableError } from '../network-errors.js'
import type { ConnectionConfig, QueryResult, SchemaSnapshot, ServerInfo, CellValue } from '../types.js'

/**
 * What a plugin sees of the app, shared by views (the desktop's main process) and AI tools (the sandbox): the
 * connection's description, the trimmed schema, query results and the storage rules (docs/specs/plugins.md, "API
 * version 0"). A plugin never learns a connection's host, user or password.
 */

export interface PluginConnectionInfo {
  name: string
  driver: string
  product?: string
  serverVersion?: string
  database?: string
  readOnly: boolean
  environment?: string
  connected: boolean
}

export function pluginConnectionInfo(config: ConnectionConfig, info: ServerInfo | undefined, database?: string): PluginConnectionInfo {
  return {
    name: config.name,
    driver: config.driver,
    ...(info?.product ? { product: info.product } : {}),
    ...(info?.version ? { serverVersion: info.version } : {}),
    ...((database ?? config.database) ? { database: database ?? config.database } : {}),
    readOnly: !!config.readOnly,
    ...(config.environment ? { environment: config.environment } : {}),
    connected: !!info,
  }
}

export interface PluginSchema {
  tables: {
    schema?: string
    name: string
    kind: 'table' | 'view'
    comment?: string
    rowEstimate?: number
    columns: { name: string; type: string; nullable: boolean; primaryKey: boolean; comment?: string }[]
    indexes: { name: string; columns: string[]; unique: boolean }[]
    foreignKeys: { columns: string[]; references: { schema?: string; table: string; columns: string[] } }[]
  }[]
}

/** The schema as a plugin gets it: tables and views with columns, keys and indexes, nothing else. */
export function pluginSchema(snapshot: Pick<SchemaSnapshot, 'tables'>): PluginSchema {
  return {
    tables: snapshot.tables.map((t) => ({
      ...(t.schema !== undefined ? { schema: t.schema } : {}),
      name: t.name,
      kind: t.type === 'table' || t.type === 'foreign_table' ? 'table' : 'view',
      ...(t.comment ? { comment: t.comment } : {}),
      ...(t.rowEstimate != null && t.rowEstimate >= 0 ? { rowEstimate: t.rowEstimate } : {}),
      columns: t.columns.map((c) => ({ name: c.name, type: c.dataType, nullable: c.nullable, primaryKey: c.isPrimaryKey, ...(c.comment ? { comment: c.comment } : {}) })),
      indexes: t.indexes.map((i) => ({ name: i.name, columns: i.columns, unique: i.unique })),
      foreignKeys: t.foreignKeys.map((f) => ({ columns: f.columns, references: { ...(f.refSchema !== undefined ? { schema: f.refSchema } : {}), table: f.refTable, columns: f.refColumns } })),
    })),
  }
}

export interface PluginResult {
  columns: { name: string; type: string }[]
  rows: CellValue[][]
  truncated: boolean
  durationMs: number
}

export function pluginResult(r: QueryResult, maxRows: number): PluginResult {
  return {
    columns: r.fields.map((f) => ({ name: f.name, type: f.dataType ?? '' })),
    rows: r.rows.slice(0, maxRows),
    truncated: !!r.truncated || r.rows.length > maxRows,
    durationMs: r.durationMs,
  }
}

export const PLUGIN_ERROR_CODES = ['CANCELLED', 'TIMEOUT', 'REFUSED', 'SQL', 'DISCONNECTED', 'PERMISSION', 'LIMIT', 'INVALID', 'UNKNOWN'] as const
export type PluginErrorCode = (typeof PLUGIN_ERROR_CODES)[number]

/** An error a plugin is answered with. */
export class PluginCallError extends Error {
  override name = 'PluginCallError'
  constructor(
    readonly code: PluginErrorCode,
    message: string,
    readonly position?: number,
  ) {
    super(message)
  }
}

/**
 * What a plugin is told when reaching or signing in to the server failed: a fixed sentence by kind, never the
 * driver's text, which names the host, the port, the user or a file. The user sees the real reason in the app.
 */
export const PLUGIN_CONNECTION_FAILURES = {
  password: 'Not connected: the connection needs a password. Connect it in the app.',
  signIn: 'Not connected: the server refused the sign-in. The app shows why.',
  secure: 'Not connected: the secure connection (TLS or SSH) to the server failed. The app shows why.',
  lost: 'The connection to the server was lost. Try again.',
  unreachable: 'Not connected: the server can’t be reached. The app shows why.',
  other: 'Not connected: connecting failed. The app shows why.',
} as const

const SECURE_CODE = /^(ERR_TLS_|ERR_SSL_|CERT_|DEPTH_ZERO_SELF_SIGNED|SELF_SIGNED_CERT|UNABLE_TO_(GET|VERIFY)_)/
const SECURE_MESSAGE =
  /certificate (has expired|is not yet valid|verify failed|signature failure|chain)|self[- ]signed certificate|unable to (verify|get) (the first|local issuer|issuer) certificate|altnames|does not support (SSL|TLS)|SSL (is )?(not enabled|required|off)|wrong version number|SSL routines|host key/i

/** core/ssh.ts's own failures (they name the SSH host and the known-hosts file). */
const SSH_MESSAGE = /^The (SSH |jump host |trusted SSH )/

/**
 * The sentence for a failure to reach or sign in to the server, or undefined when `err` is something else (a
 * database's own SQL error stays as it is: a query could ask the database for the same facts anyway).
 */
export function connectionFailure(err: unknown): string | undefined {
  const e = (typeof err === 'string' ? { message: err } : err) as { code?: unknown; name?: unknown; message?: unknown } | null | undefined
  if (!e || typeof e !== 'object') return undefined
  const code = String(e.code ?? '')
  const message = typeof e.message === 'string' ? e.message : ''
  if (code === 'PASSWORD_REQUIRED') return PLUGIN_CONNECTION_FAILURES.password
  if (e.name === 'ConnectionLostError') return PLUGIN_CONNECTION_FAILURES.lost
  if (isPasswordProblem(e)) return PLUGIN_CONNECTION_FAILURES.signIn
  if (e.name === 'HostKeyMismatchError' || SECURE_CODE.test(code) || SECURE_MESSAGE.test(message) || SSH_MESSAGE.test(message)) return PLUGIN_CONNECTION_FAILURES.secure
  if (isUnreachableError(e)) return PLUGIN_CONNECTION_FAILURES.unreachable
  return undefined
}

/** Query limits (views; tools have their own in sandbox.ts). */
export const PLUGIN_QUERY_LIMITS = {
  defaultRows: 1000,
  maxRows: 50_000,
  defaultTimeoutMs: 30_000,
  maxTimeoutMs: 300_000,
  /** Plugin statements running on one connection at a time; the rest wait in order. */
  perConnection: 3,
  maxSqlChars: 1_000_000,
  maxParams: 256,
}

export type PluginParamValue = string | number | boolean | null

/**
 * The parameters of a query: `:name` values that are text, numbers, booleans or null, bound as text (as the app's own
 * parameters are). Anything else is INVALID.
 */
export function pluginParams(value: unknown): Record<string, string | null> {
  if (value === undefined) return {}
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new PluginCallError('INVALID', 'params must be an object of names and values.')
  const entries = Object.entries(value as Record<string, unknown>)
  if (entries.length > PLUGIN_QUERY_LIMITS.maxParams) throw new PluginCallError('LIMIT', `At most ${PLUGIN_QUERY_LIMITS.maxParams} parameters.`)
  const out = Object.create(null) as Record<string, string | null>
  for (const [k, v] of entries) {
    if (k === '__proto__' || !/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(k)) throw new PluginCallError('INVALID', `Parameter names are letters, digits and _: ${JSON.stringify(k).slice(0, 70)}.`)
    if (v === null) out[k] = null
    else if (typeof v === 'string') out[k] = v
    else if (typeof v === 'number' && Number.isFinite(v)) out[k] = String(v)
    else if (typeof v === 'boolean') out[k] = v ? 'true' : 'false'
    else throw new PluginCallError('INVALID', `Parameter ${k} must be text, a number, true/false or null.`)
  }
  return out
}

/** A whole number in [min, max], or the default when absent; anything else is INVALID. */
export function boundedNumber(value: unknown, name: string, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) throw new PluginCallError('INVALID', `${name} must be a whole number.`)
  if (value < min) throw new PluginCallError('INVALID', `${name} must be at least ${min}.`)
  return Math.min(value, max)
}

// ---- storage ----

export const STORAGE_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
export const STORAGE_LIMITS = {
  /** One value as compact JSON. */
  value: 1024 * 1024,
  /** A plugin's data on this computer, every file together. */
  pluginLocal: 32 * 1024 * 1024,
  /** A shared value's file as it may be read back (pretty-printed by us, maybe edited by somebody). */
  sharedFile: 4 * 1024 * 1024,
  /** Keys a store lists. */
  keys: 10_000,
}

/** Refuses a key that could leave its folder or name another plugin's file (`../`, `/`, `\`, a leading dot). */
export function storageKey(key: unknown): string {
  if (typeof key !== 'string' || !STORAGE_KEY.test(key) || key.includes('..')) {
    throw new PluginCallError('INVALID', 'A storage key is 1–64 letters, digits, ".", "_" or "-", starting with a letter or digit.')
  }
  return key
}

/** A value as stored: JSON of at most 1 MB (undefined is refused: use remove). */
export function storageValue(value: unknown): string {
  let text: string | undefined
  try {
    text = JSON.stringify(value)
  } catch {
    throw new PluginCallError('INVALID', 'A stored value must be JSON (no cycles, no BigInt).')
  }
  if (text === undefined) throw new PluginCallError('INVALID', 'A stored value must be JSON: use remove(key) to delete one.')
  if (new TextEncoder().encode(text).length > STORAGE_LIMITS.value) throw new PluginCallError('LIMIT', 'A stored value is at most 1 MB of JSON.')
  return text
}

/** The knowledge base file of a shared value. */
export function sharedStoragePath(pluginId: string, key: string): string {
  return `plugins/${pluginId}/${storageKey(key)}.json`
}
