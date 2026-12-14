import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, watch, type FSWatcher } from 'node:fs'
import { lstat, rename } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import {
  compareVersions,
  FILE_LIMITS,
  isPluginId,
  MANIFEST_FILE,
  MANIFEST_LIMIT,
  parsePluginManifest,
  PluginPackageError,
  readCapped,
  readPluginFile,
  readPluginFolder,
  readPluginZip,
  removeFolder,
  sha256Hex,
  temporaryBeside,
  writePluginFiles,
  type PluginManifest,
  type PluginToolSource,
} from '@dbmastermind/core'

/**
 * Installed plugins (docs/specs/plugins.md, "Installing, updating, removing"): the registry `<data>/plugins.json`, the
 * unpacked packages in `<data>/plugins/<id>/` and the storage in `<data>/plugin-data/<id>/`. A plugin loaded from a
 * folder (development) is used in place, re-read when its files change. What the organization allows is asked at
 * every use (`policy`), never kept. Must not import 'electron' (tested on its own).
 */

export type PluginSource = 'file' | 'folder' | 'managed'

export interface PluginRecord {
  id: string
  source: PluginSource
  /** 'folder': the plugin's own folder, used in place. */
  folder?: string
  /** SHA-256 of the package file it was installed from ('file', 'managed'). */
  sha256?: string
  enabled: boolean
  installedAt: string
  /** 'managed': the file the managed configuration names. */
  managedPath?: string
}

export interface PluginPolicy {
  allowPlugins: boolean
  allowedPlugins?: string[]
}

/** 'policy': the organization turned plugins (or this one) off; 'broken': its files can't be read. */
export type PluginStatus = 'ok' | 'disabled' | 'policy' | 'broken'

export interface LoadedPlugin {
  record: PluginRecord
  /** The folder its files are served from. */
  root: string
  manifest?: PluginManifest
  problem?: string
  /** The AI tools' script, read when the plugin was (re)loaded. */
  toolsCode?: string
}

export interface PackageSummary {
  manifest: PluginManifest
  /** Undefined for a folder. */
  sha256?: string
  kind: 'file' | 'folder'
  installed?: { version: string; source: PluginSource }
  /** 'update', 'downgrade', 'same' (reinstall) or 'new'. */
  change: 'new' | 'update' | 'downgrade' | 'same'
}

export class PluginRefusedError extends Error {
  code = 'PERMISSION'
}

const REGISTRY_LIMIT = 4 * 1024 * 1024

function cleanRecord(raw: unknown): PluginRecord | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as Record<string, unknown>
  if (!isPluginId(r.id)) return undefined
  if (r.source !== 'file' && r.source !== 'folder' && r.source !== 'managed') return undefined
  if (r.source === 'folder' && (typeof r.folder !== 'string' || !isAbsolute(r.folder))) return undefined
  return {
    id: r.id,
    source: r.source,
    ...(r.source === 'folder' ? { folder: r.folder as string } : {}),
    ...(typeof r.sha256 === 'string' && /^[0-9a-f]{64}$/.test(r.sha256) ? { sha256: r.sha256 } : {}),
    enabled: r.enabled !== false,
    installedAt: typeof r.installedAt === 'string' ? r.installedAt : new Date(0).toISOString(),
    ...(typeof r.managedPath === 'string' ? { managedPath: r.managedPath } : {}),
  }
}

export class PluginRegistry {
  private records: PluginRecord[] = []
  private loaded = new Map<string, LoadedPlugin>()
  private watchers = new Map<string, FSWatcher>()
  private listeners = new Set<(id: string) => void>()

  constructor(
    private readonly options: {
      dataDir: string
      appVersion: string
      policy: () => PluginPolicy
      /** Folders of development plugins are watched (off in the MCP child and in tests). */
      watchFolders?: boolean
    },
  ) {}

  private get file() {
    return join(this.options.dataDir, 'plugins.json')
  }

  installFolderOf(id: string): string {
    return join(this.options.dataDir, 'plugins', id)
  }

  dataFolderOf(id: string): string {
    return join(this.options.dataDir, 'plugin-data', id)
  }

