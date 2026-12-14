import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { strToU8, zipSync, type Zippable } from 'fflate'
import { describe, expect, it } from 'vitest'
import { pluginCsp, pluginResponse, pluginUrlTarget } from '../src/main/plugins/protocol'
import { frameNavigationAllowed, requestAllowed, type FrameLike } from '../src/main/plugins/requests'
import { PluginRegistry, type PluginPolicy } from '../src/main/plugins/registry'
import { themeCss } from '../../../packages/plugin-sdk/theme-source.mjs'

const tmp = () => mkdtempSync(join(tmpdir(), 'dbm-plugin-frames-'))
const SDK = { 'sdk.js': '/* sdk */', 'theme.css': '/* theme */', 'dbm.d.ts': '/* types */' }

const manifest = (id: string, version = '1.0.0', extra: object = {}) =>
  JSON.stringify({ id, name: `Plugin ${id}`, version, apiVersion: 0, permissions: ['read'], contributes: { views: [{ id: 'main', title: 'Main', entry: 'index.html', scope: 'connection' }] }, ...extra })

function folder(id: string, files: Record<string, string> = {}) {
  const dir = join(tmp(), id)
  mkdirSync(dir)
  writeFileSync(join(dir, 'plugin.json'), manifest(id))
  writeFileSync(join(dir, 'index.html'), '<h1>hi</h1>')
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true })
    writeFileSync(join(dir, name), text)
  }
  return dir
}

function packageFile(id: string, version = '1.0.0', extra: Zippable = {}) {
  const file = join(tmp(), `${id}.dbmplugin`)
  writeFileSync(file, zipSync({ 'plugin.json': strToU8(manifest(id, version)), 'index.html': strToU8(`<h1>${version}</h1>`), ...extra }))
  return file
}

function registry(policy: PluginPolicy = { allowPlugins: true }, dataDir = tmp()) {
  return new PluginRegistry({ dataDir, appVersion: '1.6.0', policy: () => policy })
}

