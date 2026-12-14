import type { KnowledgeBase } from '../knowledge.js'
import { PluginCallError, sharedStoragePath, STORAGE_LIMITS, storageKey, storageValue } from './api.js'

/**
 * A plugin's shared storage: values in the connection's knowledge base (`plugins/<id>/<key>.json`), read and written
 * through KnowledgeBase, so inside it on the real path and never through a link. Shared with the team when the
 * knowledge base is: what a plugin reads here was maybe written by somebody else.
 */

const missing = (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ENOENT'

export async function sharedGet(kb: KnowledgeBase, pluginId: string, key: string): Promise<unknown> {
  let text: string
  try {
    text = await kb.readText(sharedStoragePath(pluginId, key), STORAGE_LIMITS.sharedFile)
  } catch (err) {
    if (missing(err)) return undefined
    if (err instanceof PluginCallError) throw err
    // (A file system error names the knowledge base's path: the plugin gets a sentence.)
    if ((err as Error)?.message === 'File is too large') throw new PluginCallError('LIMIT', `The shared value ${key} is larger than ${STORAGE_LIMITS.sharedFile / 1024 / 1024} MB (the file was edited by hand?).`)
    throw new PluginCallError('UNKNOWN', `The shared value ${key} could not be read.`)
  }
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new PluginCallError('UNKNOWN', `The shared value ${key} is not JSON (the file was edited by hand?).`)
  }
}

/** Written pretty-printed with a final newline, and only when the text changes (no needless change in Git). */
export async function sharedSet(kb: KnowledgeBase, pluginId: string, key: string, value: unknown): Promise<void> {
  const path = sharedStoragePath(pluginId, key)
  const text = `${JSON.stringify(JSON.parse(storageValue(value)), null, 2)}\n`
  const old = await kb.readText(path, STORAGE_LIMITS.sharedFile).catch(() => undefined)
  if (old === text) return
  await kb.writeText(path, text)
}

export async function sharedRemove(kb: KnowledgeBase, pluginId: string, key: string): Promise<void> {
  try {
    await kb.remove(sharedStoragePath(pluginId, key))
  } catch (err) {
    if (!missing(err)) throw err
  }
}

export async function sharedKeys(kb: KnowledgeBase, pluginId: string): Promise<string[]> {
  const folder = `plugins/${pluginId}`
  const files = await kb.listSql(folder, /\.json$/i).catch(() => [])
  return files
    .map((f) => f.path.slice(folder.length + 1))
    .filter((name) => !name.includes('/') && name.endsWith('.json'))
    .map((name) => name.slice(0, -'.json'.length))
    .filter((k) => {
      try {
        return storageKey(k) === k
      } catch {
        return false
      }
    })
    .slice(0, STORAGE_LIMITS.keys)
}
