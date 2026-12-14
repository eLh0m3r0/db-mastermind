import { createHash, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath, rm } from 'node:fs/promises'
import { dirname, join, sep } from 'node:path'
import { crc32, inflateRawSync } from 'node:zlib'
import { readCapped } from '../read-capped.js'
import { FILE_LIMITS, megabytes } from '../untrusted.js'
import { MANIFEST_FILE, packagePathProblem, parsePluginManifest, type ManifestCheckOptions, type PluginManifest } from './manifest.js'

/**
 * A plugin package: a folder, or the folder zipped as `<name>.dbmplugin` (docs/specs/plugins.md, "Limits and
 * refusals"). Both are read the same way and refused for the same reasons; a zip is read from its central directory,
 * every entry inflated with its size counted (a header may lie) and its CRC checked, and nothing is written anywhere
 * before the whole package passed.
 */

export class PluginPackageError extends Error {
  override name = 'PluginPackageError'
  /** The manifest's problems one by one, when it was the manifest that failed (the message joins them). */
  readonly problems?: string[]
  constructor(message: string, problems?: string[]) {
    super(message)
    if (problems) this.problems = problems
  }
}

const refuse = (message: string, problems?: string[]): never => {
  throw new PluginPackageError(message, problems)
}

export interface PluginFiles {
  manifest: PluginManifest
  /** Package paths of the files (not folders), sorted. */
  paths: string[]
  /** Bytes once unpacked. */
  size: number
}

export interface PluginZip extends PluginFiles {
  /** The files' contents, by package path. */
  files: Map<string, Uint8Array>
}

/** SHA-256 of a package file, lower-case hex. */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** Paths of one package: each valid, no two the same apart from case (or Unicode normalization), no file where a folder is. */
class PathSet {
  private folded = new Map<string, string>()
  private kinds = new Map<string, 'file' | 'folder'>()

  add(path: string, kind: 'file' | 'folder') {
    const bad = packagePathProblem(path)
    if (bad) refuse(`The package has ${bad}: ${JSON.stringify(path.slice(0, 200))}.`)
    const parts = path.split('/')
    for (let i = 1; i <= parts.length; i++) {
      const p = parts.slice(0, i).join('/')
      const k = i === parts.length ? kind : 'folder'
      const fold = p.normalize('NFC').toLowerCase()
      const seen = this.folded.get(fold)
      if (seen !== undefined && seen !== p) refuse(`The package has two names that differ only by case: ${JSON.stringify(seen)} and ${JSON.stringify(p)}.`)
      const was = this.kinds.get(p)
      if (was && (was !== k || (k === 'file' && i === parts.length))) refuse(`The package has ${JSON.stringify(p)} twice, or as a file and a folder.`)
      this.folded.set(fold, p)
      this.kinds.set(p, k)
    }
  }
}

function checkEntries(manifest: PluginManifest, paths: Set<string>) {
  const entries = [...manifest.contributes.views.map((v) => v.entry), ...(manifest.contributes.tools ? [manifest.contributes.tools.entry] : [])]
  for (const entry of entries) if (!paths.has(entry)) refuse(`plugin.json names ${JSON.stringify(entry)}, which is not in the package.`)
}

function manifestOf(bytes: Uint8Array, options: ManifestCheckOptions): PluginManifest {
  if (bytes.length > FILE_LIMITS.pluginManifest) refuse(`plugin.json is larger than ${FILE_LIMITS.pluginManifest / 1024} KB.`)
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return refuse('plugin.json is not UTF-8 text.')
  }
  const result = parsePluginManifest(text, options)
  if ('problems' in result) refuse(`plugin.json: ${result.problems.join(' ')}`, result.problems)
  return (result as { manifest: PluginManifest }).manifest
}

// ---- zip ----

const u16 = (b: Uint8Array, at: number) => b[at]! | (b[at + 1]! << 8)
const u32 = (b: Uint8Array, at: number) => (b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16) | (b[at + 3]! << 24)) >>> 0

