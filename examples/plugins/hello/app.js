// Every member of the plugin API, once. Plain JavaScript, no build: the app serves /@dbm/sdk.js.
import dbm from '/@dbm/sdk.js'

const $ = (id) => document.getElementById(id)
const status = (text) => ($('status').textContent = text)
const context = await dbm.ready

const { connection, target, matches } = context
const table = target?.table ?? matches[0]
const quote = (name) => (connection.driver === 'mysql' || connection.driver === 'mariadb' ? `\`${name.replaceAll('`', '``')}\`` : `"${name.replaceAll('"', '""')}"`)
const tableSql = table ? (table.schema ? `${quote(table.schema)}.${quote(table.name)}` : quote(table.name)) : undefined
const listSql = `SELECT name, email FROM ${tableSql} WHERE vip = :vip ORDER BY name`

$('title').textContent = context.view.id === 'table' ? 'Hello from the table' : 'VIP customers'
$('connection').textContent = `${connection.name} · ${connection.driver}`
dbm.ui.setTitle(table ? `Hello ${table.name}` : 'Hello')
if (target?.row) $('target').textContent = `Hello, ${String(target.row.name ?? target.row.email ?? 'customer')}!`
if (context.payload) $('target').textContent = `Details for ${JSON.stringify(context.payload)}`

// State kept with the tab across reloads of the app.
let state = context.state ?? { clicks: 0 }
$('clicks').textContent = String(state.clicks)
$('count').onclick = () => {
  state = { clicks: state.clicks + 1 }
  $('clicks').textContent = String(state.clicks)
  dbm.state.set(state)
}

const showTheme = (t) => ($('theme').textContent = `${t.theme}${t.highContrast ? ' · high contrast' : ''}`)
showTheme(context)
dbm.on('theme', showTheme)
dbm.on('visibility', (v) => ($('visible').textContent = v.visible ? 'visible' : 'hidden'))
dbm.on('connection', (c) => c.connected && load())
dbm.on('language', () => load())

let emails = []
async function load() {
  if (!tableSql) return status('No customers table here.')
  try {
    const r = await dbm.db.query(listSql, { params: { vip: true }, maxRows: 100 })
    emails = r.rows.map((row) => String(row[1]))
    const body = $('rows')
    body.replaceChildren(
      ...r.rows.map((row) => {
        const tr = document.createElement('tr')
        for (const v of row) {
          const td = document.createElement('td')
          td.textContent = v === null ? '' : String(v)
          tr.append(td)
        }
        return tr
      }),
    )
    status(`${r.rows.length} VIP customers in ${r.durationMs} ms`)
  } catch (err) {
    status(`${err.code}: ${err.message}`)
  }
}

$('reload').onclick = load
$('open-query').onclick = () => dbm.ui.openQuery({ sql: listSql.replace(':vip', 'true'), title: 'VIP customers' })
$('open-table').onclick = () => table && dbm.ui.openTable(table)
$('open-view').onclick = () => dbm.ui.openView('table', { payload: { from: context.view.id }, beside: true })
$('copy').onclick = async () => {
  await dbm.ui.copyText(emails.join('\n'))
  dbm.ui.toast(`Copied ${emails.length} emails`, { kind: 'success' })
}
$('export').onclick = async () => {
  const file = await dbm.ui.createFile({ suggestedName: 'vip-customers.csv' })
  if (!file) return status('Export cancelled')
  try {
    await file.write('email\n')
    for (const e of emails) await file.write(`${e}\n`)
    await file.close()
    status(`Exported ${emails.length} rows`)
  } catch (err) {
    await file.abort()
    status(`${err.code}: ${err.message}`)
  }
}
$('ask').onclick = () => dbm.ui.askAssistant(`Which of these customers ordered the most? ${emails.join(', ')}`).catch((err) => status(`${err.code}: ${err.message}`))
$('schema').onclick = async () => {
  const schema = await dbm.db.schema()
  status(`${schema.tables.length} tables and views`)
}

let slow
$('slow').onclick = async () => {
  slow = new AbortController()
  status('Running…')
  try {
    // (pg_sleep is refused: plugins may only read. A long count is a slow read.)
    await dbm.db.query(connection.driver === 'postgres' ? 'SELECT count(*) FROM generate_series(1, 5000000000)' : 'SELECT 1', { signal: slow.signal, timeoutMs: 60_000 })
    status('Done')
  } catch (err) {
    status(`${err.code}: ${err.message}`)
  }
}
$('cancel').onclick = () => slow?.abort()

const store = () => ({ local: dbm.storage.local, plugin: dbm.storage.local.forPlugin, shared: dbm.storage.shared })[$('where').value]
async function showNotes() {
  const parts = []
  for (const [name, s] of [['local', dbm.storage.local], ['plugin', dbm.storage.local.forPlugin], ...(dbm.storage.shared.available ? [['shared', dbm.storage.shared]] : [])]) {
    const keys = await s.keys()
    parts.push(`${name}: ${keys.includes('note') ? JSON.stringify(await s.get('note')) : '—'}`)
  }
  $('notes').textContent = parts.join(' · ')
}
$('save-note').onclick = async () => {
  try {
    await store().set('note', $('note').value)
  } catch (err) {
    status(`${err.code}: ${err.message}`)
  }
  await showNotes()
}
$('forget-note').onclick = async () => {
  await store().remove('note')
  await showNotes()
}

await load()
await showNotes()
