// DB Mastermind plugin SDK, API version 0 (docs/specs/plugins.md). Served by the app as /@dbm/sdk.js to plugin
// frames; never part of a plugin package. Load it as a module in the page's <head>:
//
//   <script type="module">import dbm from '/@dbm/sdk.js'; const context = await dbm.ready; …</script>
//
// It is also window.dbm. Everything goes over the MessagePort the app hands the frame after its `load` event; the app
// checks every call in its main process.

const METHODS = new Set([
  'db.query', 'db.cancel', 'db.schema',
  'ui.setTitle', 'ui.toast', 'ui.openQuery', 'ui.openTable', 'ui.openView', 'ui.copyText', 'ui.createFile', 'ui.askAssistant',
  'file.write', 'file.close', 'file.abort',
  'storage.local.get', 'storage.local.set', 'storage.local.remove', 'storage.local.keys',
  'storage.plugin.get', 'storage.plugin.set', 'storage.plugin.remove', 'storage.plugin.keys',
  'storage.shared.get', 'storage.shared.set', 'storage.shared.remove', 'storage.shared.keys',
  'state.set',
])

/**
 * An error the app answered with: `code` is CANCELLED, TIMEOUT, REFUSED, SQL, DISCONNECTED, PERMISSION, LIMIT, INVALID
 * or UNKNOWN. A plugin may make its own: `new DbmError('text')` (code UNKNOWN) or `new DbmError({ code, message })`.
 */
class DbmError extends Error {
  constructor(error) {
    const own = typeof error === 'string'
    super(own ? error : String(error?.message ?? 'Unknown error'))
    this.name = 'DbmError'
    this.code = !own && typeof error?.code === 'string' ? error.code : 'UNKNOWN'
    if (!own && typeof error?.position === 'number') this.position = error.position
  }
}

const UNSENDABLE = { code: 'INVALID', message: 'The value can’t be sent: it must be plain data.' }

let port
const queue = []
const pending = new Map()
let nextId = 1
const listeners = { theme: new Set(), language: new Set(), visibility: new Set(), connection: new Set() }
let resolveReady
const ready = new Promise((resolve) => (resolveReady = resolve))
let sharedAvailable = false

/** Posts one call; a value the port can't carry (a function, a DOM node) fails that call alone, as INVALID. */
function post(message) {
  try {
    port.postMessage(message)
  } catch {
    const waiting = pending.get(message.id)
    pending.delete(message.id)
    waiting?.reject(new DbmError(UNSENDABLE))
  }
}

function call(method, args = {}) {
  if (!METHODS.has(method)) return Promise.reject(new DbmError({ code: 'INVALID', message: `Unknown method ${method}` }))
  const id = nextId++
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    if (port) post({ id, method, args })
    else queue.push({ id, method, args })
  })
}

/** Calls whose answer nobody waits for (setTitle, toast, state.set): a refusal is logged. */
function fire(method, args) {
  call(method, args).catch((err) => console.warn(`dbm ${method}:`, err.message))
}

function applyTheme(theme, highContrast) {
  const root = document.documentElement
  root.setAttribute('data-theme', theme === 'dark' ? 'dark' : 'light')
  if (highContrast) root.setAttribute('data-contrast', 'high')
  else root.removeAttribute('data-contrast')
}

function onPortMessage(event) {
  const m = event.data
  if (!m || typeof m !== 'object') return
  if (m.type === 'context') {
    sharedAvailable = !!m.sharedStorage
    const context = m.context
    applyTheme(context.theme, context.highContrast)
    document.documentElement.lang = context.language || 'en'
    resolveReady(Object.freeze(context))
    return
  }
  if (m.type === 'event') {
    if (m.event === 'theme') applyTheme(m.value?.theme, m.value?.highContrast)
    if (m.event === 'language') document.documentElement.lang = String(m.value || 'en')
    for (const listener of listeners[m.event] ?? []) {
      try {
        listener(m.value)
      } catch (err) {
        console.error(err)
      }
    }
    return
  }
  const waiting = pending.get(m.id)
  if (!waiting) return
  pending.delete(m.id)
  if (m.ok) waiting.resolve(m.value)
  else waiting.reject(new DbmError(m.error))
}