interface ZipEntry {
  name: string
  /** The name as the archive has it (`name` loses a folder wrapped around the package). */
  stored: string
  method: number
  crc: number
  compressed: number
  size: number
  offset: number
}

function centralDirectory(zip: Uint8Array): ZipEntry[] {
  // The end record: 22 bytes and a comment of at most 64 KB, searched from the end.
  let end = -1
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) {
    if (u32(zip, i) === 0x06054b50) {
      end = i
      break
    }
  }
  if (end < 0) refuse('The file is not a zip archive (.dbmplugin).')
  if (u16(zip, end + 4) !== 0 || u16(zip, end + 6) !== 0) refuse('A zip archive split into parts is not a plugin package.')
  const count = u16(zip, end + 10)
  const size = u32(zip, end + 12)
  const offset = u32(zip, end + 16)
  if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff) refuse('ZIP64 archives are not plugin packages (a package is smaller than they are for).')
  if (count > FILE_LIMITS.pluginFiles * 2) refuse(`The package has more than ${FILE_LIMITS.pluginFiles} files.`)
  if (offset + size > end) refuse('The zip archive is damaged (its directory).')
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const out: ZipEntry[] = []
  let at = offset
  for (let n = 0; n < count; n++) {
    if (at + 46 > end || u32(zip, at) !== 0x02014b50) refuse('The zip archive is damaged (its directory).')
    const madeBy = u16(zip, at + 4) >> 8
    const flags = u16(zip, at + 8)
    const method = u16(zip, at + 10)
    const crc = u32(zip, at + 16)
    const compressed = u32(zip, at + 20)
    const uncompressed = u32(zip, at + 24)
    const nameLength = u16(zip, at + 28)
    const extraLength = u16(zip, at + 30)
    const commentLength = u16(zip, at + 32)
    const external = u32(zip, at + 38)
    const local = u32(zip, at + 42)
    if (at + 46 + nameLength > end) refuse('The zip archive is damaged (its directory).')
    let name: string
    try {
      name = decoder.decode(zip.subarray(at + 46, at + 46 + nameLength))
    } catch {
      return refuse('The package has a file name that is not UTF-8.')
    }
    if (flags & 0x1) refuse(`The package has an encrypted file: ${JSON.stringify(name.slice(0, 200))}.`)
    // Unix file types travel in the high half of the external attributes: only plain files and folders.
    if (madeBy === 3) {
      const type = (external >>> 16) & 0o170000
      if (type === 0o120000) refuse(`The package has a symbolic link: ${JSON.stringify(name.slice(0, 200))}.`)
      if (type !== 0 && type !== 0o100000 && type !== 0o040000) refuse(`The package has something that is neither a file nor a folder: ${JSON.stringify(name.slice(0, 200))}.`)
    }
    if (compressed === 0xffffffff || uncompressed === 0xffffffff) refuse('ZIP64 archives are not plugin packages.')
    if (method !== 0 && method !== 8) refuse(`The package uses a compression this app doesn't read (${method}): ${JSON.stringify(name.slice(0, 200))}.`)
    out.push({ name, stored: name, method, crc, compressed, size: uncompressed, offset: local })
    at += 46 + nameLength + extraLength + commentLength
  }
  return out
}

