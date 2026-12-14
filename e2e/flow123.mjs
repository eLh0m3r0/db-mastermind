// Plugins (1.6.0): the TypeScript example through the team folder, its view on Flyway- and EF Core-shaped tables, the
// keyboard around a plugin tab, askAssistant only filling the input, and the app's chat calling the plugin's AI tool.
// `node e2e/flow123.mjs <screenshot dir>`. Needs PostgreSQL on 54329 (a schema mig_e2e is made and dropped) and
// `npm ci` in examples/plugins/migration-history (the flow builds it). A local OpenAI-compatible server stands in for
// the AI provider: first it asks for the tool migrations_history, then answers from the tool's result.
import { _electron as electron } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { strToU8, zipSync } from 'fflate'
import pg from 'pg'
import { fileURLToPath } from 'node:url'

const out = process.argv[2] ?? tmpdir()
const dir = mkdtempSync(join(tmpdir(), 'dbm-ui123-'))
const check = (label, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok || !detail ? '' : ` (${detail})`}`)
  if (!ok) process.exitCode = 1
}

// The example, built as its author builds it, then zipped into the team folder.
const example = fileURLToPath(new URL('../examples/plugins/migration-history/', import.meta.url))
if (!existsSync(join(example, 'node_modules'))) {
  console.log('FAIL run `npm ci` in examples/plugins/migration-history first')
  process.exit(1)
}
execFileSync(process.execPath, ['build.mjs'], { cwd: example, stdio: 'ignore' })
const dist = join(example, 'dist')
const files = {}
for (const e of readdirSync(dist, { recursive: true, withFileTypes: true })) if (e.isFile()) files[relative(dist, join(e.parentPath, e.name))] = new Uint8Array(readFileSync(join(e.parentPath, e.name)))
const team = join(dir, 'team')
mkdirSync(join(team, 'plugins'), { recursive: true })
writeFileSync(join(team, 'plugins', 'migration-history.dbmplugin'), zipSync(files))

// Flyway's and EF Core's tables as those tools create them.
const db = new pg.Client({ host: '127.0.0.1', port: 54329, user: 'postgres', password: 'mastermind', database: 'mastermind' })
await db.connect()
await db.query('DROP SCHEMA IF EXISTS mig_e2e CASCADE')
await db.query(`CREATE SCHEMA mig_e2e;
  CREATE TABLE mig_e2e.flyway_schema_history (installed_rank int PRIMARY KEY, version varchar(50), description varchar(200) NOT NULL, type varchar(20) NOT NULL,
    script varchar(1000) NOT NULL, checksum int, installed_by varchar(100) NOT NULL, installed_on timestamp NOT NULL DEFAULT now(), execution_time int NOT NULL, success boolean NOT NULL);
  INSERT INTO mig_e2e.flyway_schema_history VALUES
    (1, '1', 'create customers', 'SQL', 'V1__create_customers.sql', 11, 'app', '2026-01-10 09:00', 12, true),
    (2, '2', 'add orders', 'SQL', 'V2__add_orders.sql', 22, 'app', '2026-02-02 09:00', 30, true),
    (3, '3', 'index emails', 'SQL', 'V3__index_emails.sql', 33, 'app', '2026-03-15 09:00', 5, false);
  CREATE TABLE mig_e2e."__EFMigrationsHistory" ("MigrationId" varchar(150) PRIMARY KEY, "ProductVersion" varchar(32) NOT NULL);
  INSERT INTO mig_e2e."__EFMigrationsHistory" VALUES ('20260110090000_Initial', '9.0.1'), ('20260301120000_AddInvoices', '9.0.1');`)

// The AI provider: a tool call first, then an answer from what the tool returned.
const bodies = []
const fake = createServer((req, res) => {
  let body = ''
  req.on('data', (c) => (body += c))
  req.on('end', () => {
    if (req.url.endsWith('/models')) return res.end(JSON.stringify({ data: [{ id: 'fake-model' }] }))
    const json = JSON.parse(body || '{}')
    bodies.push(json)
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const chunk = (delta, finish) => `data: ${JSON.stringify({ id: `c${bodies.length}`, object: 'chat.completion.chunk', created: 1, model: 'fake-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
    const toolResult = (json.messages ?? []).find((m) => m.role === 'tool')
    if (!toolResult) {
      res.write(chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'migrations_history', arguments: '{"table":"flyway_schema_history"}' } }] }, null))
      res.write(chunk({}, 'tool_calls'))
    } else {
      const failed = /index emails[^}]*failed/.test(JSON.stringify(toolResult.content))
      res.write(chunk({ role: 'assistant', content: failed ? 'Migration 3 (index emails) failed.' : 'I could not tell.' }, null))
      res.write(chunk({}, 'stop'))
    }
    res.end('data: [DONE]\n\n')
  })
})
await new Promise((r) => fake.listen(0, '127.0.0.1', r))

