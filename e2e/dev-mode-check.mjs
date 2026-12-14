// Development mode with the plugins' network sink (1.6.0): `node e2e/dev-mode-check.mjs [screenshot dir]`.
// `closeTheNetwork` points the windows' session at a proxy that drops everything, loopback included, and leaves only
// the dev server out. This starts `electron-vite dev` the way `npm run dev` does (throwaway HOME, in the background),
// connects to the window over CDP, checks the page came from the dev server and rendered, and that an edit to a
// renderer file arrives by HMR (a marker is added to the home screen's footer and taken out again).
import { chromium } from '@playwright/test'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const out = process.argv[2] ?? tmpdir()
const root = fileURLToPath(new URL('..', import.meta.url))
const desktop = join(root, 'apps', 'desktop')
const file = join(desktop, 'src', 'renderer', 'src', 'features', 'shell', 'HomeScreen.tsx')
const anchor = "<span>{t('MIT licensed, no feature limits.')}</span>"
const marker = `hmr-check-${Date.now().toString(36)}`
const dir = mkdtempSync(join(tmpdir(), 'dbm-devmode-'))
const port = 19000 + Math.floor(Math.random() * 500)
const results = []
const check = (label, ok, detail = '') => {
  results.push(ok)
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${!ok && detail ? ` — ${detail}` : ''}`)
}

const original = readFileSync(file, 'utf8')
if (!original.includes(anchor)) throw new Error(`HomeScreen.tsx no longer has ${anchor}: update this check`)

const env = { ...process.env, HOME: join(dir, 'home'), DBM_USER_DATA: join(dir, 'data'), DBM_NO_UPDATE_CHECK: '1', DBM_LANGUAGE: 'en', DBM_E2E_BACKGROUND: '1' }
const dev = spawn('npx', ['electron-vite', 'dev', '--remoteDebuggingPort', String(port)], { cwd: desktop, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
let log = ''
dev.stdout.on('data', (d) => (log += d))
dev.stderr.on('data', (d) => (log += d))
const stop = () => {
  try {
    process.kill(-dev.pid, 'SIGTERM')
  } catch {
    // (Already gone.)
  }
}

let browser
try {
  const end = Date.now() + 120_000
  while (Date.now() < end) {
    try {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
      break
    } catch {
      await new Promise((r) => setTimeout(r, 1000))
    }
  }
  if (!browser) throw new Error(`no CDP on ${port}:\n${log.slice(-2000)}`)
  let page
  for (let i = 0; i < 120 && !page; i++) {
    page = browser.contexts().flatMap((c) => c.pages()).find((p) => /^http:\/\/(localhost|127\.0\.0\.1|\[::1\]):\d+/.test(p.url()))
    if (!page) await new Promise((r) => setTimeout(r, 500))
  }
  check('the window loads its page from the dev server', !!page, browser.contexts().flatMap((c) => c.pages()).map((p) => p.url()).join(', '))
  if (!page) throw new Error('no page')
  const footer = page.getByText('MIT licensed, no feature limits.')
  check('the page rendered through the proxy (the home screen is there)', await footer.waitFor({ timeout: 30_000 }).then(() => true, () => false))
  const viteClient = await page.evaluate(() => performance.getEntriesByType('resource').some((e) => e.name.includes('/@vite/client')))
  check('the Vite client (HMR) was loaded from the dev server', viteClient)

  writeFileSync(file, original.replace(anchor, `${anchor}<span>{' ${marker}'}</span>`))
  const arrived = await page.getByText(marker).waitFor({ timeout: 30_000 }).then(() => true, () => false)
  check('an edit to a renderer file arrives by HMR', arrived)
  const sameDocument = await page.evaluate(() => performance.getEntriesByType('navigation').length === 1 && !!document.querySelector('#root'))
  check('…without reloading the page', arrived && sameDocument)
  await page.screenshot({ path: join(out, 'dev-mode-hmr.png') })
  writeFileSync(file, original)
  check('reverting the edit arrives too', await page.getByText(marker).waitFor({ state: 'detached', timeout: 30_000 }).then(() => true, () => false))
} catch (err) {
  check('check ran', false, String(err.message).split('\n').slice(0, 5).join(' '))
} finally {
  if (readFileSync(file, 'utf8') !== original) writeFileSync(file, original)
  await browser?.close().catch(() => undefined)
  stop()
}
const failed = results.filter((ok) => !ok).length
console.log(`${results.length - failed} ok, ${failed} fail`)
process.exit(failed ? 1 : 0)