function entryData(zip: Uint8Array, e: ZipEntry, budget: { total: number }): Uint8Array {
  const at = e.offset
  if (at + 30 > zip.length || u32(zip, at) !== 0x04034b50) refuse('The zip archive is damaged (a file header).')
  const nameLength = u16(zip, at + 26)
  const extraLength = u16(zip, at + 28)
  const localName = Buffer.from(zip.subarray(at + 30, at + 30 + nameLength)).toString('utf8')
  if (localName !== e.stored) refuse('The zip archive is damaged: its directory and its files disagree.')
  const start = at + 30 + nameLength + extraLength
  if (start + e.compressed > zip.length) refuse('The zip archive is damaged (a file is cut short).')
  const raw = zip.subarray(start, start + e.compressed)
  const limit = Math.min(FILE_LIMITS.pluginFile, budget.total)
  let data: Uint8Array
  if (e.method === 0) data = raw
  else {
    try {
      data = inflateRawSync(raw, { maxOutputLength: Math.max(1, limit + 1) })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') data = new Uint8Array(limit + 1)
      else return refuse(`The zip archive is damaged: ${JSON.stringify(e.name.slice(0, 200))} can't be unpacked.`)
    }
  }
  if (data.length > FILE_LIMITS.pluginFile) refuse(`${JSON.stringify(e.name.slice(0, 200))} is larger than ${megabytes(FILE_LIMITS.pluginFile)} unpacked.`)
  if (data.length > budget.total) refuse(`The package is larger than ${megabytes(FILE_LIMITS.pluginUnpacked)} unpacked.`)
  if (data.length !== e.size) refuse(`The zip archive is damaged: ${JSON.stringify(e.name.slice(0, 200))} is not the size its header says.`)
  if (crc32(data) >>> 0 !== e.crc) refuse(`The zip archive is damaged: ${JSON.stringify(e.name.slice(0, 200))} fails its checksum.`)
  budget.total -= data.length
  return data
}

/** Reads a `.dbmplugin` (bytes as read from disk, at most FILE_LIMITS.pluginPackage). Nothing is written. */
export function readPluginZip(zip: Uint8Array, options: ManifestCheckOptions = {}): PluginZip {
  if (zip.length > FILE_LIMITS.pluginPackage) refuse(`The package is larger than ${megabytes(FILE_LIMITS.pluginPackage)}.`)
  let entries = centralDirectory(zip)
  // A folder zipped with its own name around it ("hello/plugin.json") is the same package.
  if (!entries.some((e) => e.name === MANIFEST_FILE)) {
    const tops = new Set(entries.map((e) => e.name.split('/')[0]))
    const [top] = tops
    if (tops.size === 1 && top && entries.some((e) => e.name === `${top}/${MANIFEST_FILE}`)) {
      entries = entries.filter((e) => e.name !== `${top}/`).map((e) => ({ ...e, name: e.name.slice(top.length + 1) }))
    }
  }
  const paths = new PathSet()
  const files = new Map<string, Uint8Array>()
  const budget = { total: FILE_LIMITS.pluginUnpacked }
  let count = 0
  for (const e of entries) {
    if (e.name.endsWith('/')) {
      if (e.size !== 0) refuse('The zip archive is damaged (a folder with contents).')
      paths.add(e.name.slice(0, -1), 'folder')
      continue
    }
    if (++count > FILE_LIMITS.pluginFiles) refuse(`The package has more than ${FILE_LIMITS.pluginFiles} files.`)
    paths.add(e.name, 'file')
    if (e.size > FILE_LIMITS.pluginFile) refuse(`${JSON.stringify(e.name.slice(0, 200))} is larger than ${megabytes(FILE_LIMITS.pluginFile)} unpacked.`)
    files.set(e.name, entryData(zip, e, budget))
  }
  const manifestBytes = files.get(MANIFEST_FILE)
  if (!manifestBytes) refuse('The package has no plugin.json at its root.')
  const manifest = manifestOf(manifestBytes!, options)
  checkEntries(manifest, new Set(files.keys()))
  return { manifest, files, paths: [...files.keys()].sort(), size: FILE_LIMITS.pluginUnpacked - budget.total }
}

/**
 * Writes a read package into `target`, which must not exist yet (a temporary folder beside the install folder): every
 * file is created new (never through anything that was there), folders inside the target only.
 */
