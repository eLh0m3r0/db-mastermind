import { mkdirSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { strToU8, zipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import { PluginRegistry, type PluginPolicy } from '../src/main/plugins/registry'
import { MAX_TEAM_PLUGINS, SeenTeamPlugins, teamPluginOffers, teamPluginPath } from '../src/main/plugins/team-offers'

const tmp = () => mkdtempSync(join(tmpdir(), 'dbm-plugin-team-'))

const manifest = (id: string, version: string) =>
  JSON.stringify({ id, name: `Plugin ${id}`, version, apiVersion: 0, permissions: ['read'], contributes: { views: [{ id: 'main', title: 'Main', entry: 'index.html', scope: 'connection' }] } })

/** A team folder with `plugins/<file>` for each package given. */
function teamFolder(packages: Record<string, { id: string; version: string } | string>) {
  const dir = tmp()
  mkdirSync(join(dir, 'plugins'))
  for (const [file, p] of Object.entries(packages)) {
    const bytes = typeof p === 'string' ? strToU8(p) : zipSync({ 'plugin.json': strToU8(manifest(p.id, p.version)), 'index.html': strToU8(`<h1>${p.version}</h1>`) })
    writeFileSync(join(dir, 'plugins', file), bytes)
  }
  return dir
}

function registry(policy: PluginPolicy = { allowPlugins: true }, dataDir = tmp()) {
  return new PluginRegistry({ dataDir, appVersion: '1.6.0', policy: () => policy })
}

describe('plugins a team folder offers', () => {
  it('are listed with every check of an install and installed only by name, with the hash the user was shown', async () => {
    const data = tmp()
    const reg = registry({ allowPlugins: true }, data)
    await reg.load()
    const team = teamFolder({ 'a.dbmplugin': { id: 'team.a', version: '1.0.0' }, 'broken.dbmplugin': 'not a zip', 'notes.txt': 'x' })
    const { offers, problems } = await teamPluginOffers(team, reg, new Set())
    expect(offers.map((o) => [o.file, o.manifest.id, o.change, o.newHash])).toEqual([['a.dbmplugin', 'team.a', 'new', true]])
    expect(problems).toHaveLength(1)
    expect(problems[0]).toMatch(/^broken\.dbmplugin: /)
    // Nothing was installed by listing.
    expect(reg.list()).toEqual([])
    expect(readdirSync(data)).not.toContain('plugins')

    await reg.installFile(await teamPluginPath(team, 'a.dbmplugin'), offers[0]!.sha256)
    expect(reg.status('team.a')).toBe('ok')
    const after = await teamPluginOffers(team, reg, new Set([offers[0]!.sha256!]))
    expect(after.offers[0]).toMatchObject({ change: 'same', newHash: false, installed: { version: '1.0.0', source: 'file' } })
  })

  it('offers an update when the team’s version is higher, and the notice comes once per package hash', async () => {
    const data = tmp()
    const reg = registry({ allowPlugins: true }, data)
    await reg.load()
    const team = teamFolder({ 'a.dbmplugin': { id: 'team.a', version: '1.0.0' } })
    const seen = new SeenTeamPlugins(join(data, 'plugin-team-seen.json'))
    const first = await teamPluginOffers(team, reg, seen.read())
    expect(first.offers[0]!.newHash).toBe(true)
    seen.add([first.offers[0]!.sha256, 'not a hash', 42])
    expect([...seen.read()]).toEqual([first.offers[0]!.sha256])
    expect((await teamPluginOffers(team, reg, seen.read())).offers[0]!.newHash).toBe(false)
    await reg.installFile(await teamPluginPath(team, 'a.dbmplugin'), first.offers[0]!.sha256)

    writeFileSync(join(team, 'plugins', 'a.dbmplugin'), zipSync({ 'plugin.json': strToU8(manifest('team.a', '1.1.0')), 'index.html': strToU8('<h1>1.1.0</h1>') }))
    const updated = await teamPluginOffers(team, reg, seen.read())
    expect(updated.offers[0]).toMatchObject({ change: 'update', newHash: true, installed: { version: '1.0.0' } })
    // A file that changed after the user saw it is refused.
    writeFileSync(join(team, 'plugins', 'a.dbmplugin'), zipSync({ 'plugin.json': strToU8(manifest('team.a', '9.0.0')), 'index.html': strToU8('<h1>9</h1>') }))
    await expect(reg.installFile(await teamPluginPath(team, 'a.dbmplugin'), updated.offers[0]!.sha256)).rejects.toThrow(/changed after it was checked/)
    expect(reg.get('team.a')?.manifest?.version).toBe('1.0.0')

    // Older than the installed one: listed as such (the window offers no button for it).
    writeFileSync(join(team, 'plugins', 'a.dbmplugin'), zipSync({ 'plugin.json': strToU8(manifest('team.a', '0.9.0')), 'index.html': strToU8('<h1>0.9</h1>') }))
    expect((await teamPluginOffers(team, reg, seen.read())).offers[0]!.change).toBe('downgrade')
  })

  it('follows the organization and never reaches outside the team’s plugins folder', async () => {
    const team = teamFolder({ 'a.dbmplugin': { id: 'team.a', version: '1.0.0' } })
    const refused = await teamPluginOffers(team, registry({ allowPlugins: true, allowedPlugins: ['other.id'] }), new Set())
    expect(refused.offers[0]!.refusal).toMatch(/organization/)

    const outside = teamFolder({})
    writeFileSync(join(outside, 'x.dbmplugin'), zipSync({ 'plugin.json': strToU8(manifest('team.x', '1.0.0')), 'index.html': strToU8('x') }))
    symlinkSync(join(outside, 'x.dbmplugin'), join(team, 'plugins', 'linked.dbmplugin'))
    mkdirSync(join(team, 'plugins', 'folder.dbmplugin'))
    const listed = await teamPluginOffers(team, registry(), new Set())
    expect(listed.offers.map((o) => o.file)).toEqual(['a.dbmplugin'])
    for (const bad of ['../x.dbmplugin', '..\\x.dbmplugin', 'linked.dbmplugin', 'folder.dbmplugin', '.hidden.dbmplugin', 'a.zip', '', 'sub/a.dbmplugin']) {
      await expect(teamPluginPath(team, bad), bad).rejects.toThrow()
    }
    expect(await teamPluginPath(team, 'a.dbmplugin')).toBe(join(team, 'plugins', 'a.dbmplugin'))
    expect((await teamPluginOffers(tmp(), registry(), new Set())).offers).toEqual([])
  })

  it('lists at most MAX_TEAM_PLUGINS files and says so', async () => {
    const files: Record<string, { id: string; version: string }> = {}
    for (let i = 0; i <= MAX_TEAM_PLUGINS; i++) files[`p${String(i).padStart(3, '0')}.dbmplugin`] = { id: `team.p${i}`, version: '1.0.0' }
    const { offers, problems } = await teamPluginOffers(teamFolder(files), registry(), new Set())
    expect(offers).toHaveLength(MAX_TEAM_PLUGINS)
    expect(problems[0]).toMatch(/more than 50 plugins/)
  })
})