  /** Called with a plugin's id whenever it is installed, removed, switched or reloaded. */
  onChange(listener: (id: string) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private changed(id: string) {
    for (const l of this.listeners) l(id)
  }

  async load(): Promise<void> {
    let list: unknown = []
    try {
      const text = readFileSync(this.file, 'utf8')
      if (text.length > REGISTRY_LIMIT) throw new Error('too large')
      list = (JSON.parse(text) as { plugins?: unknown }).plugins ?? []
    } catch {
      list = []
    }
    const seen = new Set<string>()
    this.records = (Array.isArray(list) ? list : []).map(cleanRecord).filter((r): r is PluginRecord => !!r && !seen.has(r.id) && !!seen.add(r.id))
    this.loaded.clear()
    for (const r of this.records) await this.read(r)
  }

  private save() {
    mkdirSync(this.options.dataDir, { recursive: true })
    const tmp = `${this.file}.${process.pid}.tmp`
    writeFileSync(tmp, `${JSON.stringify({ plugins: this.records }, null, 2)}\n`, 'utf8')
    renameSync(tmp, this.file)
  }

  /** Reads a plugin's manifest (a development folder: every file is checked again) and its tools' script. */
  private async read(record: PluginRecord): Promise<LoadedPlugin> {
    const root = record.source === 'folder' ? record.folder! : this.installFolderOf(record.id)
    const loaded: LoadedPlugin = { record, root }
    try {
      let manifest: PluginManifest
      if (record.source === 'folder') manifest = (await readPluginFolder(root, { appVersion: this.options.appVersion })).manifest
      else {
        const parsed = parsePluginManifest((await readPluginFile(root, MANIFEST_FILE, MANIFEST_LIMIT)).toString('utf8'), { appVersion: this.options.appVersion })
        if ('problems' in parsed) throw new PluginPackageError(parsed.problems.join(' '))
        manifest = parsed.manifest
      }
      if (manifest.id !== record.id) throw new PluginPackageError(`The folder now holds the plugin ${manifest.id}, not ${record.id}.`)
      loaded.manifest = manifest
      const tools = manifest.contributes.tools
      if (tools) loaded.toolsCode = (await readPluginFile(root, tools.entry, FILE_LIMITS.pluginFile)).toString('utf8')
    } catch (err) {
      loaded.problem = (err as Error).message
    }
    this.loaded.set(record.id, loaded)
    if (record.source === 'folder' && this.options.watchFolders) this.watchFolder(record)
    return loaded
  }

  private watchFolder(record: PluginRecord) {
    if (this.watchers.has(record.id)) return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const w = watch(record.folder!, { recursive: true }, () => {
        clearTimeout(timer)
        timer = setTimeout(() => void this.reload(record.id).catch(() => undefined), 300)
      })
      w.on('error', () => undefined)
      this.watchers.set(record.id, w)
    } catch {
      // A folder that can't be watched still has the Reload button.
    }
  }

  private unwatch(id: string) {
    this.watchers.get(id)?.close()
    this.watchers.delete(id)
  }

  close() {
    for (const id of [...this.watchers.keys()]) this.unwatch(id)
  }

  async reload(id: string): Promise<LoadedPlugin | undefined> {
    const record = this.records.find((r) => r.id === id)
    if (!record) return undefined
    const loaded = await this.read(record)
    this.changed(id)
    return loaded
  }

  list(): LoadedPlugin[] {
    return this.records.map((r) => this.loaded.get(r.id) ?? { record: r, root: '', problem: 'Not loaded.' })
  }

  get(id: string): LoadedPlugin | undefined {
    return this.loaded.get(id)
  }

  /** Whether the organization lets this plugin be installed or run; undefined when it does. */
  policyRefusal(id: string): string | undefined {
    const p = this.options.policy()
    if (!p.allowPlugins) return 'Plugins are turned off by your organization.'
    if (p.allowedPlugins && !p.allowedPlugins.includes(id)) return 'Your organization does not allow this plugin.'
    return undefined
  }

