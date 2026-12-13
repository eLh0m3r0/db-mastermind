import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { strToU8, zipSync, type Zippable } from 'fflate'
import { describe, expect, it } from 'vitest'
import { readPluginFile, readPluginFolder, readPluginZip, sha256Hex, writePluginFiles } from '../src/index.js'

const manifest = JSON.stringify({ id: 'example.hello', name: 'Hello', version: '1.0.0', apiVersion: 0, permissions: ['read'], contributes: { views: [{ id: 'main', title: 'Hello', entry: 'index.html', scope: 'connection' }] } })
const files = (extra: Zippable = {}): Zippable => ({ 'plugin.json': strToU8(manifest), 'index.html': strToU8('<h1>hi</h1>'), ...extra })
const zip = (z: Zippable) => zipSync(z)
const tmp = () => mkdtempSync(join(tmpdir(), 'dbm-plugin-test-'))

/** Changes the uncompressed size a zip's central directory says for its first entry. */
function lieAboutSize(bytes: Uint8Array, size: number): Uint8Array {
  const out = new Uint8Array(bytes)
  for (let i = out.length - 22; i >= 0; i--) {
    if (out[i] === 0x50 && out[i + 1] === 0x4b && out[i + 2] === 0x01 && out[i + 3] === 0x02) {
      new DataView(out.buffer).setUint32(i + 24, size, true)
      // and the local header, so the two agree on everything but the truth
      new DataView(out.buffer).setUint32(new DataView(out.buffer).getUint32(i + 42, true) + 22, size, true)
      return out
    }
  }
  throw new Error('no central directory')
}

describe('plugin packages', () => {
  it('reads a package, also one zipped with its folder around it, and unpacks it into a new folder', async () => {
    const pkg = readPluginZip(zip(files({ 'js/app.js': strToU8('1') })))
    expect(pkg.manifest.id).toBe('example.hello')
    expect(pkg.paths).toEqual(['index.html', 'js/app.js', 'plugin.json'])
    const wrapped = readPluginZip(zip({ hello: files() }))
    expect(wrapped.paths).toEqual(['index.html', 'plugin.json'])
    const dir = join(tmp(), 'target')
    await writePluginFiles(pkg, dir)
    expect(readFileSync(join(dir, 'js/app.js'), 'utf8')).toBe('1')
    await expect(writePluginFiles(pkg, dir)).rejects.toThrow(/EEXIST/)
    const back = await readPluginFolder(dir)
    expect(back.paths).toEqual(pkg.paths)
    expect(sha256Hex(new Uint8Array([1, 2, 3]))).toMatch(/^[0-9a-f]{64}$/)
  })

  it('refuses zip slip, absolute paths, drive letters, backslashes and @dbm/', () => {
    expect(() => readPluginZip(zip(files({ '../evil.txt': strToU8('x') })))).toThrow(/"\." or "\.\."/)
    expect(() => readPluginZip(zip(files({ 'a/../../evil.txt': strToU8('x') })))).toThrow(/"\." or "\.\."/)
    expect(() => readPluginZip(zip(files({ '/etc/evil': strToU8('x') })))).toThrow(/absolute path|empty part/)
    expect(() => readPluginZip(zip(files({ 'C:/evil': strToU8('x') })))).toThrow(/colon/)
    expect(() => readPluginZip(zip(files({ 'a\\..\\evil': strToU8('x') })))).toThrow(/backslash/)
    expect(() => readPluginZip(zip(files({ '@dbm/sdk.js': strToU8('x') })))).toThrow(/@dbm/)
  })

  it('refuses a symbolic link, case twins and too many files', () => {
    const link: Zippable = files({ 'link.html': [strToU8('/etc/passwd'), { os: 3, attrs: (0o120777 << 16) >>> 0 }] })
    expect(() => readPluginZip(zip(link))).toThrow(/symbolic link/)
    expect(() => readPluginZip(zip(files({ 'A.txt': strToU8('1'), 'a.txt': strToU8('2') })))).toThrow(/differ only by case/)
    expect(() => readPluginZip(zip(files({ 'Index.HTML': strToU8('x') })))).toThrow(/differ only by case/)
    const many: Zippable = files()
    for (let i = 0; i < 4001; i++) many[`f/${i}.txt`] = strToU8('')
    expect(() => readPluginZip(zip(many))).toThrow(/more than 4000 files/)
  })

  it('counts the unpacked size while inflating: a header that lies is refused', () => {
    const big = new Uint8Array(40 * 1024 * 1024)
    const bomb = zip({ 'big.bin': big, ...files() })
    expect(bomb.length).toBeLessThan(1024 * 1024)
    expect(() => readPluginZip(bomb)).toThrow(/larger than 32 MB unpacked/)
    expect(() => readPluginZip(lieAboutSize(zip({ 'big.bin': new Uint8Array(1024 * 1024), ...files() }), 10))).toThrow(/not the size its header says|larger than/)
  })

  it('refuses what is not a package', () => {
    expect(() => readPluginZip(strToU8('not a zip'))).toThrow(/not a zip archive/)
    expect(() => readPluginZip(zip({ 'index.html': strToU8('x') }))).toThrow(/no plugin.json/)
    expect(() => readPluginZip(zip({ 'plugin.json': strToU8('{') }))).toThrow(/plugin.json: plugin.json is not valid JSON/)
    expect(() => readPluginZip(zip({ 'plugin.json': strToU8(manifest) }))).toThrow(/names "index.html", which is not in the package/)
  })

  it('a folder: refuses a symbolic link anywhere inside', async () => {
    const dir = tmp()
    writeFileSync(join(dir, 'plugin.json'), manifest)
    writeFileSync(join(dir, 'index.html'), 'x')
    expect((await readPluginFolder(dir)).manifest.name).toBe('Hello')
    mkdirSync(join(dir, 'sub'))
    symlinkSync('/etc', join(dir, 'sub', 'etc'))
    await expect(readPluginFolder(dir)).rejects.toThrow(/symbolic link: "sub\/etc"/)
  })

  it('reads one file of a plugin only inside it, never through a link', async () => {
    const dir = tmp()
    const outside = tmp()
    writeFileSync(join(outside, 'secret.txt'), 'secret')
    writeFileSync(join(dir, 'index.html'), 'hi')
    mkdirSync(join(dir, 'a'))
    symlinkSync(join(outside, 'secret.txt'), join(dir, 'a', 'secret.txt'))
    symlinkSync(outside, join(dir, 'out'))
    expect((await readPluginFile(dir, 'index.html')).toString()).toBe('hi')
    for (const path of ['a/secret.txt', 'out/secret.txt', '../' + outside.split('/').pop() + '/secret.txt', 'a/../index.html', '/etc/passwd', 'a\\..\\index.html', '%2e%2e/x']) {
      await expect(readPluginFile(dir, path), path).rejects.toThrow()
    }
    expect(existsSync(join(outside, 'secret.txt'))).toBe(true)
    expect(readdirSync(dir).sort()).toEqual(['a', 'index.html', 'out'])
  })
})