describe('the dbm-plugin scheme', () => {
  it('reads plugin and path from a URL, refusing anything that is not plainly a package path', () => {
    expect(pluginUrlTarget('dbm-plugin://example.hello/index.html')).toEqual({ id: 'example.hello', path: 'index.html' })
    expect(pluginUrlTarget('dbm-plugin://example.hello/js/app%20x.js?x=1#y')).toEqual({ id: 'example.hello', path: 'js/app x.js' })
    expect(pluginUrlTarget('dbm-plugin://example.hello/@dbm/sdk.js')).toEqual({ id: 'example.hello', path: '@dbm/sdk.js' })
    for (const bad of [
      'dbm-plugin://example.hello/%2e%2e/secret',
      'dbm-plugin://example.hello/a/%2E%2E/%2E%2E/x',
      'dbm-plugin://example.hello/..%2fx',
      'dbm-plugin://example.hello/a%5c..%5cx',
      'dbm-plugin://example.hello/a\\..\\x',
      'dbm-plugin://example.hello/%00x',
      'dbm-plugin://example.hello/C:%5cx',
      'dbm-plugin://example.hello/%E0%A4%A',
      'dbm-plugin://user:pw@example.hello/index.html',
      'dbm-plugin://example.hello:99/index.html',
      'file:///etc/passwd',
    ]) {
      expect(pluginUrlTarget(bad), bad).toBeUndefined()
    }
  })

  it('serves a runnable plugin’s files with the headers and CSP, the SDK from the app, and 404 for everything else', async () => {
    const dir = folder('example.hello', { 'app.js': 'x', 'data.bin': 'x', 'Secret.html': 'y', '@dbm/sdk.js': 'fake' })
    const other = folder('example.other', { 'secret.json': '{"s":1}' })
    const outside = join(dir, '..', 'outside.html')
    writeFileSync(outside, 'outside')
    symlinkSync(outside, join(dir, 'link.html'))
    const plugins: Record<string, { root: string }> = { 'example.hello': { root: dir }, 'example.other': { root: other } }
    const reg = { runnable: (id: string) => plugins[id] as never }
    const html = await pluginResponse(reg, SDK, 'dbm-plugin://example.hello/index.html')
    expect(html.status).toBe(200)
    expect(await html.text()).toBe('<h1>hi</h1>')
    expect(html.headers.get('content-security-policy')).toBe(pluginCsp('example.hello'))
    expect(html.headers.get('content-security-policy')).toContain("default-src 'none'")
    expect(html.headers.get('content-security-policy')).toContain('connect-src dbm-plugin://example.hello;')
    expect(html.headers.get('x-content-type-options')).toBe('nosniff')
    expect(html.headers.get('cache-control')).toBe('no-store')
    expect(html.headers.get('access-control-allow-origin')).toBe('*')
    const js = await pluginResponse(reg, SDK, 'dbm-plugin://example.hello/app.js')
    expect(js.headers.get('content-type')).toMatch(/^text\/javascript/)
    expect(js.headers.get('content-security-policy')).toBeNull()
    // The app's SDK, never the package's file of the same name.
    expect(await (await pluginResponse(reg, SDK, 'dbm-plugin://example.hello/@dbm/sdk.js')).text()).toBe('/* sdk */')
    expect((await pluginResponse(reg, SDK, 'dbm-plugin://example.hello/@dbm/other.js')).status).toBe(404)
    for (const url of [
      'dbm-plugin://example.hello/data.bin',
      'dbm-plugin://example.hello/link.html',
      'dbm-plugin://example.hello/missing.html',
      'dbm-plugin://example.hello/%2e%2e/outside.html',
      'dbm-plugin://example.hello/..%2Foutside.html',
      'dbm-plugin://example.hello/..%5Coutside.html',
      'dbm-plugin://example.hello/../example.other/secret.json',
      'dbm-plugin://example.gone/index.html',
    ]) {
      expect((await pluginResponse(reg, SDK, url)).status, url).toBe(404)
    }
    // Another plugin's files only under its own host (its own origin and CSP).
    expect((await pluginResponse(reg, SDK, 'dbm-plugin://example.other/secret.json')).status).toBe(200)
    expect((await pluginResponse(reg, SDK, 'dbm-plugin://example.hello/index.html', 'POST')).status).toBe(405)
  })
})

describe('the walls around plugin frames', () => {
  const main: FrameLike = { url: 'file:///app/index.html', parent: null }
  const fresh: FrameLike = { url: '', parent: main }
  const pluginA: FrameLike = { url: 'dbm-plugin://example.a/index.html', parent: main }
  const nested: FrameLike = { url: 'about:srcdoc', parent: pluginA }

  it('lets a plugin frame reach only its own files, data: and blob:', () => {
    const ok = (url: string, frame: FrameLike | null, resourceType = 'xhr') => requestAllowed({ url, frame, resourceType })
    expect(ok('dbm-plugin://example.a/data.json', pluginA)).toBe(true)
    expect(ok('data:text/plain,x', pluginA)).toBe(true)
    expect(ok('blob:dbm-plugin://example.a/123', pluginA)).toBe(true)
    for (const url of ['https://example.com/x', 'http://127.0.0.1:3000/mcp', 'ws://localhost:1/x', 'file:///etc/passwd', 'dbm-plugin://example.b/index.html', 'devtools://devtools/x', 'chrome://gpu']) {
      expect(ok(url, pluginA), url).toBe(false)
      expect(ok(url, nested), `nested ${url}`).toBe(false)
    }
    expect(ok('dbm-plugin://example.a/x.js', nested)).toBe(true)
    // The app's page loads a plugin into a fresh frame; a fresh frame can't load anything else.
    expect(ok('dbm-plugin://example.a/index.html', fresh, 'subFrame')).toBe(true)
    expect(ok('https://example.com/', fresh, 'subFrame')).toBe(false)
    expect(ok('dbm-plugin://example.a/index.html', fresh, 'xhr')).toBe(false)
    // The app's own page: its CSP decides.
    expect(ok('https://example.com/x', main)).toBe(true)
    // A frame Electron no longer knows: only the app's own schemes, never the network.
    expect(ok('https://example.com/x', null)).toBe(false)
    expect(ok('file:///app/assets/x.js', null)).toBe(true)
    expect(requestAllowed({ url: 'http://localhost:5173/src/x.ts', frame: null, resourceType: 'script' }, 'http://localhost:5173')).toBe(true)
    expect(requestAllowed({ url: 'http://localhost:5174/src/x.ts', frame: null, resourceType: 'script' }, 'http://localhost:5173')).toBe(false)
  })

  it('lets a plugin frame navigate only within its own plugin', () => {
    expect(frameNavigationAllowed(fresh, 'dbm-plugin://example.a/index.html')).toBe(true)
    expect(frameNavigationAllowed(pluginA, 'dbm-plugin://example.a/other.html')).toBe(true)
    for (const url of ['dbm-plugin://example.b/index.html', 'https://example.com', 'about:blank', 'data:text/html,x', 'javascript:alert(1)', 'file:///etc/passwd']) {
      expect(frameNavigationAllowed(pluginA, url), url).toBe(false)
    }
    expect(frameNavigationAllowed(fresh, 'https://example.com')).toBe(false)
    expect(frameNavigationAllowed(nested, 'dbm-plugin://example.a/index.html')).toBe(false)
    expect(frameNavigationAllowed(main, 'https://anything')).toBe(true)
  })
})