// The app's page posts the port once the frame has loaded; nothing else is accepted on window messages.
window.addEventListener('message', (event) => {
  if (port || event.source !== window.parent) return
  const data = event.data
  if (!data || data.type !== 'dbm:init' || !event.ports?.[0]) return
  port = event.ports[0]
  port.onmessage = onPortMessage
  // The app shows the page only once it answers: a frame that loads without answering left its page.
  port.postMessage({ type: 'ready' })
  for (const message of queue.splice(0)) post(message)
})

// A focused frame swallows the app's shortcuts: keys with Ctrl/⌘ and function keys the plugin left alone go to the app,
// which runs only its own tab, palette, settings, sidebar and AI panel commands. Editing keys stay here.
const EDITING = new Set(['c', 'v', 'x', 'z', 'y', 'a', 'f'])
window.addEventListener('keydown', (event) => {
  if (event.defaultPrevented || !port) return
  const fn = /^F([1-9]|1[0-2])$/.test(event.key)
  if (!fn && !event.ctrlKey && !event.metaKey) return
  if (!fn && EDITING.has(event.key.toLowerCase())) return
  port.postMessage({ type: 'key', key: event.key, code: event.code, ctrlKey: event.ctrlKey, metaKey: event.metaKey, shiftKey: event.shiftKey, altKey: event.altKey })
})

function store(scope) {
  return {
    get: (key) => call(`storage.${scope}.get`, { key }),
    set: (key, value) => call(`storage.${scope}.set`, { key, value }).then(() => undefined),
    remove: (key) => call(`storage.${scope}.remove`, { key }).then(() => undefined),
    keys: () => call(`storage.${scope}.keys`, {}),
  }
}

let nextQuery = 1

const dbm = {
  ready,
  db: {
    query(sql, options = {}) {
      const { signal, ...rest } = options
      if (signal?.aborted) return Promise.reject(new DbmError({ code: 'CANCELLED', message: 'Cancelled before it started.' }))
      const queryId = `q${nextQuery++}`
      const running = call('db.query', { sql, queryId, ...rest })
      if (signal) {
        const cancel = () => fire('db.cancel', { queryId })
        signal.addEventListener('abort', cancel, { once: true })
        running.then(
          () => signal.removeEventListener('abort', cancel),
          () => signal.removeEventListener('abort', cancel),
        )
      }
      return running
    },
    schema: (options = {}) => call('db.schema', options),
  },
  ui: {
    setTitle: (title) => fire('ui.setTitle', { title }),
    toast: (message, options = {}) => fire('ui.toast', { message, ...options }),
    openQuery: (query) => call('ui.openQuery', query).then(() => undefined),
    openTable: (table) => call('ui.openTable', table).then(() => undefined),
    openView: (viewId, options = {}) => call('ui.openView', { viewId, ...options }).then(() => undefined),
    copyText: (text) => call('ui.copyText', { text }).then(() => undefined),
    async createFile(options) {
      const handle = await call('ui.createFile', { suggestedName: options?.suggestedName })
      if (handle === null) return null
      return {
        write: (text) => call('file.write', { handle, text }).then(() => undefined),
        close: () => call('file.close', { handle }).then(() => undefined),
        abort: () => call('file.abort', { handle }).then(() => undefined),
      }
    },
    askAssistant: (text) => call('ui.askAssistant', { text }).then(() => undefined),
  },
  storage: {
    local: Object.assign(store('local'), { forPlugin: store('plugin') }),
    shared: Object.defineProperty(store('shared'), 'available', { get: () => sharedAvailable, enumerable: true }),
  },
  state: { set: (value) => fire('state.set', { value }) },
  on(event, listener) {
    const set = listeners[event]
    if (!set) throw new DbmError({ code: 'INVALID', message: `Unknown event ${event}` })
    set.add(listener)
    return () => set.delete(listener)
  },
}

Object.freeze(dbm.db)
Object.freeze(dbm.ui)
Object.freeze(dbm.storage.local.forPlugin)
Object.freeze(dbm.storage.local)
Object.freeze(dbm.storage.shared)
Object.freeze(dbm.storage)
Object.freeze(dbm.state)
Object.freeze(dbm)
Object.defineProperty(window, 'dbm', { value: dbm, enumerable: false, writable: false, configurable: false })

export { DbmError }
export default dbm
