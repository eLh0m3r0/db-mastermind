import { cpSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { checkPlugin, packPluginFolder, readPluginZip } from '../src/index.js'

const hello = new URL('../../../examples/plugins/hello', import.meta.url).pathname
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

  it('the TypeScript example’s copy of the API types is the SDK’s own', () => {
    const sdk = new URL('../../plugin-sdk/dbm.d.ts', import.meta.url)
    const copy = new URL('../../../examples/plugins/migration-history/types/dbm.d.ts', import.meta.url)
    expect(readFileSync(copy, 'utf8')).toBe(readFileSync(sdk, 'utf8'))
  })
})