describe('the registry', () => {
  it('installs from a file, updates, keeps the old version when an install fails, removes with or without data', async () => {
    const data = tmp()
    const reg = registry({ allowPlugins: true }, data)
    await reg.load()
    const v1 = packageFile('example.hello', '1.0.0')
    const seen = await reg.inspect(v1)
    expect(seen).toMatchObject({ kind: 'file', change: 'new', manifest: { id: 'example.hello' } })
    expect(seen.sha256).toMatch(/^[0-9a-f]{64}$/)
    await reg.installFile(v1, seen.sha256)
    expect(reg.status('example.hello')).toBe('ok')
    expect(readFileSync(join(data, 'plugins/example.hello/index.html'), 'utf8')).toBe('<h1>1.0.0</h1>')
    const v2 = packageFile('example.hello', '2.0.0')
    expect(await reg.inspect(v2)).toMatchObject({ change: 'update', installed: { version: '1.0.0' } })
    await expect(reg.installFile(v2, seen.sha256)).rejects.toThrow(/changed after it was checked/)
    expect(readFileSync(join(data, 'plugins/example.hello/index.html'), 'utf8')).toBe('<h1>1.0.0</h1>')
    const broken = packageFile('example.hello', '3.0.0', { '../evil': strToU8('x') })
    await expect(reg.installFile(broken, undefined)).rejects.toThrow()
    expect(readFileSync(join(data, 'plugins/example.hello/index.html'), 'utf8')).toBe('<h1>1.0.0</h1>')
    await reg.installFile(v2, undefined)
    expect(reg.get('example.hello')?.manifest?.version).toBe('2.0.0')
    expect(await reg.inspect(v1)).toMatchObject({ change: 'downgrade' })
    // A fresh registry reads what was saved.
    const again = registry({ allowPlugins: true }, data)
    await again.load()
    expect(again.runnable('example.hello')?.manifest.version).toBe('2.0.0')
    again.setEnabled('example.hello', false)
    expect(again.status('example.hello')).toBe('disabled')
    expect(again.runnable('example.hello')).toBeUndefined()
    mkdirSync(join(data, 'plugin-data/example.hello'), { recursive: true })
    await again.remove('example.hello', false)
    expect(existsSync(join(data, 'plugins/example.hello'))).toBe(false)
    expect(existsSync(join(data, 'plugin-data/example.hello'))).toBe(true)
    await again.installFile(v1, undefined)
    await again.remove('example.hello', true)
    expect(existsSync(join(data, 'plugin-data/example.hello'))).toBe(false)
  })

  it('uses a development folder in place and reads it again on reload; a link in it breaks it', async () => {
    const reg = registry()
    await reg.load()
    const dir = folder('example.dev')
    await reg.installFolder(dir)
    expect(reg.runnable('example.dev')?.root).toBe(dir)
    writeFileSync(join(dir, 'plugin.json'), manifest('example.dev', '1.1.0'))
    await reg.reload('example.dev')
    expect(reg.runnable('example.dev')?.manifest.version).toBe('1.1.0')
    symlinkSync('/etc/hosts', join(dir, 'hosts.txt'))
    await reg.reload('example.dev')
    expect(reg.status('example.dev')).toBe('broken')
    expect(reg.get('example.dev')?.problem).toMatch(/symbolic link/)
  })

  it('follows the organization: plugins off, an allowlist, managed plugins that can’t be removed', async () => {
    const policy: PluginPolicy = { allowPlugins: true }
    const data = tmp()
    const reg = registry(policy, data)
    await reg.load()
    await reg.installFile(packageFile('example.hello'), undefined)
    policy.allowPlugins = false
    expect(reg.status('example.hello')).toBe('policy')
    expect(reg.toolSources()).toEqual([])
    await expect(reg.installFile(packageFile('example.other'), undefined)).rejects.toThrow(/turned off by your organization/)
    policy.allowPlugins = true
    policy.allowedPlugins = ['example.managed']
    expect(reg.status('example.hello')).toBe('policy')
    await expect(reg.installFolder(folder('example.dev'))).rejects.toThrow(/does not allow/)
    const managedFile = packageFile('example.managed', '1.0.0')
    expect(await reg.syncManaged([{ path: managedFile, sha256: '0'.repeat(64) }])).toEqual([expect.stringMatching(/SHA-256 does not match/)])
    expect(await reg.syncManaged([{ path: managedFile }])).toEqual([])
    expect(reg.status('example.managed')).toBe('ok')
    expect(() => reg.setEnabled('example.managed', false)).toThrow(/organization/)
    await expect(reg.remove('example.managed', true)).rejects.toThrow(/organization/)
    await expect(reg.installFile(packageFile('example.managed', '9.0.0'), undefined)).rejects.toThrow(/organization/)
    await reg.syncManaged([])
    expect(reg.get('example.managed')).toBeUndefined()
  })

  it('a hand-edited registry can’t point an installed plugin outside the data folder', async () => {
    const data = tmp()
    writeFileSync(join(data, 'plugins.json'), JSON.stringify({ plugins: [{ id: '../../etc', source: 'file' }, { id: 'example.ok', source: 'folder', folder: 'relative/path' }, { id: 'example.fine', source: 'file' }] }))
    const reg = registry({ allowPlugins: true }, data)
    await reg.load()
    expect(reg.list().map((p) => p.record.id)).toEqual(['example.fine'])
    expect(reg.status('example.fine')).toBe('broken')
  })
})

describe('the SDK theme', () => {
  it('theme.css is what the generator makes from the app’s stylesheet (run node packages/plugin-sdk/scripts/theme.mjs)', () => {
    const styles = readFileSync(new URL('../src/renderer/src/styles.css', import.meta.url), 'utf8')
    const theme = readFileSync(new URL('../../../packages/plugin-sdk/theme.css', import.meta.url), 'utf8')
    expect(theme).toBe(themeCss(styles))
    for (const selector of [':root {', ':root[data-theme="dark"] {', ':root[data-contrast="high"] {', ':root[data-theme="dark"][data-contrast="high"] {']) expect(theme).toContain(selector)
    for (const cls of ['dbm-button', 'dbm-input', 'dbm-select', 'dbm-table', 'dbm-toolbar', 'dbm-badge', 'dbm-empty', 'dbm-mono']) expect(theme).toContain(`.${cls}`)
  })
})
