import { lstat } from 'node:fs/promises'
import { readCapped } from '../read-capped.js'
import { FILE_LIMITS } from '../untrusted.js'
import type { ManifestCheckOptions } from './manifest.js'
import { PluginPackageError, readPluginFile, readPluginFolder, readPluginZip } from './package.js'
import type { PluginToolSource } from './tools.js'

/** A plugin's AI tools from a folder or a `.dbmplugin` file, read with every check of an install (the MCP CLI's `--plugin`). */
export async function loadPluginTools(path: string, options: ManifestCheckOptions = {}): Promise<PluginToolSource> {
  const info = await lstat(path)
  if (info.isDirectory()) {
    const { manifest } = await readPluginFolder(path, options)
    if (!manifest.contributes.tools) throw new PluginPackageError(`${manifest.name} has no AI tools.`)
    return { manifest, code: (await readPluginFile(path, manifest.contributes.tools.entry)).toString('utf8') }
  }
  const pkg = readPluginZip(await readCapped(path, { limit: FILE_LIMITS.pluginPackage, what: 'a plugin package' }), options)
  const tools = pkg.manifest.contributes.tools
  if (!tools) throw new PluginPackageError(`${pkg.manifest.name} has no AI tools.`)
  return { manifest: pkg.manifest, code: Buffer.from(pkg.files.get(tools.entry)!).toString('utf8') }
}
