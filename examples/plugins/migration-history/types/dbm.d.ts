// Types of the DB Mastermind plugin API, version 0 (experimental). Served to plugins as /@dbm/dbm.d.ts.
// Use: `import dbm from '/@dbm/sdk.js'` (also `window.dbm`). docs/specs/plugins.md is the contract.

/** A value as the app's grid has it: text, a number, a boolean, null, JSON, or binary as `{ $binary, length }`. */
export type CellValue = string | number | boolean | null | { $binary: string; length: number } | { [key: string]: unknown } | unknown[]

export interface DbmTable {
  schema?: string
  name: string
}

export interface DbmContext {
  apiVersion: 0
  appVersion: string
  plugin: { id: string; version: string }
  view: { id: string }
  connection: { name: string; driver: string; product?: string; serverVersion?: string; database?: string; readOnly: boolean; environment?: string; connected: boolean }
  /** Scope 'table' and actions: what the view was opened on. */
  target?: { table?: DbmTable; row?: Record<string, CellValue> }
  /** Scope 'connection': the tables that made `when` hold. */
  matches: DbmTable[]
  payload?: unknown
  state?: unknown
  language: string
  theme: 'light' | 'dark'
  highContrast: boolean
  platform: 'mac' | 'windows' | 'linux'
  timeZone: string
}

export interface DbmResult {
  columns: { name: string; type: string }[]
  rows: CellValue[][]
  /** More rows existed than `maxRows`. */
  truncated: boolean
  durationMs: number
}

export interface DbmSchema {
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

export interface DbmStore {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  remove(key: string): Promise<void>
  keys(): Promise<string[]>
}

export interface DbmFile {
  write(text: string): Promise<void>
  close(): Promise<void>
  abort(): Promise<void>
}

export type DbmErrorCode = 'CANCELLED' | 'TIMEOUT' | 'REFUSED' | 'SQL' | 'DISCONNECTED' | 'PERMISSION' | 'LIMIT' | 'INVALID' | 'UNKNOWN'

export declare class DbmError extends Error {
  /** A plugin's own error: code UNKNOWN. */
  constructor(message: string)
  constructor(error: { code: DbmErrorCode; message: string; position?: number })
  code: DbmErrorCode
  position?: number
}

export interface Dbm {
  /** Resolved once the bridge is up. */
  ready: Promise<DbmContext>
  db: {
    /** One read-only statement. Parameters are `:name` in the SQL, bound, never pasted. maxRows: 1,000 (at most 50,000); timeoutMs: 30,000 (at most 300,000). */
    query(sql: string, options?: { params?: Record<string, string | number | boolean | null>; maxRows?: number; timeoutMs?: number; signal?: AbortSignal }): Promise<DbmResult>
    /** Tables and views with columns, keys and indexes, as the app's explorer knows them. */
    schema(options?: { refresh?: boolean }): Promise<DbmSchema>
  }
  ui: {
    setTitle(title: string): void
    toast(message: string, options?: { kind?: 'info' | 'success' | 'error' }): void
    /** A new query tab on this connection with this text. Nothing runs. */
    openQuery(query: { sql: string; title?: string }): Promise<void>
    /** The app's own table tab. */
    openTable(table: DbmTable): Promise<void>
    /** Another tab of this plugin on this connection; `beside` shows it next to this one. */
    openView(viewId: string, options?: { payload?: unknown; title?: string; beside?: boolean }): Promise<void>
    copyText(text: string): Promise<void>
    /** The app's save dialog, then a file written piece by piece. Resolves to null when the user cancels. */
    createFile(options: { suggestedName: string }): Promise<DbmFile | null>
    /** Puts text into the assistant's input for this connection. The user sends it. */
    askAssistant(text: string): Promise<void>
  }
  storage: {
    /** This computer, this plugin, this connection (or every connection: forPlugin). Keys: [A-Za-z0-9][A-Za-z0-9._-]{0,63}; values: JSON up to 1 MB. */
    local: DbmStore & { forPlugin: DbmStore }
    /** The connection's knowledge base (plugins/<id>/<key>.json): shared with the team when it is. Treat what you read as written by somebody else. */
    shared: DbmStore & { available: boolean }
  }
  /** Saved with the tab (JSON up to 256 KB): comes back as `context.state` when the workspace is restored. */
  state: { set(value: unknown): void }
  on(event: 'theme', listener: (value: { theme: 'light' | 'dark'; highContrast: boolean }) => void): () => void
  on(event: 'language', listener: (value: string) => void): () => void
  on(event: 'visibility', listener: (value: { visible: boolean }) => void): () => void
  on(event: 'connection', listener: (value: { connected: boolean }) => void): () => void
}

declare const dbm: Dbm
export default dbm

declare global {
  interface Window {
    readonly dbm: Dbm
  }
}

/** AI tools (contributes.tools.entry, a classic script run in a sandbox with no I/O). */
export interface DbmToolContext {
  connection: DbmContext['connection']
  matches: DbmTable[]
  language: string
  db: {
    /** One read-only statement; maxRows at most 5,000; at most 40 statements per call. */
    query(sql: string, options?: { params?: Record<string, string | number | boolean | null>; maxRows?: number }): Promise<DbmResult>
    /** What the app knows of the schema (no options: a tool can't ask for a fresh read). */
    schema(): Promise<DbmSchema>
  }
  storage: { shared: { get(key: string): Promise<unknown> } }
}

export interface DbmToolDefinition {
  /** Lower case letters, digits and _; the public name is `<prefix>_<name>`. */
  name: string
  description: string
  inputSchema?: { type: 'object'; properties?: Record<string, unknown>; required?: string[]; additionalProperties?: boolean }
  /** A string is returned as it is, anything else as JSON (cut at 100,000 characters). */
  run(input: Record<string, unknown>, ctx: DbmToolContext): unknown
}
