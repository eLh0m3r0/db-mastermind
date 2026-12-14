// The view: every history table of the connection (scope 'connection') or one of them (scope 'table', also opened by
// the row action on a migration), newest first.
import dbm, { type DbmError, type DbmSchema } from '/@dbm/sdk.js'
import { entries, historySql, historyTables, type Entry, type Kind } from './kinds.ts'

type Found = { table: DbmSchema['tables'][number]; kind: Kind }

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const context = await dbm.ready
const { connection, target } = context
let found: Found[] = []
let current: Found | undefined
let running: AbortController | undefined

// Saved with the tab: which table was shown. It may come from an older version of this plugin, so it is checked.
const saved = context.state as { table?: unknown } | undefined
const savedTable = typeof saved?.table === 'string' ? saved.table : undefined
const keyOf = (t: { schema?: string; name: string }) => `${t.schema ?? ''}.${t.name}`

function cell(text: string | undefined, className?: string) {
  const td = document.createElement('td')
  td.textContent = text ?? ''
  if (className) td.className = className
  return td
}

function show(list: Entry[], picked?: string) {
  const body = $('rows')
  body.replaceChildren()
  if (!list.length) {
    const tr = document.createElement('tr')
    tr.append(cell('No migrations recorded.', 'dbm-empty'))
    ;(tr.firstChild as HTMLTableCellElement).colSpan = 5
    body.append(tr)
    return
  }
  for (const e of list) {
    const tr = document.createElement('tr')
    if (e.status === 'failed' || e.status === 'rolled back') tr.className = 'failed'
    if (picked !== undefined && e.version === picked) tr.classList.add('picked')
    tr.append(cell(e.version, 'dbm-mono'), cell(e.description), cell(e.appliedAt, 'dbm-mono'), cell(e.status), cell(e.detail))
    body.append(tr)
  }
  body.querySelector('tr.picked')?.scrollIntoView({ block: 'center' })
}

/** The version of the migration a row action was used on, read the way that table's entries read it. */
function pickedVersion(kind: Kind): string | undefined {
  const row = target?.row
  if (!row) return undefined
  return kind.entry(Object.fromEntries(Object.entries(row).map(([k, v]) => [k.toLowerCase(), v]))).version
}

async function load(f: Found) {
  current = f
  running?.abort()
  running = new AbortController()
  dbm.state.set({ table: keyOf(f.table) })
  dbm.ui.setTitle(`${f.kind.label}: ${f.table.name}`)
  $('tool').textContent = f.kind.label
  for (const b of document.querySelectorAll<HTMLButtonElement>('nav button')) b.setAttribute('aria-current', String(b.dataset.key === keyOf(f.table)))
  for (const id of ['open-query', 'open-table', 'ask']) $<HTMLButtonElement>(id).disabled = false
  $('summary').textContent = 'Reading…'
  try {
    const result = await dbm.db.query(historySql(f.kind, f.table, connection.driver), { maxRows: 500, signal: running.signal })
    const list = entries(f.kind, result)
    const failed = list.filter((e) => e.status === 'failed').length
    $('summary').textContent =
      `${list.length}${result.truncated ? '+' : ''} migrations in ${f.table.schema ? `${f.table.schema}.` : ''}${f.table.name}` +
      (list[0] ? `, the newest ${list[0].version}` : '') +
      (failed ? `, ${failed} failed` : '')
    show(list, pickedVersion(f.kind))
  } catch (err) {
    if ((err as DbmError).code === 'CANCELLED') return
    $('summary').textContent = `Could not read it: ${(err as Error).message}`
  }
}

async function start(refresh = false) {
  const schema = await dbm.db.schema({ refresh })
  const only = target?.table ? [target.table] : context.matches
  found = historyTables(schema, only)
  const nav = $('tables')
  nav.replaceChildren()
  nav.hidden = found.length < 2
  for (const f of found) {
    const b = document.createElement('button')
    b.dataset.key = keyOf(f.table)
    b.textContent = f.table.name
    const small = document.createElement('small')
    small.textContent = f.kind.label + (f.table.schema ? ` · ${f.table.schema}` : '')
    b.append(small)
    b.onclick = () => void load(f)
    nav.append(b)
  }
  const first = found.find((f) => keyOf(f.table) === savedTable) ?? found[0]
  if (first) await load(first)
  else {
    $('summary').textContent = 'No migration history table on this connection.'
    show([])
  }
}

$('refresh').onclick = () => void start(true)
$('open-query').onclick = () => current && void dbm.ui.openQuery({ sql: historySql(current.kind, current.table, connection.driver), title: `${current.table.name} history` })
$('open-table').onclick = () => current && void dbm.ui.openTable({ ...(current.table.schema ? { schema: current.table.schema } : {}), name: current.table.name })
$('ask').onclick = () =>
  current && void dbm.ui.askAssistant(`Look at the ${current.kind.label} migration history in ${current.table.name}: what changed recently, and did anything fail?`)

void start()