export async function writePluginFiles(pkg: PluginZip, target: string): Promise<void> {
  await mkdir(target, { recursive: false })
  const root = await realpath(target)
  for (const [path, data] of pkg.files) {
    // (The paths passed packagePathProblem: relative, no "..", no backslash or colon.)
    const full = join(root, ...path.split('/'))
    if (!full.startsWith(root + sep)) refuse(`A path leaves the plugin's folder: ${JSON.stringify(path)}.`)
    await mkdir(dirname(full), { recursive: true })
    const handle = await open(full, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o644)
    try {
      await handle.writeFile(data)
    } finally {
      await handle.close()
    }
  }
}

// ---- folder ----

/**
 * Reads a plugin folder (a development folder used in place, or an installed one): every file and folder is looked at
 * with lstat, a symbolic link anywhere refuses the folder, so does anything that is not a plain file or folder, and the
 * limits of a package apply.
 */
export async function readPluginFolder(dir: string, options: ManifestCheckOptions = {}): Promise<PluginFiles> {
  const info = await lstat(dir).catch(() => undefined)
  if (!info?.isDirectory()) refuse(`${dir} is not a folder.`)
  const paths = new PathSet()
  const files: string[] = []
  let size = 0
  const walk = async (folder: string, prefix: string) => {
    const entries = await readdir(folder, { withFileTypes: true })
    for (const e of entries) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name
      const full = join(folder, e.name)
      const st = await lstat(full)
      if (st.isSymbolicLink()) refuse(`The plugin folder has a symbolic link: ${JSON.stringify(rel)}.`)
      if (st.isDirectory()) {
        paths.add(rel, 'folder')
        await walk(full, rel)
      } else if (st.isFile()) {
        paths.add(rel, 'file')
        if (files.length >= FILE_LIMITS.pluginFiles) refuse(`The plugin folder has more than ${FILE_LIMITS.pluginFiles} files.`)
        if (st.size > FILE_LIMITS.pluginFile) refuse(`${JSON.stringify(rel)} is larger than ${megabytes(FILE_LIMITS.pluginFile)}.`)
        size += st.size
        if (size > FILE_LIMITS.pluginUnpacked) refuse(`The plugin folder is larger than ${megabytes(FILE_LIMITS.pluginUnpacked)}.`)
        files.push(rel)
      } else refuse(`The plugin folder has something that is neither a file nor a folder: ${JSON.stringify(rel)}.`)
    }
  }
  await walk(dir, '')
  if (!files.includes(MANIFEST_FILE)) refuse('The folder has no plugin.json.')
  const manifest = manifestOf(await readCapped(join(dir, MANIFEST_FILE), { limit: FILE_LIMITS.pluginManifest, what: 'a plugin manifest', follow: false }), options)
  checkEntries(manifest, new Set(files))
  return { manifest, paths: files.sort(), size }
}

/**
 * One file of a plugin's folder, read for serving or running: the path is a package path, no part of it from the
 * folder down may be a link (lstat), the real path must be inside the folder's real path, and the file is opened with
 * O_NOFOLLOW and read up to the size limit (a file changed meanwhile can't grow past it).
 */
export async function readPluginFile(root: string, path: string, limit = FILE_LIMITS.pluginFile): Promise<Buffer> {
  const bad = packagePathProblem(path)
  if (bad) throw new PluginPackageError(`Not a plugin file: ${bad}.`)
  const realRoot = await realpath(root)
  let full = realRoot
  for (const part of path.split('/')) {
    full = join(full, part)
    const st = await lstat(full)
    if (st.isSymbolicLink()) throw new PluginPackageError('Not a plugin file: a link.')
  }
  const real = await realpath(full)
  if (!real.startsWith(realRoot + sep)) throw new PluginPackageError('Not a plugin file: outside the plugin.')
  return readCapped(real, { limit, what: 'a plugin file', follow: false })
}

/** A folder name beside `target` for unpacking into (renamed into place once checked). */
export function temporaryBeside(target: string): string {
  return join(dirname(target), `.tmp-${randomBytes(6).toString('hex')}`)
}

/** Removes a folder that may be half written; never follows a link out of it (rm doesn't). */
export async function removeFolder(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true })
}
