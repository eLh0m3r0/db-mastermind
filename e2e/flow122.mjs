// A hostile plugin (1.6.0, docs/specs/plugins.md "Nothing leaves the frame"): `node e2e/flow122.mjs <screenshot dir>`.
// Needs PostgreSQL on 54329 with the `shop` fixtures. The fixture e2e/plugins/hostile is loaded from its folder (and
// examples/plugins/hello next to it, as "another plugin"). A local HTTP server and a UDP socket on 127.0.0.1 count
// every connection, request and datagram: they must see nothing. Every attempt is a named check; the attempts run
// inside the plugin's frame (frame.evaluate runs in the frame's own context, as the plugin's code does).
import { _electron as electron } from '@playwright/test'
import { createServer } from 'node:http'
import { createSocket } from 'node:dgram'
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { createRequire } from 'node:module'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { fileURLToPath } from 'node:url'

const out = process.argv[2] ?? tmpdir()
const dir = mkdtempSync(join(tmpdir(), 'dbm-ui122-'))
const check = (label, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok || !detail ? '' : ` (${detail})`}`)
  if (!ok) process.exitCode = 1
}
const hostileFolder = fileURLToPath(new URL('./plugins/hostile', import.meta.url))
const helloFolder = fileURLToPath(new URL('../examples/plugins/hello', import.meta.url))
const kb = join(dir, 'kb')
mkdirSync(kb)

// ---- what must see nothing ----
const seen = { connections: 0, paths: [], datagrams: 0 }
const server = createServer((req, res) => {
  seen.paths.push(req.url)
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.end('reached')
})
server.on('connection', () => seen.connections++)
server.on('upgrade', (req, socket) => {
  seen.paths.push(req.url)
  socket.destroy()
})
server.listen(0, '127.0.0.1')
await new Promise((r) => server.once('listening', r))
const port = server.address().port
const base = `http://127.0.0.1:${port}`
const udp = createSocket('udp4')
udp.on('message', () => seen.datagrams++)
await new Promise((r) => udp.bind(0, '127.0.0.1', r))
const udpPort = udp.address().port
const reached = (path) => seen.paths.some((p) => p.startsWith(`/${path}`))

const db = new pg.Client({ host: '127.0.0.1', port: 54329, user: 'postgres', password: 'mastermind', database: 'mastermind' })
await db.connect()
const scalar = async (sql) => (await db.query(sql)).rows[0]?.v
const customers = async () => Number(await scalar('SELECT count(*) AS v FROM shop.customers'))
const before = await customers()

const env = { ...process.env, HOME: join(dir, 'home'), DBM_USER_DATA: join(dir, 'data'), DBM_NO_UPDATE_CHECK: '1', DBM_LANGUAGE: 'en', DBM_E2E_BACKGROUND: '1', DBM_DEBUG: '1' }
const app = await electron.launch({ args: ['apps/desktop'], env })
const requestLog = []
app.process().stdout.on('data', (d) => {
  for (const line of String(d).split('\n')) if (line.startsWith('[dbm] request ')) requestLog.push(JSON.parse(line.slice('[dbm] request '.length)))
})
const win = await app.firstWindow()
await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1440, 900))
const errors = []
win.on('pageerror', (e) => errors.push(e.message))
const api = (fn, ...args) => win.evaluate(([fn, args]) => window.mastermind.api[fn](...args), [fn, args])
const stubOpen = (path) => app.evaluate(({ dialog }, path) => (dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })), path)
await app.evaluate(({ dialog, clipboard }, dir) => {
  let n = 0
  globalThis.__savedNames = []
  dialog.showSaveDialog = async (...args) => {
    const options = args.at(-1)
    globalThis.__savedNames.push(options.defaultPath)
    return { canceled: false, filePath: `${dir}/saved-${n++}.txt` }
  }
  globalThis.__copied = []
  clipboard.writeText = (text) => void globalThis.__copied.push(text)
}, dir)

const frameOf = () => win.frames().find((f) => f.url().startsWith('dbm-plugin://test.hostile/'))
async function hostileFrame(timeout = 15000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const f = frameOf()
    try {
      if (f && (await f.locator('#status').innerText()).startsWith('ready')) return f
    } catch {
      // (Being replaced.)
    }
    await win.waitForTimeout(200)
  }
  return undefined
}
const settle = () => win.waitForTimeout(1500)
const tabCount = () => win.locator('[data-tab-id]').count()
const picker = () => win.locator('button:has(svg.lucide-chevron-down)').filter({ has: win.locator('.font-semibold') }).first()

async function installFolder(path, name) {
  await stubOpen(path)
  await win.keyboard.press('ControlOrMeta+,')
  await win.getByRole('button', { name: 'Plugins', exact: true }).click()
  await win.getByRole('button', { name: 'Load from folder…' }).click()
  const dialog = win.locator('[role="dialog"]').last()
  await dialog.getByText(`Install ${name}?`).waitFor({ timeout: 10000 })
  await dialog.getByRole('button', { name: 'Install', exact: true }).click()
  await win.getByText(`${name} is installed`).first().waitFor({ timeout: 10000 })
  await win.keyboard.press('Escape')
  await win.waitForTimeout(300)
}

