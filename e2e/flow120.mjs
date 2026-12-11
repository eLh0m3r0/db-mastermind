// A table's filter as SQL (owner, 1.5.5): `node e2e/flow120.mjs <screenshot dir>`. The demo SQLite database, no
// container. A quick filter from a cell's menu shows the filter bar; Copy SQL puts a SELECT with the value written in
// on the clipboard; a column hidden in the grid is left out of it; Open as query opens it in a new query tab, which
// returns the rows the table tab shows.
import { _electron as electron } from '@playwright/test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const out = process.argv[2] ?? tmpdir()
const dir = mkdtempSync(join(tmpdir(), 'dbm-ui120-'))
const check = (label, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok || !detail ? '' : ` (${detail})`}`)
  if (!ok) process.exitCode = 1
}

const app = await electron.launch({ args: ['apps/desktop'], env: { ...process.env, HOME: join(dir, 'home'), DBM_USER_DATA: join(dir, 'data'), DBM_NO_UPDATE_CHECK: '1', DBM_LANGUAGE: 'en', DBM_E2E_BACKGROUND: '1' } })
const win = await app.firstWindow()
await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1440, 900))
const errors = []
win.on('pageerror', (e) => errors.push(e.message))
const api = (fn, ...args) => win.evaluate(([fn, args]) => window.mastermind.api[fn](...args), [fn, args])
// Copy SQL is caught in the page: the run never touches the clipboard of whoever works on this machine.
const catchCopies = () => win.evaluate(() => { navigator.clipboard.writeText = async (text) => { window.__copied = text } })
const clipboard = () => win.evaluate(() => window.__copied ?? '')
try {
  await win.waitForTimeout(800)
  await api('createSampleDatabase')
  await win.reload()
  await win.waitForTimeout(1000)
  await catchCopies()
  await win.getByRole('button', { name: /Demo coffee shop/ }).first().click()
  await win.waitForTimeout(1500)
  await win.getByText('products', { exact: true }).first().click()
  await win.waitForTimeout(1500)

  check('no SQL buttons before the filter bar is shown', (await win.getByRole('button', { name: 'Open as query' }).count()) === 0)
  await win.getByText('Espresso Blend 500 g', { exact: true }).first().click({ button: 'right' })
  await win.getByText(/^Filter: name = Espresso Blend 500 g/).click()
  await win.waitForTimeout(1000)
  const shownRows = await win.getByText('Espresso Blend 500 g', { exact: true }).count()

  await win.getByRole('button', { name: 'Copy SQL' }).click()
  await win.waitForTimeout(500)
  const copied = await clipboard()
  check('Copy SQL: a SELECT with the value written in', /^SELECT \* FROM ("main"\.)?"products" WHERE "name" = 'Espresso Blend 500 g'/.test(copied), copied)
  check('Copy SQL: no LIMIT', !/LIMIT/i.test(copied), copied)

  await win.getByRole('button', { name: 'Columns' }).first().click()
  await win.getByRole('menuitem', { name: 'price' }).or(win.getByText('price', { exact: true }).last()).first().click()
  await win.keyboard.press('Escape')
  await win.waitForTimeout(400)
  await win.getByRole('button', { name: 'Copy SQL' }).click()
  await win.waitForTimeout(500)
  const visible = await clipboard()
  check('a hidden column is left out', /^SELECT "\w+"(, "\w+")* FROM ("main"\.)?"products"/.test(visible) && !visible.includes('"price"'), visible)

  const before = (await win.locator('[role="tab"], [data-tab-id]').allInnerTexts()).length
  await win.getByRole('button', { name: 'Open as query' }).click()
  await win.waitForTimeout(1200)
  const tabs = await win.locator('[role="tab"], [data-tab-id]').allInnerTexts()
  check('Open as query: a new query tab', tabs.length === before + 1 && /Query \d/.test(tabs.join('|')), tabs.join('|'))
  const editor = await win.locator('.cm-content').last().innerText()
  check('the query tab holds the SQL', editor.replace(/\s+/g, ' ').trim() === visible.replace(/\s+/g, ' ').trim(), editor)
  await win.locator('.cm-content').last().click()
  await win.keyboard.press('ControlOrMeta+Enter')
  await win.waitForTimeout(1500)
  check('it returns the rows the table tab shows', (await win.getByText('Espresso Blend 500 g', { exact: true }).count()) >= shownRows && shownRows > 0)
  await win.screenshot({ path: `${out}/flow120-query.png` })
} catch (err) {
  check('flow ran', false, err.message.split('\n')[0])
  await win.screenshot({ path: `${out}/flow120-error.png` })
} finally {
  check('no page errors', errors.length === 0, JSON.stringify(errors.slice(0, 5)))
  await app.close()
}
