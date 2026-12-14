import { boundedNumber, cleanName, cleanText, PluginCallError, pluginParams, PLUGIN_QUERY_LIMITS, storageKey, type PluginPermission } from '@dbmastermind/core'

/**
 * Every call a plugin frame can make (docs/specs/plugins.md, "API version 0"): the permission it needs and how its
 * arguments are read. A method that is not in this table is refused; an argument of the wrong shape, an unknown field
 * included, is INVALID. No method takes a connection id or a file path: a plugin acts on the connection its tab was
 * opened on, and files go through the app's own save dialog. Must not import 'electron' (tested on its own).
 */

type Args = Record<string, unknown>

export interface MethodSpec<T> {
  permission?: PluginPermission
  read(args: Args): T
}

/** Sizes of what a frame sends (docs/plugins.md "Limits"; plugins-docs.test.ts holds the guide to these). */
export const PLUGIN_VALUE_LIMITS = {
  /** copyText, and one file.write (UTF-8 bytes). */
  text: 16 * 1024 * 1024,
  /** payload, state (and an action's target) as JSON. */
  payload: 256 * 1024,
  /** Nesting of any JSON value. */
  depth: 64,
  /** Values walked in one JSON value. */
  nodes: 1_000_000,
  /** What a tab's title and a toast show. */
  title: 80,
  toast: 300,
}
const MAX_TEXT = PLUGIN_VALUE_LIMITS.text
const MAX_PAYLOAD = PLUGIN_VALUE_LIMITS.payload
const HANDLE = /^[A-Za-z0-9_-]{1,64}$/

/** Only these fields; `required` must be there. */
function fields(args: Args, known: string[], required: string[] = []): void {
  for (const key of Object.keys(args)) if (!known.includes(key)) throw new PluginCallError('INVALID', `Unknown argument "${key.slice(0, 40)}".`)
  for (const key of required) if (args[key] === undefined) throw new PluginCallError('INVALID', `Missing argument "${key}".`)
}

function text(v: unknown, name: string, max: number, optional = false): string | undefined {
  if (v === undefined && optional) return undefined
  if (typeof v !== 'string') throw new PluginCallError('INVALID', `${name} must be text.`)
  if (v.length > max) throw new PluginCallError('LIMIT', `${name} is longer than ${max} characters.`)
  return v
}

function bytesOf(s: string): number {
  return Buffer.byteLength(s, 'utf8')
}

function bool(v: unknown, name: string): boolean | undefined {
  if (v === undefined) return undefined
  if (typeof v !== 'boolean') throw new PluginCallError('INVALID', `${name} must be true or false.`)
  return v
}

/**
 * JSON data and nothing else: what crosses IPC is a structured clone, which can also carry dates, maps, typed arrays
 * and the like; those are refused rather than silently changed by JSON.stringify. Returns the JSON text.
 */
export function jsonData(v: unknown, name: string, maxBytes: number): string {
  let nodes = 0
  // Counted while walking (a lower bound of the JSON's size), so a huge value is refused before it is serialized.
  let size = 0
  const tooLarge = () => new PluginCallError('LIMIT', `${name} is larger than ${Math.round(maxBytes / 1024)} KB of JSON.`)
  const walk = (x: unknown, depth: number): void => {
    if (++nodes > PLUGIN_VALUE_LIMITS.nodes) throw new PluginCallError('LIMIT', `${name} is too large.`)
    if (depth > PLUGIN_VALUE_LIMITS.depth) throw new PluginCallError('LIMIT', `${name} is nested more than ${PLUGIN_VALUE_LIMITS.depth} deep.`)
    if ((size += 2) > maxBytes) throw tooLarge()
    if (typeof x === 'string' && (size += x.length) > maxBytes) throw tooLarge()
    if (x === null || typeof x === 'string' || typeof x === 'boolean') return
    if (typeof x === 'number') {
      if (!Number.isFinite(x)) throw new PluginCallError('INVALID', `${name} must be JSON (no NaN or Infinity).`)
      return
    }
    if (Array.isArray(x)) return x.forEach((y) => walk(y, depth + 1))
    if (typeof x === 'object' && (Object.getPrototypeOf(x) === Object.prototype || Object.getPrototypeOf(x) === null)) {
      for (const [k, y] of Object.entries(x as object)) {
        if (y === undefined) continue
        if ((size += k.length + 3) > maxBytes) throw tooLarge()
        walk(y, depth + 1)
      }
      return
    }
    throw new PluginCallError('INVALID', `${name} must be JSON (objects, arrays, text, numbers, true/false, null).`)
  }
  walk(v, 0)
  const json = JSON.stringify(v)
  if (bytesOf(json) > maxBytes) throw new PluginCallError('LIMIT', `${name} is larger than ${Math.round(maxBytes / 1024)} KB of JSON.`)
  return json
}