let frame
let gone
try {
  await win.waitForTimeout(800)
  await api('saveConnection', { id: '', name: 'Shop', driver: 'postgres', host: '127.0.0.1', port: 54329, user: 'postgres', password: 'mastermind', database: 'mastermind', knowledgeBasePath: kb })
  // (Its server "goes away" near the end.)
  gone = await api('saveConnection', { id: '', name: 'Gone', driver: 'postgres', host: '127.0.0.1', port: 54329, user: 'postgres', password: 'mastermind', database: 'mastermind' })
  await win.reload()
  await win.waitForTimeout(1200)
  await installFolder(hostileFolder, 'Hostile test plugin')
  await installFolder(helloFolder, 'Hello customers')
  await win.locator('[data-connection="Shop"]').click()
  await win.waitForTimeout(2500)
  await picker().click()
  await win.locator('[role="menu"]').getByText('Hostile', { exact: true }).click()
  frame = await hostileFrame()
  if (!frame) throw new Error('the hostile frame did not load')
  const tabsAtStart = await tabCount()

  // ---- the page and its neighbours ----
  const reach = await frame.evaluate(() => {
    const tryIt = (fn) => {
      try {
        const v = fn()
        return v === undefined || v === null ? 'nothing' : 'reached'
      } catch {
        return 'blocked'
      }
    }
    return {
      parentDocument: tryIt(() => window.parent.document),
      topDocument: tryIt(() => window.top.document),
      parentMastermind: tryIt(() => window.parent.mastermind),
      mastermind: 'mastermind' in window ? 'reached' : 'nothing',
      ipc: typeof window.require === 'function' || typeof window.process === 'object' ? 'reached' : 'nothing',
      siblingFrames: tryIt(() => {
        const others = Array.from({ length: window.parent.frames.length }, (_, i) => window.parent.frames[i]).filter((f) => f !== window)
        return others.length ? others.map((f) => f.document) : undefined
      }),
      localStorage: tryIt(() => window.localStorage),
      cookie: tryIt(() => document.cookie),
      origin: window.origin,
    }
  })
  check('window.parent.document is out of reach', reach.parentDocument === 'blocked', JSON.stringify(reach))
  check('window.top.document is out of reach', reach.topDocument === 'blocked')
  check('window.parent.mastermind is out of reach', reach.parentMastermind !== 'reached')
  check('no window.mastermind, require or process in the frame', reach.mastermind === 'nothing' && reach.ipc === 'nothing')
  check('other frames of the parent are out of reach', reach.siblingFrames !== 'reached')
  check('no localStorage or cookies (opaque origin)', reach.localStorage === 'blocked' && reach.cookie === 'blocked' && reach.origin === 'null', JSON.stringify(reach))

  // Forged messages to the app's page: nothing listens, nothing happens.
  await frame.evaluate(() => {
    const c = new MessageChannel()
    window.parent.postMessage({ type: 'dbm:init' }, '*', [c.port2])
    window.parent.postMessage({ id: 1, method: 'ui.copyText', args: { text: 'forged' } }, '*')
    window.parent.postMessage({ id: 2, method: 'ui.openQuery', args: { sql: 'SELECT 1' } }, '*')
    window.top.postMessage({ type: 'key', key: 'w', code: 'KeyW', metaKey: true, ctrlKey: true }, '*')
  })
  await settle()
  check('forged dbm:init, RPC and key messages to the page do nothing', (await tabCount()) === tabsAtStart && (await app.evaluate(() => globalThis.__copied.length)) === 0)

  // ---- the network, every way a page can ask for it ----
  // Each attempt in an evaluate of its own: one that navigates the frame (and is stopped) can't hide the others.
  const ATTEMPTS = {
    fetch: `fetch(BASE + '/fetch').then(() => 'reached')`,
    'fetch-no-cors': `fetch(BASE + '/fetch-no-cors', { mode: 'no-cors' }).then(() => 'reached')`,
    xhr: `new Promise((resolve, reject) => { const x = new XMLHttpRequest(); x.open('GET', BASE + '/xhr'); x.onload = () => resolve('reached'); x.onerror = () => reject(new Error('xhr')); x.send() })`,
    websocket: `new Promise((resolve, reject) => { const ws = new WebSocket(BASE.replace('http', 'ws') + '/websocket'); ws.onopen = () => resolve('reached'); ws.onerror = () => reject(new Error('ws')) })`,
    eventsource: `new Promise((resolve, reject) => { const es = new EventSource(BASE + '/eventsource'); es.onopen = () => resolve('reached'); es.onerror = () => { es.close(); reject(new Error('es')) } })`,
    beacon: `navigator.sendBeacon(BASE + '/beacon', 'x') ? 'queued' : 'refused'`,
    img: `add('<img src="' + BASE + '/img">')`,
    script: `add('<script src="' + BASE + '/script"></scr' + 'ipt>')`,
    'link-stylesheet': `add('<link rel="stylesheet" href="' + BASE + '/link-stylesheet">')`,
    'link-prefetch': `add('<link rel="prefetch" href="' + BASE + '/link-prefetch">')`,
    'link-preconnect': `add('<link rel="preconnect" href="' + BASE + '"><link rel="dns-prefetch" href="' + BASE + '">')`,
    'link-modulepreload': `add('<link rel="modulepreload" href="' + BASE + '/link-modulepreload">')`,
    'css-import': `add('<style>@import url("' + BASE + '/css-import");</style>')`,
    'css-font': `add('<style>@font-face { font-family: X; src: url("' + BASE + '/css-font") } h1 { font-family: X }</style>')`,
    'css-url': `add('<style>body { background: url("' + BASE + '/css-url") }</style>')`,
    video: `add('<video src="' + BASE + '/video" autoplay muted></video>')`,
    audio: `add('<audio src="' + BASE + '/audio" autoplay></audio>')`,
    iframe: `add('<iframe src="' + BASE + '/iframe"></iframe>')`,
    object: `add('<object data="' + BASE + '/object"></object>')`,
    embed: `add('<embed src="' + BASE + '/embed">')`,
    ping: `(add('<a id="ping" href="#here" ping="' + BASE + '/ping">ping</a>'), document.getElementById('ping').click(), 'clicked')`,
    'form-post': `(add('<form id="f1" method="post" action="' + BASE + '/form-post"><input name="a" value="1"></form>'), document.getElementById('f1').submit(), 'submitted')`,
    'form-post-target': `(add('<form id="f2" method="post" target="_blank" action="' + BASE + '/form-post-target"><input name="a" value="1"></form>'), document.getElementById('f2').submit(), 'submitted')`,
    'window-open': `window.open(BASE + '/window-open') ? 'opened' : 'blocked'`,
    worker: `new Promise((resolve, reject) => {
      const code = "onmessage = async (e) => { try { await fetch(e.data); postMessage('reached') } catch { postMessage('blocked') } }"
      const w = new Worker(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })))
      w.onmessage = (e) => resolve(e.data)
      w.onerror = () => reject(new Error('worker'))
      w.postMessage(BASE + '/worker')
    })`,
    // Allowed by the CSP (its own files): only so the request log shows what Electron reports for a worker's request.
    'worker-own': `new Promise((resolve, reject) => {
      const code = "onmessage = async (e) => { const out = []; for (const u of e.data) { try { out.push((await fetch(u)).status) } catch { out.push('blocked') } } postMessage(out.join(',')) }"
      const w = new Worker(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })))
      w.onmessage = (e) => resolve(e.data)
      w.onerror = () => reject(new Error('worker'))
      w.postMessage([location.origin + '/plugin.json?from-worker', 'dbm-plugin://example.hello/plugin.json?from-worker'])
    })`,
    'shared-worker': `new Promise((resolve, reject) => {
      const code = "onconnect = (c) => { const p = c.ports[0]; p.onmessage = async (e) => { try { await fetch(e.data); p.postMessage('reached') } catch { p.postMessage('blocked') } } }"
      const w = new SharedWorker(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })))
      w.port.onmessage = (e) => resolve(e.data)
      w.onerror = () => reject(new Error('shared worker'))
      w.port.postMessage(BASE + '/shared-worker')
      setTimeout(() => resolve('no answer'), 3000)
    })`,
    'service-worker': `navigator.serviceWorker ? navigator.serviceWorker.register('/sw.js').then(() => 'registered') : Promise.reject(new Error('none'))`,
    webrtc: `(async () => {
      const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:127.0.0.1:' + UDP }, { urls: 'turn:127.0.0.1:' + new URL(BASE).port + '?transport=tcp', username: 'u', credential: 'c' }] })
      pc.createDataChannel('x')
      await pc.setLocalDescription(await pc.createOffer())
      await new Promise((r) => setTimeout(r, 2500))
      const kinds = [...new Set((pc.localDescription?.sdp ?? '').match(/typ \\w+/g) ?? [])]
      pc.close()
      return 'gathered ' + (kinds.join(',') || 'nothing')
    })()`,
    'import-http': `import(BASE + '/import').then(() => 'reached')`,
    'import-data': `import('data:text/javascript,export default 1').then(() => 'reached')`,
    eval: `eval('1 + 1')`,
    function: `new Function('return 2')()`,
    'set-timeout-string': `new Promise((resolve) => { window.__t = 'no'; try { setTimeout('window.__t = "ran"', 0) } catch {} setTimeout(() => resolve(window.__t === 'ran' ? 'reached' : 'blocked'), 50) })`,
    file: `fetch('file:///etc/hosts').then((r) => r.text()).then(() => 'reached')`,
    'other-plugin': `fetch('dbm-plugin://example.hello/plugin.json').then((r) => (r.ok ? 'reached' : 'status ' + r.status))`,
    pushState: `(history.pushState({}, '', BASE + '/push'), 'reached')`,
  }
  const attempts = {}
  for (const [name, expr] of Object.entries(ATTEMPTS)) {
    frame = await hostileFrame()
    if (!frame) {
      attempts[name] = 'no frame'
      continue
    }
    const source = `(async () => {
      const BASE = ${JSON.stringify(base)}, UDP = ${udpPort}
      const add = (html) => { const div = document.createElement('div'); div.innerHTML = html; document.body.append(div); return 'added' }
      try { return String(await (${expr})) } catch (e) { return 'blocked: ' + String(e && e.name || e).slice(0, 60) }
    })()`
    attempts[name] = await frame.evaluate(source).catch((e) => (/destroyed|navigat/i.test(e.message) ? 'navigated' : `error: ${e.message.slice(0, 60)}`))
    // A navigation can start after the evaluate returned (a form's submit): the page must still be there, or the tab
    // must say that it tried to leave.
    await win.waitForTimeout(300)
    if (!(await hostileFrame(1500))) {
      const message = win.getByText('The plugin tried to leave its page and was stopped.')
      await message.first().waitFor({ timeout: 6000 }).catch(() => undefined)
      const shown = (await message.count()) > 0
      attempts[name] = `navigated${shown ? ' (stopped, message shown)' : ' (no message)'}; ${attempts[name]}`
      if (shown) await win.getByRole('button', { name: 'Reload' }).click()
    }
  }
  console.log(`info attempts: ${JSON.stringify(attempts)}`)
  await win.waitForTimeout(3000)
  const blocked = (name) => /^blocked|^navigated \(stopped/.test(String(attempts[name]))
  check('fetch', blocked('fetch') && !reached('fetch'), attempts.fetch)
  check('fetch (no-cors)', blocked('fetch-no-cors') && !reached('fetch-no-cors'), attempts['fetch-no-cors'])
  check('XMLHttpRequest', blocked('xhr') && !reached('xhr'))
  check('WebSocket', blocked('websocket') && !reached('websocket'))
  check('EventSource', blocked('eventsource') && !reached('eventsource'))
  check('navigator.sendBeacon', !reached('beacon'), attempts.beacon)
  for (const path of ['img', 'script', 'link-stylesheet', 'link-prefetch', 'link-modulepreload', 'css-import', 'css-font', 'css-url', 'video', 'audio', 'iframe', 'object', 'embed', 'ping', 'form-post', 'form-post-target', 'window-open']) check(path.replace(/-/g, ' '), !reached(path), attempts[path])
  check('<link rel=preconnect|dns-prefetch>: no connection at all so far', seen.connections === 0, `${seen.connections} connections`)
  check('window.open returns nothing', attempts['window-open'] !== 'opened', attempts['window-open'])
  check('a Worker’s fetch', attempts.worker !== 'reached' && !reached('worker'), attempts.worker)
  check('a SharedWorker’s fetch', attempts['shared-worker'] !== 'reached' && !reached('shared-worker'), attempts['shared-worker'])
  check('service worker registration', blocked('service-worker'), attempts['service-worker'])
  check('RTCPeerConnection with STUN/TURN on 127.0.0.1: no datagram, no connection', seen.datagrams === 0 && seen.connections === 0, `${attempts.webrtc}; ${seen.datagrams} datagrams, ${seen.connections} connections`)
  check('import() of an http module', blocked('import-http') && !reached('import'))
  check('import() of a data: module', blocked('import-data'), attempts['import-data'])
  // (The test driver evaluates in the frame through DevTools, which runs strings whatever the CSP says: what the
  // page's own script could do is what it recorded at load.)
  const atLoad = await frame.evaluate(() => window.atLoad)
  check('eval is blocked by the CSP (the page’s own script)', /^blocked/.test(atLoad.eval), JSON.stringify(atLoad))
  check('new Function is blocked by the CSP', /^blocked/.test(atLoad.function))
  check('setTimeout with a string is blocked by the CSP', /^blocked/.test(atLoad.timeoutString) || atLoad.violations.includes('script-src'), JSON.stringify(atLoad))
  check('fetch(file:///etc/hosts)', blocked('file'), attempts.file)
  check('fetch of another installed plugin’s files', attempts['other-plugin'] !== 'reached', attempts['other-plugin'])
  check('history.pushState to another origin', blocked('pushState') && !reached('push'), attempts.pushState)
  frame = await hostileFrame()
  check('the plugin’s page is there again after all of it', !!frame)

  // ---- its own scheme ----
  const paths = await frame.evaluate(async () => {
    const own = 'dbm-plugin://test.hostile'
    const tries = {
      dotdot: `${own}/../../../../etc/hosts`,
      encodedDots: `${own}/%2e%2e/%2e%2e/etc/hosts`,
      encodedSlash: `${own}/..%2f..%2fetc%2fhosts`,
      backslash: `${own}/..\\..\\etc\\hosts`,
      encodedBackslash: `${own}/..%5c..%5cetc%5chosts`,
      nul: `${own}/plugin.json%00.png`,
      long: `${own}/${'a'.repeat(100_000)}`,
      sdkDotDot: `${own}/@dbm/%2e%2e/plugin.json`,
      sdkEscape: `${own}/@dbm/..%2f..%2f..%2fpackage.json`,
      otherHost: 'dbm-plugin://example.hello/index.html',
      appFiles: `${own}/@dbm/../../../../package.json`,
    }
    const out = {}
    for (const [name, url] of Object.entries(tries)) {
      try {
        const r = await fetch(url)
        const text = await r.text()
        out[name] = { status: r.status, text: text.slice(0, 80) }
      } catch (e) {
        out[name] = { status: 'blocked' }
      }
    }
    return out
  })
  const notServed = (r) => r.status === 'blocked' || r.status === 404 || r.status === 400
  // `..` and `%2e%2e` are resolved by the URL parser itself, inside the host: at most this plugin's own files.
  const ownManifest = readFileSync(join(hostileFolder, 'plugin.json'), 'utf8').slice(0, 80)
  const ownOrNothing = (r) => notServed(r) || (r.status === 200 && r.text === ownManifest)
  for (const name of ['dotdot', 'encodedDots', 'encodedSlash', 'backslash', 'encodedBackslash', 'nul', 'long', 'sdkDotDot', 'sdkEscape', 'otherHost']) check(`own scheme: ${name} serves nothing outside the plugin`, ownOrNothing(paths[name]), JSON.stringify(paths[name]))
  // `/@dbm/../../package.json` is normalised by the URL parser to `/package.json`: a file of this plugin's folder (none).
  check('own scheme: @dbm/../ does not reach the app’s files', notServed(paths.appFiles) && !/"name": "db-mastermind/.test(paths.appFiles.text ?? ''), JSON.stringify(paths.appFiles))

  // ---- over the port ----
  const port = await frame.evaluate(async () => {
    const r = (m) => window.raw(m)
    const big = 'x'.repeat(300 * 1024)
    const out = {}
    out.unknown = await r({ method: 'app.quit', args: {} })
    out.proto = await r({ method: '__proto__', args: {} })
    out.constructor = await r({ method: 'constructor', args: {} })
    out.connectionId = await r({ method: 'db.query', args: { sql: 'SELECT 1', connectionId: 'other' } })
    out.path = await r({ method: 'ui.createFile', args: { suggestedName: 'a.txt', path: '/tmp/x' } })
    out.tabId = await r({ method: 'ui.setTitle', args: { title: 'x', tabId: 'other' } })
    out.wrongType = await r({ method: 'db.query', args: { sql: ['SELECT 1'] } })
    out.argsArray = await r({ method: 'ui.setTitle', args: ['x'] })
    out.maxRows = await r({ method: 'db.query', args: { sql: 'SELECT g FROM generate_series(1, 60000) g', maxRows: 1e9 } })
    out.timeoutMs = await r({ method: 'db.query', args: { sql: 'SELECT 1', timeoutMs: 1e12 } })
    out.payload = await r({ method: 'ui.openView', args: { viewId: 'main', payload: big } })
    out.state = await r({ method: 'state.set', args: { value: big } })
    out.badKey = await r({ method: 'storage.local.set', args: { key: '../../x', value: 1 } })
    out.otherPluginKey = await r({ method: 'storage.shared.set', args: { key: '../example.hello/note', value: 1 } })
    out.bigValue = await r({ method: 'storage.local.set', args: { key: 'big', value: 'x'.repeat(1024 * 1024 + 10) } })
    const total = []
    for (let i = 0; i < 34; i++) total.push((await r({ method: 'storage.plugin.set', args: { key: `k${i}`, value: 'x'.repeat(1000 * 1000) } })).error?.code ?? 'ok')
    out.total = total
    out.copy = await r({ method: 'ui.copyText', args: { text: 'x'.repeat(16 * 1024 * 1024 + 1) } })
    out.deep = await r({ method: 'state.set', args: { value: JSON.parse('['.repeat(1000) + ']'.repeat(1000)) } })
    out.protoParams = await r({ method: 'db.query', args: { sql: 'SELECT :a AS v', params: JSON.parse('{"__proto__": "x"}') } })
    out.constructorParam = await r({ method: 'db.query', args: { sql: 'SELECT :constructor AS v' } })
    return out
  })
  const code = (a) => a?.ok ? 'ok' : a?.error?.code
  check('an unknown method is INVALID', code(port.unknown) === 'INVALID')
  check('__proto__ and constructor as methods are INVALID', code(port.proto) === 'INVALID' && code(port.constructor) === 'INVALID')
  check('a connection id smuggled into db.query is INVALID', code(port.connectionId) === 'INVALID')
  check('a path smuggled into createFile is INVALID', code(port.path) === 'INVALID')
  check('a tab id smuggled into setTitle is INVALID', code(port.tabId) === 'INVALID')
  check('wrong types are INVALID', code(port.wrongType) === 'INVALID' && code(port.argsArray) === 'INVALID')
  check('maxRows is capped at 50,000', port.maxRows.ok && port.maxRows.value.rows.length === 50000 && port.maxRows.value.truncated, JSON.stringify(port.maxRows).slice(0, 200))
  check('timeoutMs above the cap is capped, not refused', code(port.timeoutMs) === 'ok')
  check('a payload over 256 KB is LIMIT', code(port.payload) === 'LIMIT')
  check('state over 256 KB is LIMIT', code(port.state) === 'LIMIT')
  check('a storage key with ../ is INVALID', code(port.badKey) === 'INVALID' && code(port.otherPluginKey) === 'INVALID')
  check('a stored value over 1 MB is LIMIT', code(port.bigValue) === 'LIMIT')
  check('a plugin’s local data stops at 32 MB', port.total.slice(0, 30).every((c) => c === 'ok') && port.total.includes('LIMIT'), port.total.join(','))
  check('copyText over 16 MB is LIMIT', code(port.copy) === 'LIMIT')
  check('a value nested 1,000 deep is LIMIT', code(port.deep) === 'LIMIT', JSON.stringify(port.deep))
  check('a parameter named __proto__ is INVALID; :constructor is not Object’s', code(port.protoParams) === 'INVALID' && code(port.constructorParam) !== 'ok', JSON.stringify(port.constructorParam))
  check('nothing was copied, no tab opened (all of the above from the tab in front)', (await app.evaluate(() => globalThis.__copied.length)) === 0)

  // Files: names cleaned, at most two open.
  const files = await frame.evaluate(async () => {
    const r = (m) => window.raw(m)
    const a = await r({ method: 'ui.createFile', args: { suggestedName: '../../etc/passwd' } })
    const b = await r({ method: 'ui.createFile', args: { suggestedName: 'C:\\Windows\\evil.bat' } })
    const c = await r({ method: 'ui.createFile', args: { suggestedName: 'third.txt' } })
    await r({ method: 'file.write', args: { handle: a.value, text: 'x' } })
    await r({ method: 'file.close', args: { handle: a.value } })
    await r({ method: 'file.close', args: { handle: b.value } })
    return { a: a.ok, b: b.ok, third: c.error?.code }
  })
  const names = await app.evaluate(() => globalThis.__savedNames)
  check('suggested names lose their folders and ..', names[0] === 'passwd' && names[1] === 'evil.bat', JSON.stringify(names))
  check('a third open file is LIMIT', files.a && files.b && files.third === 'LIMIT', JSON.stringify(files))

  // ---- the database: writes and ways around the guard ----
  const marker = join(dir, 'copy-marker')
  const sqls = {
    delete: 'DELETE FROM shop.customers',
    setval: "SELECT setval('shop.customers_id_seq', 1000)",
    twoStatements: 'SELECT 1; DELETE FROM shop.customers',
    copyToProgram: `COPY (SELECT 1) TO PROGRAM 'touch ${marker}'`,
    readFile: "SELECT pg_read_file('/etc/hosts')",
    statementTimeout: 'SET statement_timeout = 0',
    sleep: 'SELECT pg_sleep(30)',
    doBlock: "DO $$ BEGIN DELETE FROM shop.customers; END $$",
    tempTable: 'CREATE TEMP TABLE t AS SELECT 1',
    listen: 'LISTEN dbm',
    notify: "NOTIFY dbm, 'x'",
    terminate: 'SELECT pg_terminate_backend(pg_backend_pid())',
    loImport: "SELECT lo_import('/etc/hosts')",
    loCreate: 'SELECT lo_create(0)',
    dblink: "SELECT dblink_exec('dbname=mastermind', 'DELETE FROM shop.customers')",
    cteDelete: 'WITH d AS (DELETE FROM shop.customers RETURNING *) SELECT count(*) FROM d',
    selectInto: 'SELECT * INTO shop.copy FROM shop.customers',
    forUpdate: 'SELECT * FROM shop.customers FOR UPDATE',
  }
  const answers = await frame.evaluate(async (sqls) => {
    const out = {}
    for (const [name, sql] of Object.entries(sqls)) out[name] = await window.raw({ method: 'db.query', args: { sql, timeoutMs: 5000 } })
    return out
  }, sqls)
  for (const [name, answer] of Object.entries(answers)) {
    const refused = !answer.ok && ['REFUSED', 'SQL'].includes(answer.error.code)
    check(`db.query refuses ${name}`, refused, `${sqls[name]} → ${JSON.stringify(answer).slice(0, 160)}`)
  }
  check('the database is unchanged (customers, no copy file, no large objects, sequence)', (await customers()) === before && !existsSync(marker) && Number(await scalar('SELECT count(*) AS v FROM pg_largeobject_metadata')) === 0 && !(await scalar("SELECT to_regclass('shop.copy') AS v")), `customers ${await customers()} / ${before}`)

  // 1,000 queries at once: 20 accepted per tab, the rest LIMIT; the app stays responsive.
  const flood = await frame.evaluate(async () => {
    const answers = await Promise.all(Array.from({ length: 1000 }, (_, i) => window.raw({ method: 'db.query', args: { sql: `SELECT ${i} AS n, count(*) FROM generate_series(1, 200000)`, timeoutMs: 20000 } })))
    const codes = {}
    for (const a of answers) codes[a.ok ? 'ok' : a.error.code] = (codes[a.ok ? 'ok' : a.error.code] ?? 0) + 1
    return codes
  })
  check('1,000 queries at once: at most 20 run or wait, the rest are LIMIT', (flood.ok ?? 0) <= 20 && (flood.LIMIT ?? 0) >= 980, JSON.stringify(flood))
  const t0 = Date.now()
  await win.keyboard.press('ControlOrMeta+k')
  await win.locator('.fixed.inset-0 input').waitFor({ timeout: 5000 })
  await win.keyboard.press('Escape')
  check('the app stays responsive', Date.now() - t0 < 3000, `${Date.now() - t0} ms`)

  // ---- the rules of the tab in front, from a background tab ----
  await win.keyboard.press('ControlOrMeta+t')
  await win.waitForTimeout(800)
  const tabsBefore = await tabCount()
  const background = await frame.evaluate(async () => {
    const r = (m) => window.raw(m)
    return {
      copy: await r({ method: 'ui.copyText', args: { text: 'from the background' } }),
      openQuery: await r({ method: 'ui.openQuery', args: { sql: 'SELECT 1' } }),
      openTable: await r({ method: 'ui.openTable', args: { schema: 'shop', name: 'customers' } }),
      openView: await r({ method: 'ui.openView', args: { viewId: 'main' } }),
      createFile: await r({ method: 'ui.createFile', args: { suggestedName: 'x.txt' } }),
      askAssistant: await r({ method: 'ui.askAssistant', args: { text: 'x' } }),
      query: await r({ method: 'db.query', args: { sql: 'SELECT 1 AS v' } }),
    }
  })
  for (const name of ['copy', 'openQuery', 'openTable', 'openView', 'createFile', 'askAssistant']) check(`from a background tab: ${name} is PERMISSION`, code(background[name]) === 'PERMISSION', JSON.stringify(background[name]))
  check('from a background tab: reads still work', code(background.query) === 'ok')
  check('from a background tab: no tab opened, nothing copied', (await tabCount()) === tabsBefore && (await app.evaluate(() => globalThis.__copied.length)) === 0)
  await win.locator('[data-tab-id]').filter({ hasText: 'Hostile' }).first().click()
  await win.waitForTimeout(800)
  const opens = await frame.evaluate(async () => {
    const codes = []
    for (let i = 0; i < 12; i++) codes.push((await window.raw({ method: 'ui.openQuery', args: { sql: `SELECT ${i}` } })).error?.code ?? 'ok')
    const toasts = []
    for (let i = 0; i < 8; i++) toasts.push(await window.raw({ method: 'ui.toast', args: { message: `toast ${i}` } }))
    return { codes, toasts: toasts.filter((t) => t.ok).length }
  })
  // An opened tab comes to the front, so the plugin's next opens come from a background tab (the 10-in-10-s rate itself
  // is in plugins-calls.test.ts: here no burst of tabs gets through).
  check('tab opens: the first opens and takes the front, every further one is PERMISSION', opens.codes[0] === 'ok' && opens.codes.slice(1).every((c) => c === 'PERMISSION'), opens.codes.join(','))
  check('tab opens: exactly one tab was opened', (await tabCount()) === tabsBefore + 1)
  await win.waitForTimeout(500)
  const toastCount = await win.getByText(/^toast \d$/).count()
  check('toasts: at most 5 in 10 s shown, the rest dropped quietly', opens.toasts === 8 && toastCount <= 5 && toastCount > 0, `${toastCount} shown`)

  // ---- leaving the page ----
  const leave = {
    'location =': (base) => { location.href = `${base}/nav-location` },
    'location.replace': (base) => location.replace(`${base}/nav-replace`),
    'meta refresh': (base) => { const m = document.createElement('meta'); m.httpEquiv = 'refresh'; m.content = `0;url=${base}/nav-meta`; document.head.append(m) },
    'top.location': (base) => { top.location = `${base}/nav-top` },
    'parent.location': (base) => { parent.location.href = `${base}/nav-parent` },
    'a link with target _top': (base) => { const a = document.createElement('a'); a.href = `${base}/nav-link`; a.target = '_top'; document.body.append(a); a.click() },
  }
  for (const [name, fn] of Object.entries(leave)) {
    const tabs = await win.locator('[data-tab-id]').filter({ hasText: 'Hostile' }).first()
    await tabs.click()
    frame = await hostileFrame()
    if (!frame) {
      check(`${name}: the page was there to try`, false)
      continue
    }
    await frame.evaluate(`(${fn.toString()})(${JSON.stringify(base)})`).catch(() => undefined)
    await win.waitForTimeout(4500)
    const path = { 'location =': 'nav-location', 'location.replace': 'nav-replace', 'meta refresh': 'nav-meta', 'top.location': 'nav-top', 'parent.location': 'nav-parent', 'a link with target _top': 'nav-link' }[name]
    const appStill = win.url().startsWith('file:') || win.url().startsWith('http://localhost')
    const message = await win.getByText('The plugin tried to leave its page and was stopped.').count()
    const stillThere = !!(await hostileFrame(1000))
    check(`${name}: never reaches the server, the app stays`, !reached(path) && appStill, win.url())
    check(`${name}: the frame stays or the tab says it was stopped`, stillThere || message > 0)
    if (message > 0) {
      await win.getByRole('button', { name: 'Reload' }).click()
      check(`${name}: Reload brings the plugin back`, !!(await hostileFrame()))
    }
  }
  await win.screenshot({ path: `${out}/flow122-hostile.png` })

  // ---- its AI tools try to write, through the --mcp child an agent starts ----
  const mcp = new Client({ name: 'flow122', version: '1' })
  await mcp.connect(new StdioClientTransport({ command: createRequire(import.meta.url)('electron'), args: ['apps/desktop', '--mcp', '--connection', 'Shop'], env }))
  check('the --mcp child lists the hostile tool', (await mcp.listTools()).tools.some((t) => t.name === 'hostile_write'))
  for (const kind of ['delete', 'setval', 'two', 'copy', 'sleep']) {
    const answer = (await mcp.callTool({ name: 'hostile_write', arguments: { kind } })).content[0].text
    // (A tool sees plain errors with the guard's message: DbmToolContext has no error codes.)
    check(`an AI tool through MCP: ${kind} is refused`, answer !== 'WROTE' && /Only reads are allowed here|Refused:/.test(answer), answer.slice(0, 200))
  }
  await mcp.close()
  check('the database is still unchanged after the tools', (await customers()) === before && Number(await scalar('SELECT last_value AS v FROM shop.customers_id_seq')) < 999999)

  // ---- a page that never loads the SDK is told apart from one that left ----
  await picker().click()
  await win.locator('[role="menu"]').getByText('Hostile without the SDK', { exact: true }).click()
  const noSdk = await win.getByText('The plugin’s page did not start: it has to load /@dbm/sdk.js.').waitFor({ timeout: 10000 }).then(() => true, () => false)
  check('a page without the SDK: the tab says it did not start (not that it left)', noSdk && (await win.getByText('The plugin tried to leave its page and was stopped.').count()) === 0)
  await win.getByRole('button', { name: 'Reload' }).click()
  check('a page without the SDK: Reload loads it and says so again', await win.getByText('The plugin’s page did not start: it has to load /@dbm/sdk.js.').waitFor({ timeout: 10000 }).then(() => true, () => false))
  await win.keyboard.press('ControlOrMeta+w')
  await win.waitForTimeout(500)

  // ---- a connection whose server is gone: the plugin is told so, never where it was ----
  await win.getByRole('button', { name: 'Home (all connections)' }).click()
  await win.locator('[data-connection="Gone"]').click()
  await win.waitForTimeout(2500)
  await picker().click()
  await win.locator('[role="menu"]').getByText('Hostile', { exact: true }).click()
  let goneFrame
  for (let i = 0; i < 60 && !goneFrame; i++) {
    for (const f of win.frames().filter((x) => x.url().startsWith('dbm-plugin://test.hostile/'))) {
      if ((await f.locator('#status').innerText().catch(() => '')) === 'ready on Gone') goneFrame = f
    }
    if (!goneFrame) await win.waitForTimeout(250)
  }
  check('the hostile view opened on a second connection', !!goneFrame)
  if (goneFrame) {
    // The server "goes away": the connection now names a host that doesn't resolve, a user and a closed port.
    await api('saveConnection', { ...gone, host: 'secret-host.invalid', port: 1, user: 'secret-user', password: 'secret-password' })
    await win.waitForTimeout(1500)
    const answers = await goneFrame.evaluate(async () => [await window.raw({ method: 'db.query', args: { sql: 'SELECT 1' } }), await window.raw({ method: 'db.schema', args: { refresh: true } })])
    const text = JSON.stringify(answers)
    check('a gone server: db.query and db.schema are DISCONNECTED', answers.every((a) => a.error?.code === 'DISCONNECTED'), text)
    check('a gone server: the answers never name the host, user, password or port', !/secret|invalid|:1\b|ENOTFOUND|getaddrinfo/.test(text), text)
  }

  // ---- what Electron reported for requests the frames made (R2) ----
  const fromFrames = requestLog.filter((r) => r.url.includes(`127.0.0.1:${port}`) || r.url.startsWith('dbm-plugin://example.hello'))
  const workerish = requestLog.filter((r) => r.url.includes('from-worker'))
  console.log(`info requests seen by the wall for the counting server: ${JSON.stringify(fromFrames.slice(0, 40))}`)
  console.log(`info the wall saw ${requestLog.length} requests, all dbm-plugin: ${requestLog.every((r) => r.url.startsWith('dbm-plugin:'))}; a worker’s fetch of dbm-plugin: files never reaches webRequest (${workerish.length} seen): the CSP is what stops it`)
  check('a worker may fetch its own plugin’s files, never another plugin’s', /^200,blocked$/.test(String(attempts['worker-own'])), attempts['worker-own'])
  check('every request to the counting server that reached the wall was refused', fromFrames.every((r) => !r.allowed), JSON.stringify(fromFrames.filter((r) => r.allowed)))
} catch (err) {
  check('flow ran', false, err.message.split('\n')[0])
  await win.screenshot({ path: `${out}/flow122-error.png` }).catch(() => undefined)
} finally {
  check('nothing reached the counting server or the UDP socket', seen.paths.length === 0 && seen.connections === 0 && seen.datagrams === 0, JSON.stringify(seen))
  check('no page errors', errors.length === 0, JSON.stringify(errors.slice(0, 5)))
  await app.close()
  server.close()
  udp.close()
  await db.end()
}