const env = { ...process.env, HOME: join(dir, 'home'), DBM_USER_DATA: join(dir, 'data'), DBM_NO_UPDATE_CHECK: '1', DBM_LANGUAGE: 'en', DBM_E2E_BACKGROUND: '1' }
const app = await electron.launch({ args: ['apps/desktop'], env })
const win = await app.firstWindow()
await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1440, 900))
const errors = []
win.on('pageerror', (e) => errors.push(e.message))
const api = (fn, ...args) => win.evaluate(([fn, args]) => window.mastermind.api[fn](...args), [fn, args])
const notice = () => win.getByText(/Your team offers plugins: Migration history 1\.0\.0/)
const pluginFrames = () => win.frames().filter((f) => f.url().startsWith('dbm-plugin://example.migration-history/'))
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
const summary = (f) => f.locator('#summary').innerText()
const picker = () => win.locator('button:has(svg.lucide-chevron-down)').filter({ has: win.locator('.font-semibold') }).first()
const tabs = () => win.locator('[data-tab-id]')
const activeTag = () => win.evaluate(() => document.activeElement?.tagName ?? null)
// The page's focused element is the frame of the selected plugin tab itself (found by the name the page gives it).
const focusOnSelectedFrame = () =>
  win.evaluate(() => {
    const id = document.querySelector('[role="tab"][aria-selected="true"]')?.getAttribute('data-tab-id')
    const iframe = id ? document.querySelector(`iframe[name="dbm-plugin-tab:${CSS.escape(id)}"]`) : null
    return !!iframe && document.activeElement === iframe
  })