/** A suggested file name: no folders, no characters a file system refuses, at most 200 characters. */
export function suggestedFileName(v: unknown): string {
  const raw = text(v, 'suggestedName', 1000)!
  const name = cleanName(raw.split(/[\\/]/).pop() ?? '', 200)
    .replace(/[<>:"|?*]/g, '_')
    .replace(/^\.+/, '')
    .trim()
  return name || 'export.txt'
}

type StoreScope = 'local' | 'plugin' | 'shared'
type StoreSpecs<S extends StoreScope> = { [K in `storage.${S}.get` | `storage.${S}.remove`]: MethodSpec<{ key: string }> } & {
  [K in `storage.${S}.set`]: MethodSpec<{ key: string; json: string }>
} & { [K in `storage.${S}.keys`]: MethodSpec<Record<string, never>> }

function store<S extends StoreScope>(scope: S): StoreSpecs<S> {
  const key = (a: Args) => (fields(a, ['key'], ['key']), { key: storageKey(a.key) })
  return {
    [`storage.${scope}.get`]: { read: key },
    [`storage.${scope}.set`]: {
      read: (a: Args) => {
        fields(a, ['key', 'value'], ['key'])
        if (a.value === undefined) throw new PluginCallError('INVALID', 'A stored value must be JSON: use remove(key) to delete one.')
        return { key: storageKey(a.key), json: jsonData(a.value, 'The value', 1024 * 1024) }
      },
    },
    [`storage.${scope}.remove`]: { read: key },
    [`storage.${scope}.keys`]: { read: (a: Args) => (fields(a, []), {}) },
  } as StoreSpecs<S>
}

export const PLUGIN_METHODS = {
  'db.query': {
    permission: 'read',
    read(a: Args) {
      fields(a, ['sql', 'params', 'maxRows', 'timeoutMs', 'queryId'], ['sql'])
      const sql = text(a.sql, 'sql', PLUGIN_QUERY_LIMITS.maxSqlChars)!
      if (!sql.trim()) throw new PluginCallError('INVALID', 'sql is empty.')
      const queryId = a.queryId === undefined ? undefined : text(a.queryId, 'queryId', 64)
      if (queryId !== undefined && !HANDLE.test(queryId)) throw new PluginCallError('INVALID', 'queryId must be letters, digits, _ or -.')
      return {
        sql,
        params: pluginParams(a.params),
        maxRows: boundedNumber(a.maxRows, 'maxRows', PLUGIN_QUERY_LIMITS.defaultRows, 1, PLUGIN_QUERY_LIMITS.maxRows),
        timeoutMs: boundedNumber(a.timeoutMs, 'timeoutMs', PLUGIN_QUERY_LIMITS.defaultTimeoutMs, 100, PLUGIN_QUERY_LIMITS.maxTimeoutMs),
        queryId,
      }
    },
  },
  'db.cancel': {
    permission: 'read',
    read(a: Args) {
      fields(a, ['queryId'], ['queryId'])
      const queryId = text(a.queryId, 'queryId', 64)!
      if (!HANDLE.test(queryId)) throw new PluginCallError('INVALID', 'queryId must be letters, digits, _ or -.')
      return { queryId }
    },
  },
  'db.schema': {
    permission: 'read',
    read: (a: Args) => (fields(a, ['refresh']), { refresh: bool(a.refresh, 'refresh') ?? false }),
  },
  'ui.setTitle': {
    read(a: Args) {
      fields(a, ['title'], ['title'])
      const title = cleanName(text(a.title, 'title', 1000)!, PLUGIN_VALUE_LIMITS.title)
      if (!title) throw new PluginCallError('INVALID', 'title is empty.')
      return { title }
    },
  },
  'ui.toast': {
    read(a: Args) {
      fields(a, ['message', 'kind'], ['message'])
      const message = cleanName(text(a.message, 'message', 10_000)!, PLUGIN_VALUE_LIMITS.toast)
      if (!message) throw new PluginCallError('INVALID', 'message is empty.')
      if (a.kind !== undefined && a.kind !== 'info' && a.kind !== 'success' && a.kind !== 'error') throw new PluginCallError('INVALID', 'kind must be info, success or error.')
      return { message, kind: (a.kind ?? 'info') as 'info' | 'success' | 'error' }
    },
  },
  'ui.openQuery': {
    read(a: Args) {
      fields(a, ['sql', 'title'], ['sql'])
      const title = a.title === undefined ? undefined : cleanName(text(a.title, 'title', 1000)!, 100) || undefined
      return { sql: cleanText(text(a.sql, 'sql', PLUGIN_QUERY_LIMITS.maxSqlChars)!, PLUGIN_QUERY_LIMITS.maxSqlChars), title }
    },
  },
  'ui.openTable': {
    read(a: Args) {
      fields(a, ['schema', 'name'], ['name'])
      const name = text(a.name, 'name', 256)!
      const schema = text(a.schema, 'schema', 256, true)
      if (!name) throw new PluginCallError('INVALID', 'name is empty.')
      return { name, schema }
    },
  },
  'ui.openView': {
    read(a: Args) {
      fields(a, ['viewId', 'payload', 'title', 'beside'], ['viewId'])
      const viewId = text(a.viewId, 'viewId', 64)!
      const title = a.title === undefined ? undefined : cleanName(text(a.title, 'title', 1000)!, 100) || undefined
      const payload = a.payload === undefined ? undefined : (JSON.parse(jsonData(a.payload, 'payload', MAX_PAYLOAD)) as unknown)
      return { viewId, payload, title, beside: bool(a.beside, 'beside') ?? false }
    },
  },
  'ui.copyText': {
    read(a: Args) {
      fields(a, ['text'], ['text'])
      const value = text(a.text, 'text', MAX_TEXT)!
      if (bytesOf(value) > MAX_TEXT) throw new PluginCallError('LIMIT', 'text is larger than 16 MB.')
      return { text: value }
    },
  },
  'ui.createFile': {
    read: (a: Args) => (fields(a, ['suggestedName'], ['suggestedName']), { suggestedName: suggestedFileName(a.suggestedName) }),
  },
  'file.write': {
    read(a: Args) {
      fields(a, ['handle', 'text'], ['handle', 'text'])
      const handle = text(a.handle, 'handle', 64)!
      const value = text(a.text, 'text', MAX_TEXT)!
      if (bytesOf(value) > MAX_TEXT) throw new PluginCallError('LIMIT', 'One write is at most 16 MB: write in pieces.')
      return { handle, text: value }
    },
  },
  'file.close': { read: (a: Args) => (fields(a, ['handle'], ['handle']), { handle: text(a.handle, 'handle', 64)! }) },
  'file.abort': { read: (a: Args) => (fields(a, ['handle'], ['handle']), { handle: text(a.handle, 'handle', 64)! }) },
  'ui.askAssistant': {
    read(a: Args) {
      fields(a, ['text'], ['text'])
      const value = cleanText(text(a.text, 'text', 100_000)!, 100_000).trim()
      if (!value) throw new PluginCallError('INVALID', 'text is empty.')
      return { text: value }
    },
  },
  ...store('local'),
  ...store('plugin'),
  ...store('shared'),
  'state.set': {
    read: (a: Args) => (fields(a, ['value'], ['value']), { value: JSON.parse(jsonData(a.value, 'The state', MAX_PAYLOAD)) as unknown }),
  },
} satisfies Record<string, MethodSpec<unknown>>

export type PluginMethod = keyof typeof PLUGIN_METHODS
export type PluginArgs<M extends PluginMethod> = ReturnType<(typeof PLUGIN_METHODS)[M]['read']>

/**
 * A call as it arrives from the page: the method must be in the table and allowed by the plugin's permissions, the
 * arguments one plain object read by the method's reader.
 */
export function readCall(method: unknown, args: unknown, permissions: readonly PluginPermission[]): { method: PluginMethod; args: unknown } {
  if (typeof method !== 'string' || !Object.hasOwn(PLUGIN_METHODS, method)) throw new PluginCallError('INVALID', `Unknown method ${String(method).slice(0, 60)}.`)
  const spec = PLUGIN_METHODS[method as PluginMethod] as MethodSpec<unknown>
  if (spec.permission && !permissions.includes(spec.permission)) throw new PluginCallError('PERMISSION', `This plugin did not ask for the "${spec.permission}" permission.`)
  const a = args === undefined ? {} : args
  if (typeof a !== 'object' || a === null || Array.isArray(a) || (Object.getPrototypeOf(a) !== Object.prototype && Object.getPrototypeOf(a) !== null)) {
    throw new PluginCallError('INVALID', 'The arguments must be one object.')
  }
  return { method: method as PluginMethod, args: spec.read(a as Args) }
}