  status(id: string): PluginStatus | undefined {
    const loaded = this.loaded.get(id)
    if (!loaded) return undefined
    if (this.policyRefusal(id)) return 'policy'
    if (loaded.problem || !loaded.manifest) return 'broken'
    if (!loaded.record.enabled && loaded.record.source !== 'managed') return 'disabled'
    return 'ok'
  }

  /** The plugin when it may run now (installed, enabled, readable, allowed). */
  runnable(id: string): (LoadedPlugin & { manifest: PluginManifest }) | undefined {
    return this.status(id) === 'ok' ? (this.loaded.get(id) as LoadedPlugin & { manifest: PluginManifest }) : undefined
  }

  /** The AI tools of every plugin that may run now. */
  toolSources(): PluginToolSource[] {
    const out: PluginToolSource[] = []
    for (const r of this.records) {
      const p = this.runnable(r.id)
      if (p?.manifest.contributes.tools && p.toolsCode !== undefined) out.push({ manifest: p.manifest, code: p.toolsCode })
    }
    return out
  }

  private summary(manifest: PluginManifest, kind: 'file' | 'folder', sha256?: string): PackageSummary {
    const existing = this.loaded.get(manifest.id)
    const installed = existing?.manifest ? { version: existing.manifest.version, source: existing.record.source } : undefined
    const order = installed ? compareVersions(manifest.version, installed.version) : 0
    return { manifest, kind, sha256, installed, change: !installed ? 'new' : order > 0 ? 'update' : order < 0 ? 'downgrade' : 'same' }
  }

  private async packageBytes(path: string): Promise<Buffer> {
    return readCapped(path, { limit: FILE_LIMITS.pluginPackage, what: 'a plugin package' })
  }

  /** What the install dialog shows: a `.dbmplugin` file or a plugin folder, read and checked, nothing written. */
  async inspect(path: string): Promise<PackageSummary> {
    const st = await lstat(path)
    if (st.isDirectory()) return this.summary((await readPluginFolder(path, { appVersion: this.options.appVersion })).manifest, 'folder')
    const bytes = await this.packageBytes(path)
    const pkg = readPluginZip(bytes, { appVersion: this.options.appVersion })
    return this.summary(pkg.manifest, 'file', sha256Hex(bytes))
  }

  private refuseByPolicy(id: string) {
    const refusal = this.policyRefusal(id)
    if (refusal) throw new PluginRefusedError(refusal)
  }

  private refuseManaged(id: string, source: PluginSource) {
    if (source !== 'managed' && this.records.find((r) => r.id === id)?.source === 'managed') {
      throw new PluginRefusedError('This plugin is installed by your organization.')
    }
  }

  /**
   * Installs (or updates, or downgrades) from a `.dbmplugin`. `expectedSha256`: what the user was shown; a file that
   * changed since is refused. Unpacked into a temporary folder beside the target and renamed into place: a failed
   * install leaves the old version working.
   */
  async installFile(path: string, expectedSha256: string | undefined, source: 'file' | 'managed' = 'file'): Promise<LoadedPlugin> {
    const bytes = await this.packageBytes(path)
    const pkg = readPluginZip(bytes, { appVersion: this.options.appVersion })
    const sha256 = sha256Hex(bytes)
    const id = pkg.manifest.id
    if (expectedSha256 && sha256 !== expectedSha256) throw new PluginPackageError('The file changed after it was checked: install it again.')
    this.refuseByPolicy(id)
    this.refuseManaged(id, source)
    const target = this.installFolderOf(id)
    mkdirSync(join(this.options.dataDir, 'plugins'), { recursive: true })
    const fresh = temporaryBeside(target)
    try {
      await writePluginFiles(pkg, fresh)
    } catch (err) {
      await removeFolder(fresh)
      throw err
    }
    const old = temporaryBeside(target)
    const hadOld = await lstat(target).then(() => true, () => false)
    if (hadOld) await rename(target, old)
    try {
      await rename(fresh, target)
    } catch (err) {
      if (hadOld) await rename(old, target).catch(() => undefined)
      await removeFolder(fresh)
      throw err
    }
    if (hadOld) await removeFolder(old)
    const before = this.records.find((r) => r.id === id)
    if (before?.source === 'folder') this.unwatch(id)
    const record: PluginRecord = {
      id,
      source,
      sha256,
      enabled: before && before.source !== 'folder' ? before.enabled : true,
      installedAt: new Date().toISOString(),
      ...(source === 'managed' ? { managedPath: path } : {}),
    }
    this.records = [...this.records.filter((r) => r.id !== id), record]
    this.save()
    const loaded = await this.read(record)
    this.changed(id)
    return loaded
  }

