import { readFile, lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import { DB_TOOLS } from '../ai-tools.js'
import { readCapped } from '../read-capped.js'
import { FILE_LIMITS } from '../untrusted.js'
import { MANIFEST_FILE, parsePluginManifest, type PluginManifest } from './manifest.js'
import { PluginPackageError, readPluginFile, readPluginFolder, readPluginZip, sha256Hex } from './package.js'
import { pluginTools } from './tools.js'

/**
 * What an author sees before installing (`dbm plugin check`): the manifest's problems in plain words, what the plugin
 * contributes, and the AI tools its tools file registers, found by running it in the sandbox as the app does.
 */
export interface PluginCheck {
  ok: boolean
  problems: string[]
  manifest?: PluginManifest
  kind: 'folder' | 'file'
  files: number
  bytes: number
  sha256?: string
  tools: { name: string; description: string }[]
  /** Tools left out and why (a name taken, a schema that isn't one). */
  warnings: string[]
}

/** The built-in tools' names: a plugin's tool may not take one. */
const BUILT_IN = DB_TOOLS.map((t) => t.name).concat(['propose_connection'])

export async function checkPlugin(path: string): Promise<PluginCheck> {
  const info = await lstat(path).catch(() => undefined)
  if (!info) return { ok: false, problems: [`${path} does not exist.`], kind: 'file', files: 0, bytes: 0, tools: [], warnings: [] }
  const kind = info.isDirectory() ? 'folder' : 'file'
  const empty = { kind, files: 0, bytes: 0, tools: [], warnings: [] } as const
  let manifest: PluginManifest
  let files: number
  let bytes: number
  let sha256: string | undefined
  let toolsCode: string | undefined
  try {
    if (kind === 'folder') {
      // The manifest's own problems one by one (the folder reader stops at the first).
      const text = await readFile(join(path, MANIFEST_FILE), 'utf8').catch(() => undefined)
      if (text === undefined) return { ok: false, problems: ['The folder has no plugin.json.'], ...empty, tools: [], warnings: [] }
      const parsed = parsePluginManifest(text)
      if ('problems' in parsed) return { ok: false, problems: parsed.problems, ...empty, tools: [], warnings: [] }
      const folder = await readPluginFolder(path)
      manifest = folder.manifest
      files = folder.paths.length
      bytes = folder.size
      if (manifest.contributes.tools) toolsCode = (await readPluginFile(path, manifest.contributes.tools.entry)).toString('utf8')
    } else {
      const zip = await readCapped(path, { limit: FILE_LIMITS.pluginPackage, what: 'a plugin package' })
      const pkg = readPluginZip(zip)
      manifest = pkg.manifest
      files = pkg.paths.length
      bytes = pkg.size
      sha256 = sha256Hex(zip)
      if (manifest.contributes.tools) toolsCode = Buffer.from(pkg.files.get(manifest.contributes.tools.entry)!).toString('utf8')
    }
  } catch (err) {
    return { ok: false, problems: [(err as Error).message.replace(/^plugin\.json: /, '')], ...empty, tools: [], warnings: [] }
  }
  let tools: PluginCheck['tools'] = []
  let warnings: string[] = []
  if (toolsCode !== undefined) {
    const r = await pluginTools([{ manifest, code: toolsCode }], { reserved: BUILT_IN })
    tools = r.tools.map((t) => ({ name: t.name, description: t.description }))
    warnings = r.warnings
    if (!r.tools.length && !r.warnings.length) warnings.push(`${manifest.contributes.tools!.entry} registers no tool.`)
  }
  return { ok: warnings.length === 0, problems: [], manifest, kind, files, bytes, ...(sha256 ? { sha256 } : {}), tools, warnings }
}

/**
 * A `.dbmplugin` of a folder: the files the folder reader accepts (every check of an install), in a stable order with
 * a fixed date, so the same folder packs to the same bytes; the result is read back as an install would before it is
 * returned.
 */
export async function packPluginFolder(dir: string): Promise<{ bytes: Uint8Array; manifest: PluginManifest; sha256: string }> {
  const folder = await readPluginFolder(dir)
  const entries: Record<string, [Uint8Array, { mtime: Date }]> = {}
  for (const path of folder.paths) entries[path] = [new Uint8Array(await readPluginFile(dir, path)), { mtime: new Date('2000-01-01T00:00:00Z') }]
  const bytes = zipSync(entries, { level: 9 })
  if (bytes.length > FILE_LIMITS.pluginPackage) throw new PluginPackageError(`The package would be larger than ${Math.round(FILE_LIMITS.pluginPackage / 1024 / 1024)} MB.`)
  readPluginZip(bytes)
  return { bytes, manifest: folder.manifest, sha256: sha256Hex(bytes) }
}
