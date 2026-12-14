import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { PluginPackageInfo, PluginTeamOffer } from '../../shared/api'
import type { PluginRegistry } from './registry'

/**
 * Plugins a team folder offers (docs/specs/plugins.md, "Team folder"): `<team folder>/plugins/*.dbmplugin`, read with
 * every check of an install and listed; never installed without the user's click. Anyone who can write to a shared
 * folder must not get to run code on a colleague's computer. Must not import 'electron'.
 */

export const TEAM_PLUGINS_FOLDER = 'plugins'
export const MAX_TEAM_PLUGINS = 50
const FILE = /^[^/\\]+\.dbmplugin$/i

/** The offers, by file name; `seen`: package hashes whose notice was shown. */
export async function teamPluginOffers(
  teamDir: string,
  registry: Pick<PluginRegistry, 'inspect' | 'policyRefusal'>,
  seen: ReadonlySet<string>,
): Promise<{ offers: PluginTeamOffer[]; problems: string[] }> {
  const folder = join(teamDir, TEAM_PLUGINS_FOLDER)
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => [])
  const files = entries
    .filter((e) => FILE.test(e.name) && e.isFile())
    .map((e) => e.name)
    .sort()
  const problems: string[] = []
  if (files.length > MAX_TEAM_PLUGINS) problems.push(`The team folder offers more than ${MAX_TEAM_PLUGINS} plugins: only the first ${MAX_TEAM_PLUGINS} are listed.`)
  const offers: PluginTeamOffer[] = []
  for (const file of files.slice(0, MAX_TEAM_PLUGINS)) {
    try {
      const fresh: PluginPackageInfo = await registry.inspect(await teamPluginPath(teamDir, file))
      const refusal = registry.policyRefusal(fresh.manifest.id) ?? (fresh.installed?.source === 'managed' ? 'This plugin is installed by your organization.' : undefined)
      offers.push({ ...fresh, file, newHash: !!fresh.sha256 && !seen.has(fresh.sha256), ...(refusal ? { refusal } : {}) })
    } catch (err) {
      problems.push(`${file}: ${(err as Error).message}`)
    }
  }
  return { offers, problems }
}

/** The path of an offered file, given by its name only: a plain file directly in the team's plugins folder, no link. */
export async function teamPluginPath(teamDir: string, file: string): Promise<string> {
  if (typeof file !== 'string' || !FILE.test(file) || file.startsWith('.')) throw new Error('Not a plugin the team folder offers.')
  const path = join(teamDir, TEAM_PLUGINS_FOLDER, file)
  const st = await lstat(path).catch(() => undefined)
  if (!st?.isFile()) throw new Error('The team folder no longer offers this plugin.')
  return path
}

/** Package hashes whose "your team offers" notice was shown (`<data>/plugin-team-seen.json`, the latest 500). */
export class SeenTeamPlugins {
  constructor(private readonly file: string) {}

  read(): Set<string> {
    try {
      const list = (JSON.parse(readFileSync(this.file, 'utf8')) as { hashes?: unknown }).hashes
      return new Set(Array.isArray(list) ? list.filter((h): h is string => typeof h === 'string' && /^[0-9a-f]{64}$/.test(h)) : [])
    } catch {
      return new Set()
    }
  }

  add(hashes: unknown): void {
    const add = (Array.isArray(hashes) ? hashes : []).filter((h): h is string => typeof h === 'string' && /^[0-9a-f]{64}$/.test(h))
    if (!add.length) return
    const known = this.read()
    const all = [...known, ...add.filter((h) => !known.has(h))].slice(-500)
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, `${JSON.stringify({ hashes: all })}\n`, 'utf8')
    renameSync(tmp, this.file)
  }
}