  /** Development: the folder is used in place, not copied. */
  async installFolder(folder: string): Promise<LoadedPlugin> {
    if (!isAbsolute(folder)) throw new PluginPackageError('A plugin folder must be given by its full path.')
    const { manifest } = await readPluginFolder(folder, { appVersion: this.options.appVersion })
    this.refuseByPolicy(manifest.id)
    this.refuseManaged(manifest.id, 'folder')
    const before = this.records.find((r) => r.id === manifest.id)
    if (before && before.source !== 'folder') await removeFolder(this.installFolderOf(manifest.id))
    this.unwatch(manifest.id)
    const record: PluginRecord = { id: manifest.id, source: 'folder', folder, enabled: true, installedAt: new Date().toISOString() }
    this.records = [...this.records.filter((r) => r.id !== manifest.id), record]
    this.save()
    const loaded = await this.read(record)
    this.changed(manifest.id)
    return loaded
  }

  async remove(id: string, withData: boolean): Promise<void> {
    const record = this.records.find((r) => r.id === id)
    if (!record) return
    if (record.source === 'managed') throw new PluginRefusedError('This plugin is installed by your organization.')
    this.unwatch(id)
    this.records = this.records.filter((r) => r.id !== id)
    this.save()
    this.loaded.delete(id)
    if (record.source !== 'folder') await removeFolder(this.installFolderOf(id))
    if (withData) await removeFolder(this.dataFolderOf(id))
    this.changed(id)
  }

  setEnabled(id: string, enabled: boolean): void {
    const record = this.records.find((r) => r.id === id)
    if (!record) throw new PluginPackageError('This plugin is not installed.')
    if (record.source === 'managed') throw new PluginRefusedError('This plugin is installed by your organization.')
    record.enabled = enabled
    this.save()
    this.changed(id)
  }

  /**
   * The managed configuration's plugins: each is installed (or updated when its file's hash changed); a file whose
   * hash differs from the one given is refused. Managed plugins no longer listed are removed (their data stays).
   * Returns a problem per entry that could not be installed.
   */
  async syncManaged(list: { path: string; sha256?: string }[]): Promise<string[]> {
    const problems: string[] = []
    const kept = new Set<string>()
    for (const entry of list) {
      if (typeof entry?.path !== 'string') continue
      try {
        const bytes = await this.packageBytes(entry.path)
        const pkg = readPluginZip(bytes, { appVersion: this.options.appVersion })
        const sha256 = sha256Hex(bytes)
        if (entry.sha256 && sha256 !== entry.sha256.toLowerCase()) throw new PluginPackageError('Its SHA-256 does not match the managed configuration.')
        kept.add(pkg.manifest.id)
        const current = this.records.find((r) => r.id === pkg.manifest.id)
        if (current?.source === 'managed' && current.sha256 === sha256 && this.loaded.get(current.id)?.manifest) continue
        if (current && current.source !== 'managed') {
          // The organization's copy replaces the user's own.
          this.records = this.records.filter((r) => r.id !== current.id)
          if (current.source === 'folder') this.unwatch(current.id)
        }
        await this.installFile(entry.path, sha256, 'managed')
      } catch (err) {
        problems.push(`${entry.path}: ${(err as Error).message}`)
      }
    }
    const gone = this.records.filter((x) => x.source === 'managed' && !kept.has(x.id))
    for (const r of gone) {
      this.records = this.records.filter((x) => x.id !== r.id)
      this.loaded.delete(r.id)
      rmSync(this.installFolderOf(r.id), { recursive: true, force: true })
      this.changed(r.id)
    }
    if (gone.length) this.save()
    return problems
  }
}
