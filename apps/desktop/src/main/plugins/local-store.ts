import { createHash, randomBytes } from 'node:crypto'
import { lstat, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PluginCallError, readCapped, STORAGE_LIMITS } from '@dbmastermind/core'

/**
 * A plugin's storage on this computer (docs/specs/plugins.md, "storage"): `<data>/plugin-data/<id>/plugin.json` for
 * the whole plugin and `…/connections/<hash of the connection id>.json` per connection. The connection's file is
 * named by a hash so no id (whatever characters a team folder or an import gives it, or two ids that differ only by
 * case on a case-insensitive disk) can name another file. Each file is one JSON object of keys; writes go to a
 * temporary file renamed into place, one at a time per file. Keys are checked by the call table before they get here.
 * Must not import 'electron'.
 */

export type LocalScope = { plugin: true } | { connectionId: string }

const chains = new Map<string, Promise<unknown>>()

function serial<T>(file: string, work: () => Promise<T>): Promise<T> {
  const next = (chains.get(file) ?? Promise.resolve()).then(work, work)
  const settled = next.catch(() => undefined)
  chains.set(file, settled)
  void settled.then(() => chains.get(file) === settled && chains.delete(file))
  return next
}

export class LocalStore {
  constructor(private readonly root: string) {}

  fileOf(scope: LocalScope): string {
    if ('plugin' in scope) return join(this.root, 'plugin.json')
    return join(this.root, 'connections', `${createHash('sha256').update(scope.connectionId).digest('hex').slice(0, 40)}.json`)
  }

  private async read(file: string): Promise<Record<string, unknown>> {
    let text: string
    try {
      text = (await readCapped(file, { limit: STORAGE_LIMITS.pluginLocal, what: 'plugin data', follow: false })).toString('utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {}
      throw err
    }
    try {
      const data = JSON.parse(text) as unknown
      return data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : {}
    } catch {
      return {}
    }
  }

  /** Bytes the plugin keeps on this computer, every file together. */
  private async size(): Promise<number> {
    let total = 0
    const walk = async (dir: string) => {
      for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        const full = join(dir, e.name)
        if (e.isDirectory()) await walk(full)
        else if (e.isFile()) total += (await lstat(full)).size
      }
    }
    await walk(this.root)
    return total
  }

  async get(scope: LocalScope, key: string): Promise<unknown> {
    const data = await this.read(this.fileOf(scope))
    return Object.hasOwn(data, key) ? data[key] : undefined
  }

  async keys(scope: LocalScope): Promise<string[]> {
    return Object.keys(await this.read(this.fileOf(scope))).slice(0, STORAGE_LIMITS.keys)
  }

  /** `json`: the value as JSON text, already checked against the value limit. */
  set(scope: LocalScope, key: string, json: string): Promise<void> {
    const file = this.fileOf(scope)
    return serial(file, async () => {
      const data = await this.read(file)
      const before = Buffer.byteLength(JSON.stringify(data))
      data[key] = JSON.parse(json) as unknown
      if (Object.keys(data).length > STORAGE_LIMITS.keys) throw new PluginCallError('LIMIT', `At most ${STORAGE_LIMITS.keys} keys.`)
      const text = JSON.stringify(data)
      const total = (await this.size()) - before + Buffer.byteLength(text)
      if (total > STORAGE_LIMITS.pluginLocal) throw new PluginCallError('LIMIT', 'A plugin keeps at most 32 MB on this computer.')
      await this.write(file, text)
    })
  }

  remove(scope: LocalScope, key: string): Promise<void> {
    const file = this.fileOf(scope)
    return serial(file, async () => {
      const data = await this.read(file)
      if (!Object.hasOwn(data, key)) return
      delete data[key]
      await this.write(file, JSON.stringify(data))
    })
  }

  private async write(file: string, text: string): Promise<void> {
    await mkdir(join(file, '..'), { recursive: true })
    const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`
    try {
      await writeFile(tmp, text, { encoding: 'utf8', flag: 'wx' })
      await rename(tmp, file)
    } catch (err) {
      await rm(tmp, { force: true })
      throw err
    }
  }
}
