import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import { checkPlugin, packPluginFolder, PluginPackageError, readPluginZip } from '../src/index.js'

const hello = fileURLToPath(new URL('../../../examples/plugins/hello', import.meta.url))
const repo = fileURLToPath(new URL('../../../', import.meta.url))
const tmp = () => mkdtempSync(join(tmpdir(), 'dbm-plugin-check-'))

describe('dbm plugin check / pack', () => {
  it('check: the example’s contributions and the tools its file registers (run in the sandbox)', async () => {
    const r = await checkPlugin(hello)
    expect(r).toMatchObject({ ok: true, problems: [], kind: 'folder', warnings: [] })
    expect(r.manifest!.contributes.views.map((v) => v.id)).toEqual(['customers', 'table'])
    expect(r.tools.map((t) => t.name)).toEqual(['hello_vip_customers'])
  })

  it('check: every problem of a manifest in plain words, and a tool that takes a built-in name', async () => {
    const dir = tmp()
    writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ id: 'Bad Id', name: '', version: '1', apiVersion: 7, permissions: ['write'], contributes: {} }))
    const bad = await checkPlugin(dir)
    expect(bad.ok).toBe(false)
    expect(bad.problems.length).toBeGreaterThanOrEqual(4)
    const taken = tmp()
    cpSync(hello, taken, { recursive: true })
    writeFileSync(join(taken, 'plugin.json'), JSON.stringify({ ...JSON.parse((await import('node:fs')).readFileSync(join(hello, 'plugin.json'), 'utf8')), locales: {}, contributes: { views: [], actions: [], tools: { entry: 'tools.js', prefix: 'run' } } }))
    writeFileSync(join(taken, 'tools.js'), `dbm.tools.register({ name: 'query', description: 'd', run: () => 'x' })`)
    const r = await checkPlugin(taken)
    expect(r.problems).toEqual([])
    expect(r.ok).toBe(false)
    expect(r.warnings.join(' ')).toMatch(/run_query was left out/)
    expect((await checkPlugin(join(taken, 'nope'))).problems[0]).toMatch(/does not exist/)
  })

  it('pack: the same folder packs to the same bytes, which read back as an install reads them; a link refuses', async () => {
    const a = await packPluginFolder(hello)
    const b = await packPluginFolder(hello)
    expect(Buffer.from(a.bytes).equals(Buffer.from(b.bytes))).toBe(true)
    expect(a.sha256).toBe(b.sha256)
    const back = readPluginZip(a.bytes)
    expect(back.manifest.id).toBe('example.hello')
    expect(back.paths).toContain('tools.js')
    const file = join(tmp(), 'x.dbmplugin')
    writeFileSync(file, a.bytes)
    expect(await checkPlugin(file)).toMatchObject({ ok: true, kind: 'file', sha256: a.sha256 })
    const linked = tmp()
    cpSync(hello, linked, { recursive: true })
    symlinkSync('/etc/hosts', join(linked, 'hosts'))
    await expect(packPluginFolder(linked)).rejects.toThrow(/symbolic link/)
  })

  it('pack: the same bytes in every time zone (the SHA-256 is what a managed deployment pins)', async () => {
    // Each pack in a process of its own, as two authors' machines would run it (Vite loads the TypeScript source).
    const script = `import { createServer } from 'vite'
      const server = await createServer({ configFile: false, logLevel: 'silent', server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true } })
      const m = await server.ssrLoadModule(${JSON.stringify(join(repo, 'packages/core/src/plugins/check.ts'))})
      console.log((await m.packPluginFolder(${JSON.stringify(hello)})).sha256)
      await server.close()`
    const pack = (tz: string) => execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: repo, env: { ...process.env, TZ: tz }, encoding: 'utf8' }).trim()
    const hashes = ['UTC', 'Europe/Prague', 'America/Los_Angeles', 'Pacific/Kiritimati'].map(pack)
    expect(hashes[0]).toMatch(/^[0-9a-f]{64}$/)
    expect(new Set(hashes).size).toBe(1)
    expect(hashes[0]).toBe((await packPluginFolder(hello)).sha256)
  }, 60_000)

  it('minAppVersion newer than dbm: check notes it without failing, pack packs it; loading still refuses', async () => {
    const dir = tmp()
    cpSync(hello, dir, { recursive: true })
    writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ ...JSON.parse(readFileSync(join(hello, 'plugin.json'), 'utf8')), minAppVersion: '99.0.0' }))
    const folder = await checkPlugin(dir, { appVersion: '1.6.0' })
    expect(folder).toMatchObject({ ok: true, problems: [] })
    expect(folder.notes).toEqual([expect.stringMatching(/needs DB Mastermind 99\.0\.0 or newer; this dbm is 1\.6\.0/)])
    const packed = await packPluginFolder(dir, { appVersion: '1.6.0' })
    expect(packed.notes).toEqual(folder.notes)
    const file = join(tmp(), 'new.dbmplugin')
    writeFileSync(file, packed.bytes)
    const archive = await checkPlugin(file, { appVersion: '1.6.0' })
    expect(archive).toMatchObject({ ok: true, problems: [], notes: folder.notes })
    expect((await checkPlugin(dir, { appVersion: '99.0.0' })).notes).toEqual([])
    expect(() => readPluginZip(packed.bytes, { appVersion: '1.6.0' })).toThrow(/needs a newer DB Mastermind \(99\.0\.0 or later; this is 1\.6\.0\)/)
  })

  it('a manifest’s problems are the same lines from a folder and from an archive', async () => {
    const manifest = { id: 'example.two', name: 'Two problems', version: '1.0', apiVersion: 0, permissions: ['write'], contributes: { views: [] } }
    const dir = tmp()
    writeFileSync(join(dir, 'plugin.json'), JSON.stringify(manifest))
    const file = join(tmp(), 'two.dbmplugin')
    writeFileSync(file, zipSync({ 'plugin.json': new TextEncoder().encode(JSON.stringify(manifest)) }))
    const a = await checkPlugin(dir)
    const b = await checkPlugin(file)
    expect(a.problems.length).toBe(2)
    expect(b.problems).toEqual(a.problems)
    try {
      readPluginZip(readFileSync(file))
      expect.unreachable()
    } catch (err) {
      expect(err).toBeInstanceOf(PluginPackageError)
      expect((err as PluginPackageError).problems).toEqual(a.problems)
    }
  })

  it('the TypeScript example’s copy of the API types is the SDK’s own', () => {
    const sdk = new URL('../../plugin-sdk/dbm.d.ts', import.meta.url)
    const copy = new URL('../../../examples/plugins/migration-history/types/dbm.d.ts', import.meta.url)
    expect(readFileSync(copy, 'utf8')).toBe(readFileSync(sdk, 'utf8'))
  })
})
