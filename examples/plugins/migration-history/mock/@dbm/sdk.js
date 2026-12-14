// A stand-in for the app's /@dbm/sdk.js for `npm run dev` in a browser: a Flyway and an EF Core table with a few
// rows. Only what this plugin uses; the real API is in types/dbm.d.ts.
const flyway = {
  name: 'flyway_schema_history',
  columns: ['installed_rank', 'version', 'description', 'type', 'script', 'checksum', 'installed_by', 'installed_on', 'execution_time', 'success'],
  rows: [
    [1, '1', 'create customers', 'SQL', 'V1__create_customers.sql', 1, 'app', '2026-01-10 09:00:00', 12, true],
    [2, '2', 'add orders', 'SQL', 'V2__add_orders.sql', 2, 'app', '2026-02-02 09:00:00', 30, true],
    [3, '3', 'index emails', 'SQL', 'V3__index_emails.sql', 3, 'app', '2026-03-15 09:00:00', 5, false],
  ],
}
const ef = {
  name: '__EFMigrationsHistory',
  columns: ['MigrationId', 'ProductVersion'],
  rows: [
    ['20260110090000_Initial', '9.0.1'],
    ['20260301120000_AddInvoices', '9.0.1'],
  ],
}
const tables = [flyway, ef]
const column = (name) => ({ name, type: 'text', nullable: true, primaryKey: false })
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

const dbm = {
  ready: Promise.resolve({
    apiVersion: 0,
    appVersion: 'mock',
    plugin: { id: 'example.migration-history', version: 'dev' },
    view: { id: 'migrations' },
    connection: { name: 'Mock', driver: 'postgres', readOnly: false, connected: true },
    matches: tables.map((t) => ({ schema: 'public', name: t.name })),
    language: 'en',
    theme: 'light',
    highContrast: false,
    platform: 'mac',
    timeZone: 'UTC',
  }),
  db: {
    async schema() {
      return { tables: tables.map((t) => ({ schema: 'public', name: t.name, kind: 'table', columns: t.columns.map(column), indexes: [], foreignKeys: [] })) }
    },
    async query(sql) {
      await wait(150)
      const t = tables.find((x) => sql.includes(`"${x.name}"`))
      if (!t) throw Object.assign(new Error(`The mock knows no table in: ${sql}`), { code: 'SQL' })
      const picked = [...sql.matchAll(/"([^"]+)"/g)].map((m) => m[1]).filter((c) => t.columns.includes(c))
      const order = picked.pop()
      const columns = [...new Set(picked)]
      const at = (name) => t.columns.indexOf(name)
      const rows = [...t.rows].sort((a, b) => String(b[at(order)]).localeCompare(String(a[at(order)]), undefined, { numeric: true }))
      return { columns: columns.map((name) => ({ name, type: 'text' })), rows: rows.map((r) => columns.map((c) => r[at(c)])), truncated: false, durationMs: 1 }
    },
  },
  ui: {
    setTitle: (title) => (document.title = title),
    toast: (message) => console.log('toast:', message),
    openQuery: async (q) => console.log('openQuery:', q),
    openTable: async (t) => console.log('openTable:', t),
    openView: async (v) => console.log('openView:', v),
    copyText: async (text) => console.log('copyText:', text),
    createFile: async () => null,
    askAssistant: async (text) => console.log('askAssistant:', text),
  },
  storage: { local: {}, shared: { available: false } },
  state: { set: (value) => console.log('state:', value) },
  on: () => () => {},
}

export default dbm