try {
  await win.waitForTimeout(800)
  await api('saveConnection', { id: '', name: 'Shop', driver: 'postgres', host: '127.0.0.1', port: 54329, user: 'postgres', password: 'mastermind', database: 'mastermind' })
  const settings = await api('getSettings')
  await api('updateSettings', { ai: { ...settings.ai, providers: [{ id: 'openai-compatible', enabled: true, baseUrl: `http://127.0.0.1:${fake.address().port}/v1`, model: 'fake-model' }], activeProvider: 'openai-compatible' } })
  await win.reload()
  await win.waitForTimeout(1500)

  // ---- the team folder offers it; nothing is installed until the user says so ----
  await api('setTeamFolder', team)
  await notice().first().waitFor({ timeout: 10000 }).catch(() => undefined)
  check('a notice says the team offers the plugin', (await notice().count()) > 0)
  check('nothing was installed by the offer', (await api('listPlugins')).plugins.length === 0)
  await win.getByRole('button', { name: 'Show', exact: true }).first().click()
  check('Show opens Settings → Plugins with the offer', await win.locator('[data-team-plugin="migration-history.dbmplugin"]').waitFor({ timeout: 5000 }).then(() => true, () => false))
  await win.keyboard.press('Escape')
  // Remembered by the package's hash: after a reload the offer, still not installed, is listed but not announced again.
  await win.reload()
  await win.waitForTimeout(2500)
  const listed = await api('listPlugins')
  check('after a reload: the offer is still listed and not installed', listed.plugins.length === 0 && (listed.team?.offers ?? []).some((o) => o.file === 'migration-history.dbmplugin' && o.change === 'new'), JSON.stringify(listed.team?.offers?.map((o) => [o.file, o.change])))
  check('…and not announced again', (await notice().count()) === 0)
  await win.keyboard.press('ControlOrMeta+,')
  await win.getByRole('button', { name: 'Plugins', exact: true }).click()
  const offer = win.locator('[data-team-plugin="migration-history.dbmplugin"]')
  await offer.waitFor({ timeout: 5000 })
  check('Settings → Plugins lists it under From your team', (await win.getByText('From your team', { exact: true }).count()) === 1)
  await offer.getByRole('button', { name: 'Install', exact: true }).click()
  const dialog = win.locator('[role="dialog"]').last()
  await dialog.getByText('Install Migration history?').waitFor({ timeout: 10000 })
  const dialogText = await dialog.innerText()
  check('the install dialog names its permissions', /Read data of the connection/.test(dialogText) && /Give the AI assistant and agents tools/.test(dialogText), dialogText)
  await win.screenshot({ path: `${out}/flow123-install.png` })
  await dialog.getByRole('button', { name: 'Install', exact: true }).click()
  await win.getByText('Migration history is installed').first().waitFor({ timeout: 10000 })
  await win.waitForTimeout(500)
  check('installed from the team folder, then listed as installed', (await api('listPlugins')).plugins.some((p) => p.id === 'example.migration-history') && (await offer.innerText()).includes('Installed'))
  await win.screenshot({ path: `${out}/flow123-team.png` })
  await win.keyboard.press('Escape')
  await win.reload()
  await win.waitForTimeout(2500)
  check('no notice after installing either', (await notice().count()) === 0)

  // ---- the view on both tables ----
  await win.locator('[data-connection="Shop"]').click()
  await win.waitForTimeout(2500)
  await picker().click()
  await win.waitForTimeout(400)
  await win.locator('[role="menu"]').getByText('Migrations', { exact: true }).click()
  let frame = await frameWhere(async (f) => /migrations in mig_e2e\./.test(await summary(f)))
  check('the view opens on the connection', !!frame)
  if (!frame) throw new Error('no plugin frame')
  check('both history tables are listed', (await frame.locator('nav button').count()) === 2 && /Flyway/.test(await frame.locator('nav').innerText()) && /EF Core/.test(await frame.locator('nav').innerText()), await frame.locator('nav').innerText())
  await frame.locator('nav button', { hasText: 'flyway_schema_history' }).click()
  await frame.waitForFunction(() => /flyway/.test(document.getElementById('summary').textContent))
  check('Flyway: three migrations, the newest 3, one failed', /3 migrations in mig_e2e\.flyway_schema_history, the newest 3, 1 failed/.test(await summary(frame)), await summary(frame))
  check('Flyway: the failed one is marked', (await frame.locator('tr.failed').innerText()).includes('index emails'))
  await frame.locator('nav button', { hasText: '__EFMigrationsHistory' }).click()
  await frame.waitForFunction(() => /EFMigrations/.test(document.getElementById('summary').textContent))
  check('EF Core: two migrations, the newest AddInvoices', /2 migrations in mig_e2e\.__EFMigrationsHistory, the newest 20260301120000_AddInvoices/.test(await summary(frame)), await summary(frame))
  check('EF Core: the product version as detail', (await frame.locator('#rows').innerText()).includes('EF Core 9.0.1'))
  await win.screenshot({ path: `${out}/flow123-view.png` })

  // ---- the keyboard: the frame has the focus, Tab moves inside it, ⌘K opens the palette and Escape comes back ----
  check('the selected plugin tab’s frame has the focus', await focusOnSelectedFrame(), await activeTag())
  await win.keyboard.press('Tab')
  check('Tab moves into the plugin’s page', (await focusOnSelectedFrame()) && (await frame.evaluate(() => document.activeElement?.tagName)) === 'BUTTON', await frame.evaluate(() => document.activeElement?.outerHTML?.slice(0, 80)))
  await win.keyboard.press('ControlOrMeta+k')
  const palette = win.getByPlaceholder('Type a command or table name…')
  await palette.waitFor({ timeout: 3000 }).catch(() => undefined)
  check('⌘K from inside the frame opens the palette', (await palette.count()) === 1)
  await win.keyboard.press('Escape')
  await win.waitForTimeout(300)
  check('closing the palette gives the focus back to the selected tab’s frame', await focusOnSelectedFrame(), await activeTag())

  // ---- askAssistant fills the assistant's input; nothing is sent ----
  await frame.locator('#ask').click()
  const input = win.locator('textarea[placeholder]').last()
  await input.waitFor({ timeout: 5000 })
  await win.waitForTimeout(500)
  check('askAssistant puts the text into the assistant’s input', (await input.inputValue()).includes('EF Core migration history in __EFMigrationsHistory'), await input.inputValue())
  check('…and sends nothing', bodies.length === 0, `${bodies.length} requests`)

  // ---- the chat calls the plugin's tool ----
  await input.fill('Which migrations failed?')
  await input.press('Enter')
  await win.getByText('Migration 3 (index emails) failed.').first().waitFor({ timeout: 20000 }).catch(() => undefined)
  const toolNames = (bodies[0]?.tools ?? []).map((t) => t.function?.name)
  check('the provider was offered the plugin’s tools', toolNames.includes('migrations_history') && toolNames.includes('migrations_list'), JSON.stringify(toolNames))
  const toolMessage = (bodies[1]?.messages ?? []).find((m) => m.role === 'tool')
  check('the tool ran on the connection and its result went back', !!toolMessage && /V3__index_emails\.sql/.test(JSON.stringify(toolMessage.content)), JSON.stringify(toolMessage ?? {}).slice(0, 300))
  check('the answer from the tool’s result is shown', (await win.getByText('Migration 3 (index emails) failed.').count()) > 0)
  await win.screenshot({ path: `${out}/flow123-chat.png` })

  // ---- a row action from the grid ----
  await win.keyboard.press('ControlOrMeta+j')
  await win.waitForTimeout(300)
  await frame.locator('nav button', { hasText: 'flyway_schema_history' }).click()
  await frame.locator('#open-table').click()
  await win.waitForTimeout(1500)
  await win.getByText('V2__add_orders.sql', { exact: true }).first().click({ button: 'right' })
  await win.getByText('Show in the migration history', { exact: true }).click()
  const rowFrame = await frameWhere(async (f) => (await f.locator('tr.picked').count()) === 1)
  check('a row action opens the history with that migration picked', !!rowFrame && (await rowFrame.locator('tr.picked').innerText()).includes('add orders'))

  // ---- ⌘W from inside the frame closes the plugin tab ----
  const before = await tabs().count()
  await rowFrame?.locator('#refresh').focus()
  await win.keyboard.press('ControlOrMeta+w')
  await win.waitForTimeout(600)
  check('⌘W from inside the frame closes its tab', (await tabs().count()) === before - 1, `${before} → ${await tabs().count()}`)
  // Whatever has the focus now, the app's keys still work (nothing is stuck in a frame that is gone).
  await win.keyboard.press('ControlOrMeta+k')
  check('after closing, the app’s keys still work (⌘K opens the palette)', (await win.getByPlaceholder('Type a command or table name…').count()) === 1, String(await activeTag()))
  await win.keyboard.press('Escape')
} catch (err) {
  check('flow ran', false, err.message.split('\n')[0])
  await win.screenshot({ path: `${out}/flow123-error.png` }).catch(() => undefined)
} finally {
  check('no page errors', errors.length === 0, JSON.stringify(errors.slice(0, 5)))
  await app.close().catch(() => undefined)
  await db.query('DROP SCHEMA IF EXISTS mig_e2e CASCADE').catch(() => undefined)
  await db.end()
  fake.close()
}
