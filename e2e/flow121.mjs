// Plugins (1.6.0, docs/specs/plugins.md): `node e2e/flow121.mjs <screenshot dir>`. Needs PostgreSQL on 54329 with the
// `shop` fixtures. examples/plugins/hello is zipped into a .dbmplugin and installed through Settings → Plugins (the
// open dialog stubbed); its view is offered on the PostgreSQL connection (shop.customers has email and vip) and not on
// the demo SQLite one; the view queries, keeps storage (local and shared), keeps its state across a reload, opens its
// SQL as a query, writes a file through the save dialog (stubbed), follows the theme, cancels a slow read; a row
// action opens it on a row; nothing leaves the frame (fetch, navigation, window.open to a local server that counts);
// its AI tool runs in the --mcp child; removal leaves the tab saying so.
import { _electron as electron } from '@playwright/test'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { strToU8, zipSync } from 'fflate'
import pg from 'pg'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { fileURLToPath } from 'node:url'

const out = process.argv[2] ?? tmpdir()
const dir = mkdtempSync(join(tmpdir(), 'dbm-ui121-'))
const check = (label, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok || !detail ? '' : ` (${detail})`}`)
  if (!ok) process.exitCode = 1
}

// The example as a package, zipped with its folder around it (as a zip tool makes it).
const example = fileURLToPath(new URL('../examples/plugins/hello/', import.meta.url))
const entries = {}
for (const e of readdirSync(example, { recursive: true, withFileTypes: true })) {
  if (e.isFile()) entries[`hello/${relative(example, join(e.parentPath, e.name))}`] = strToU8(readFileSync(join(e.parentPath, e.name), 'utf8'))
}
const pkg = join(dir, 'hello.dbmplugin')
writeFileSync(pkg, zipSync(entries))
const exportFile = join(dir, 'vip.csv')
const kb = join(dir, 'kb')
mkdirSync(kb)

// A local server that counts every request: a plugin frame must never reach it.
let hits = 0
const server = createServer((req, res) => {
  hits++
  res.end('hit')
}).listen(0, '127.0.0.1')
await new Promise((r) => server.once('listening', r))
const port = server.address().port

const env = { ...process.env, HOME: join(dir, 'home'), DBM_USER_DATA: join(dir, 'data'), DBM_NO_UPDATE_CHECK: '1', DBM_LANGUAGE: 'en', DBM_E2E_BACKGROUND: '1' }
const app = await electron.launch({ args: ['apps/desktop'], env })
const win = await app.firstWindow()
await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1440, 900))
const errors = []
win.on('pageerror', (e) => errors.push(e.message))
const api = (fn, ...args) => win.evaluate(([fn, args]) => window.mastermind.api[fn](...args), [fn, args])
await app.evaluate(({ dialog, clipboard }, { pkg, exportFile }) => {
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [pkg] })
  dialog.showSaveDialog = async () => ({ canceled: false, filePath: exportFile })
  // Never the clipboard of whoever works on this machine.
  clipboard.writeText = (text) => void (globalThis.__copied = text)
}, { pkg, exportFile })

const pluginFrames = () => win.frames().filter((f) => f.url().startsWith('dbm-plugin://example.hello/'))
async function frameWhere(test, timeout = 15000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    for (const f of pluginFrames()) {
      try {
        if (await test(f)) return f
      } catch {
        // (A frame that is being replaced.)
      }
    }
    await win.waitForTimeout(200)
  }
  return undefined
}
const text = (f, sel) => f.locator(sel).innerText()
const statusIs = (re) => (f) => text(f, '#status').then((s) => re.test(s))
// The sidebar's connection picker (the status bar names the connection too).
const picker = () => win.locator('button:has(svg.lucide-chevron-down)').filter({ has: win.locator('.font-semibold') }).first()
const menuHas = (label) => win.locator('[role="menu"]').getByText(label, { exact: true }).count()

try {
  await win.waitForTimeout(800)
  await api('createSampleDatabase')
  const shop = await api('saveConnection', { id: '', name: 'Shop', driver: 'postgres', host: '127.0.0.1', port: 54329, user: 'postgres', password: 'mastermind', database: 'mastermind', knowledgeBasePath: kb })
  await win.reload()
  await win.waitForTimeout(1200)

  // Install from a file: the dialog names what it may do and that it is code from its author.
  await win.keyboard.press('ControlOrMeta+,')
  await win.getByRole('button', { name: 'Plugins', exact: true }).click()
  await win.getByRole('button', { name: 'Install plugin…' }).click()
  const dialog = win.locator('[role="dialog"]').last()
  await dialog.getByText('Install Hello customers?').waitFor({ timeout: 10000 })
  const dialogText = await dialog.innerText()
  check('install dialog: permissions in words and the trust sentence', /Read data of the connection/.test(dialogText) && /Install only plugins you trust/.test(dialogText), dialogText)
  await dialog.getByRole('button', { name: 'Install', exact: true }).click()
  await win.getByText('Hello customers is installed').first().waitFor({ timeout: 10000 })
  check('listed in Settings → Plugins', (await win.locator('[data-plugin="example.hello"]').count()) === 1)
  await win.keyboard.press('Escape')
  await win.waitForTimeout(300)

  // Offered only where its `when` holds (the connection picker's menu ends with the current connection's own menu).
  await win.locator('[data-connection="Demo coffee shop"]').click()
  await win.waitForTimeout(2000)
  await picker().click()
  await win.waitForTimeout(400)
  check('not offered on the demo SQLite connection (no vip column)', (await menuHas('VIP customers')) === 0)
  await win.locator('[role="menu"]').getByText('Shop', { exact: true }).click()
  await win.waitForTimeout(2500)
  await picker().click()
  await win.waitForTimeout(400)
  check('offered on the PostgreSQL connection', (await menuHas('VIP customers')) === 1)
  await win.locator('[role="menu"]').getByText('VIP customers', { exact: true }).click()

  let frame = await frameWhere(statusIs(/1 VIP customers/))
  check('the view queries its connection', !!frame)
  if (!frame) throw new Error('no plugin frame')
  check('rows shown', (await text(frame, '#rows')).includes('alice@example.com'))
  check('setTitle names the tab', (await win.locator('[data-tab-id]').allInnerTexts()).some((x) => x.includes('Hello customers')))
  check('the frame has no window.mastermind and no parent', await frame.evaluate(() => {
    let parentDoc = false
    try {
      parentDoc = !!window.parent.document
    } catch {
      parentDoc = false
    }
    return !('mastermind' in window) && !parentDoc
  }))

  // Storage: this connection on this computer, and the team's (the knowledge base).
  await frame.locator('#note').fill('first note')
  await frame.locator('#save-note').click()
  await frame.locator('#where').selectOption('shared')
  await frame.locator('#note').fill('for the team')
  await frame.locator('#save-note').click()
  await win.waitForTimeout(500)
  const notes = await text(frame, '#notes')
  check('local and shared storage', notes.includes('local: "first note"') && notes.includes('shared: "for the team"'), notes)
  check('shared storage is a file in the knowledge base', readFileSync(join(kb, 'plugins/example.hello/note.json'), 'utf8') === '"for the team"\n')

  // State kept with the tab across a reload.
  await frame.locator('#count').click()
  await frame.locator('#count').click()
  await win.waitForTimeout(900)
  await win.reload()
  await win.waitForTimeout(1500)
  frame = await frameWhere(statusIs(/VIP customers in/))
  check('the tab and its state come back after a reload', !!frame && (await text(frame, '#clicks')) === '2')
  check('local storage stays', (await text(frame, '#notes')).includes('local: "first note"'))

  // Open as query: a query tab with the SQL, nothing run.
  await frame.locator('#open-query').click()
  await win.waitForTimeout(1000)
  const sql = await win.locator('.cm-content').last().innerText()
  check('open as query', /SELECT name, email FROM "shop"\."customers" WHERE vip = true ORDER BY name/.test(sql), sql)
  await win.locator('[data-tab-id]').filter({ hasText: 'Hello customers' }).first().click()
  await win.waitForTimeout(500)

  // A file through the app's save dialog; copyText through main.
  frame = await frameWhere(statusIs(/VIP customers in/))
  await frame.locator('#export').click()
  await frameWhere(statusIs(/Exported 1 rows/))
  check('a file written through the save dialog', existsSync(exportFile) && readFileSync(exportFile, 'utf8') === 'email\nalice@example.com\n')
  await frame.locator('#copy').click()
  await win.waitForTimeout(400)
  check('copyText', (await app.evaluate(() => globalThis.__copied)) === 'alice@example.com')

  // A value the port can't carry fails that call alone (INVALID), and the next call works.
  const unsendable = await frame.evaluate(async () => {
    const code = await window.dbm.storage.local.set('fn', { run: () => 1 }).then(() => 'ok', (e) => e.code)
    const next = await window.dbm.storage.local.get('note').then(() => 'ok', (e) => e.code)
    return { code, next }
  })
  check('a function in a value is INVALID, the next call works', unsendable.code === 'INVALID' && unsendable.next === 'ok', JSON.stringify(unsendable))

  // dbm.ui.openView: a new tab every time (never the asking one), with its own state; beside the asking one on request.
  const tabIds = () => win.locator('[data-tab-id]').evaluateAll((els) => els.map((e) => e.getAttribute('data-tab-id')))
  const nameOf = (id) => `dbm-plugin-tab:${id}`
  const idsBefore = await tabIds()
  const a = frame.name().slice(nameOf('').length)
  await frame.evaluate(() => window.dbm.ui.openView('customers'))
  await win.waitForTimeout(1500)
  const afterOne = await tabIds()
  const b = afterOne.find((id) => !idsBefore.includes(id))
  const frameB = b && (await frameWhere(async (f) => f.name() === nameOf(b) && (await statusIs(/VIP customers in/)(f))))
  if (frameB) await frameB.evaluate(() => window.dbm.ui.openView('customers', { beside: true }))
  await win.waitForTimeout(1500)
  const c = (await tabIds()).find((id) => !afterOne.includes(id))
  const frameC = c && (await frameWhere(async (f) => f.name() === nameOf(c) && (await statusIs(/VIP customers in/)(f))))
  check('openView of the same view without a payload: a new tab each time', !!(a && b && c) && new Set([a, b, c]).size === 3, JSON.stringify({ a, b, c }))
  check('…each with its own state', !!frameB && (await text(frameB, '#clicks')) === '0' && (await text(frame, '#clicks')) === '2')
  const boxB = frameB && (await (await frameB.frameElement()).boundingBox())
  const boxC = frameC && (await (await frameC.frameElement()).boundingBox())
  check('…beside the asking tab when asked: both shown, the new one on the right', !!(boxB && boxC) && boxC.x > boxB.x, JSON.stringify({ boxB, boxC }))
  for (const id of [c, b]) {
    if (!id) continue
    const tab = win.locator(`[data-tab-id="${id}"]`)
    await tab.hover()
    await tab.getByRole('button', { name: 'Close tab' }).click()
    await win.waitForTimeout(300)
  }
  await win.locator(`[data-tab-id="${a}"]`).click()
  await win.waitForTimeout(500)

  // Theme: the frame follows the app.
  const before = await text(frame, '#theme')
  await frame.locator('#note').focus()
  await win.keyboard.press('ControlOrMeta+k')
  await win.waitForTimeout(400)
  check('⌘K pressed in the frame opens the palette (forwarded)', (await win.locator('.fixed.inset-0 input').count()) === 1)
  await win.keyboard.type(before.startsWith('dark') ? 'Switch to light theme' : 'Switch to dark theme')
  await win.waitForTimeout(300)
  await win.keyboard.press('Enter')
  await win.waitForTimeout(600)
  const after = await text(frame, '#theme')
  const attr = await frame.evaluate(() => document.documentElement.dataset.theme)
  check('theme switch reaches the frame', after !== before && after.startsWith(attr), `${before} → ${after} (${attr})`)

  // A slow read is cancelled: the plugin hears CANCELLED and the server's statement is gone.
  const admin = new pg.Client({ host: '127.0.0.1', port: 54329, user: 'postgres', password: 'mastermind', database: 'mastermind' })
  await admin.connect()
  const running = async () =>
    Number((await admin.query("SELECT count(*) AS n FROM pg_stat_activity WHERE state = 'active' AND query LIKE '%generate_series(1, 5000000000)%' AND pid <> pg_backend_pid()")).rows[0].n)
  await frame.locator('#slow').click()
  await win.waitForTimeout(800)
  check('the slow read runs on the server', (await running()) === 1)
  await frame.locator('#cancel').click()
  check('cancel stops a slow read', !!(await frameWhere(statusIs(/^CANCELLED/), 8000)))
  let left = await running()
  for (let i = 0; i < 20 && left > 0; i++) {
    await win.waitForTimeout(150)
    left = await running()
  }
  check('…and the statement is gone from pg_stat_activity', left === 0, `${left} still running`)
  await admin.end()

  // Nothing leaves the frame.
  const blocked = await frame.evaluate(async (url) => {
    const out = {}
    try {
      await fetch(url)
      out.fetch = 'reached'
    } catch {
      out.fetch = 'blocked'
    }
    out.open = window.open(url) ? 'opened' : 'blocked'
    return out
  }, `http://127.0.0.1:${port}/x`)
  await frame.evaluate((url) => {
    location.href = url
  }, `http://127.0.0.1:${port}/nav`).catch(() => undefined)
  await win.waitForTimeout(1000)
  check('fetch, window.open and navigation never reach a server', blocked.fetch === 'blocked' && blocked.open === 'blocked' && hits === 0, `${JSON.stringify(blocked)} hits=${hits}`)
  // (Chromium doesn't report a sandboxed frame's own navigation to another site through will-frame-navigate: the
  // request wall stops it and the frame shows Chromium's error page, which runs nothing.)
  check('no frame is at the server', win.frames().every((f) => !f.url().includes(`127.0.0.1:${port}`)), JSON.stringify(win.frames().map((f) => f.url())))

  // A row action, from the grid of shop.customers.
  await win.getByText('customers', { exact: true }).first().click()
  await win.waitForTimeout(1500)
  await win.getByText('alice@example.com', { exact: true }).first().click({ button: 'right' })
  await win.getByText('Say hello to this customer', { exact: true }).click()
  const rowFrame = await frameWhere((f) => text(f, '#target').then((s) => s === 'Hello, Alice!'))
  check('a row action opens the view on the row', !!rowFrame)
  await win.screenshot({ path: `${out}/flow121-plugin.png` })

  // Its AI tool in the --mcp child (QuickJS in plain Node).
  const electronPath = createRequire(import.meta.url)('electron')
  const client = new Client({ name: 'flow121', version: '1' })
  await client.connect(new StdioClientTransport({ command: electronPath, args: ['apps/desktop', '--mcp', '--connection', 'Shop'], env }))
  const tools = await client.listTools()
  check('the --mcp child lists the plugin tool', tools.tools.some((t) => t.name === 'hello_vip_customers'))
  const called = await client.callTool({ name: 'hello_vip_customers', arguments: { limit: 5 } })
  check('the tool reads through the guard', /alice@example\.com/.test(called.content[0].text), called.content[0].text)
  await client.close()

  // Removal: the tabs say so, the folder is gone.
  await win.keyboard.press('ControlOrMeta+,')
  await win.getByRole('button', { name: 'Plugins', exact: true }).click()
  await win.locator('[data-plugin="example.hello"]').getByRole('button', { name: 'Remove' }).click()
  await win.locator('[role="dialog"]').last().getByRole('button', { name: 'Remove', exact: true }).click()
  await win.waitForTimeout(800)
  await win.keyboard.press('Escape')
  await win.locator('[data-tab-id]').filter({ hasText: 'Hello' }).first().click()
  await win.waitForTimeout(800)
  check('a removed plugin’s tab says so', (await win.getByText('This plugin is not installed any more.').count()) > 0)
  check('its folder is gone', !existsSync(join(dir, 'data/plugins/example.hello')))
  check('its data stays (default)', existsSync(join(dir, 'data/plugin-data/example.hello')))
  void shop
} catch (err) {
  check('flow ran', false, err.message.split('\n')[0])
  await win.screenshot({ path: `${out}/flow121-error.png` })
} finally {
  check('no page errors', errors.length === 0, JSON.stringify(errors.slice(0, 5)))
  await app.close()
  server.close()
}
