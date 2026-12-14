import { packagePathProblem, readPluginFile } from '@dbmastermind/core'
import type { PluginRegistry } from './registry'

/**
 * The `dbm-plugin://<id>/<path>` scheme (docs/specs/plugins.md, "Running a view"): files of an installed plugin that
 * may run now, read on the real path inside its folder with no link anywhere (readPluginFile), only the types of an
 * allowlist; `@dbm/…` is the app's own SDK, never a file of the package. Everything else is 404. Must not import
 * 'electron' (the response is built here and tested on its own).
 */

export const PLUGIN_SCHEME = 'dbm-plugin'

const TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  wasm: 'application/wasm',
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  map: 'application/json; charset=utf-8',
}

/** The app's files every plugin frame gets at `/@dbm/…`. */
export interface SdkFiles {
  'sdk.js': string
  'theme.css': string
  'dbm.d.ts': string
}

const SDK_TYPES: Record<keyof SdkFiles, string> = {
  'sdk.js': TYPES.js!,
  'theme.css': TYPES.css!,
  'dbm.d.ts': 'text/plain; charset=utf-8',
}

export function pluginCsp(id: string): string {
  const self = `${PLUGIN_SCHEME}://${id}`
  return [
    "default-src 'none'",
    `script-src ${self} 'wasm-unsafe-eval'`,
    `style-src ${self} 'unsafe-inline'`,
    `img-src ${self} data: blob:`,
    `font-src ${self} data:`,
    `media-src ${self} data: blob:`,
    'worker-src blob:',
    `connect-src ${self}`,
    "form-action 'none'",
    "base-uri 'none'",
    "frame-src 'none'",
    "object-src 'none'",
  ].join('; ')
}

/**
 * The plugin and the package path a URL names, or undefined for anything that isn't one plainly: every part is
 * percent-decoded once and checked as a package path (so `%2e%2e`, `%2f`, `%5c` and their raw forms are refused).
 */
export function pluginUrlTarget(url: string): { id: string; path: string } | undefined {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return undefined
  }
  if (parsed.protocol !== `${PLUGIN_SCHEME}:` || parsed.username || parsed.password || parsed.port) return undefined
  const id = parsed.hostname
  // The raw path, before the URL parser folded anything: dot segments or backslashes in it are refused, not resolved.
  const raw = /^[a-z-]+:\/\/[^/?#]*(\/[^?#]*)?/i.exec(url)?.[1] ?? '/'
  if (raw.includes('\\')) return undefined
  const parts = raw.slice(1).split('/')
  const decoded: string[] = []
  for (const part of parts) {
    let d: string
    try {
      d = decodeURIComponent(part)
    } catch {
      return undefined
    }
    if (d.includes('/') || d.includes('\\')) return undefined
    decoded.push(d)
  }
  const path = decoded.join('/') || 'index.html'
  if (packagePathProblem(path) && !path.startsWith('@dbm/')) return undefined
  return { id, path }
}

const notFound = () => new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' } })

export async function pluginResponse(registry: Pick<PluginRegistry, 'runnable'>, sdk: SdkFiles, url: string, method = 'GET'): Promise<Response> {
  if (method !== 'GET' && method !== 'HEAD') return new Response('Method not allowed', { status: 405 })
  const target = pluginUrlTarget(url)
  if (!target) return notFound()
  const plugin = registry.runnable(target.id)
  if (!plugin) return notFound()
  const headers: Record<string, string> = {
    // The frame's origin is opaque: its module scripts and fetches are cross-origin requests to this scheme.
    'Access-Control-Allow-Origin': '*',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    'Cross-Origin-Resource-Policy': 'cross-origin',
  }
  let body: Uint8Array | string
  if (target.path.startsWith('@dbm/')) {
    const name = target.path.slice('@dbm/'.length) as keyof SdkFiles
    if (!Object.hasOwn(SDK_TYPES, name)) return notFound()
    body = sdk[name]
    headers['Content-Type'] = SDK_TYPES[name]
  } else {
    const ext = /\.([a-z0-9]+)$/i.exec(target.path)?.[1]?.toLowerCase()
    const type = ext ? TYPES[ext] : undefined
    if (!type) return notFound()
    try {
      body = new Uint8Array(await readPluginFile(plugin.root, target.path))
    } catch {
      return notFound()
    }
    headers['Content-Type'] = type
    if (ext === 'html') headers['Content-Security-Policy'] = pluginCsp(target.id)
  }
  return new Response(method === 'HEAD' ? null : body, { status: 200, headers })
}
