import { PLUGIN_SCHEME } from './protocol'

/**
 * The second wall around plugin frames (the first is their CSP): what a frame inside the app's window may request and
 * where it may navigate (docs/specs/plugins.md, "Nothing leaves the frame"). The app's page has no frames of its own,
 * so every frame below its main frame is a plugin's or one a plugin made. Must not import 'electron'.
 */

export interface FrameLike {
  url: string
  parent: FrameLike | null
}

function schemeOf(url: string): string {
  return /^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1]?.toLowerCase() ?? ''
}

function pluginHostOf(url: string): string | undefined {
  const m = new RegExp(`^${PLUGIN_SCHEME}://([^/?#:@]*)`, 'i').exec(url)
  return m ? m[1]!.toLowerCase() : undefined
}

/** The plugin a frame belongs to: the first plugin URL from the frame up to (not including) the main frame. */
function pluginOfFrame(frame: FrameLike): { host?: string; depth: number } {
  let depth = 0
  for (let f: FrameLike | null = frame; f?.parent; f = f.parent, depth++) {
    const host = pluginHostOf(f.url)
    if (host !== undefined) return { host, depth }
  }
  return { depth }
}

/** Schemes the app's own page uses; anything on the network is not among them. */
const APP_SCHEMES = new Set(['file', 'devtools', 'chrome', 'chrome-extension', 'about', 'data', 'blob', PLUGIN_SCHEME])

/**
 * Whether a request made in one of the app's windows may go ahead. `frame` is the requesting frame (null when Electron
 * no longer knows it, or gives the request no web contents at all); `devServer` the development server's origin
 * (unpackaged builds only). A dedicated worker's request comes with the frame that made the worker; plugin frames
 * have opaque origins, so Electron's `referrer` is empty for them and there is no initiator to go by.
 */
export function requestAllowed(request: { url: string; resourceType: string; frame: FrameLike | null | undefined }, devServer?: string): boolean {
  const scheme = schemeOf(request.url)
  const appOwn = () => APP_SCHEMES.has(scheme) || (!!devServer && (request.url.startsWith(`${devServer}/`) || request.url.startsWith(devServer.replace(/^http/, 'ws'))))
  const frame = request.frame
  if (!frame) return appOwn()
  // The app's own page: its CSP decides.
  if (!frame.parent) return true
  if (scheme === 'data' || scheme === 'blob') return true
  if (scheme !== PLUGIN_SCHEME) return false
  const { host } = pluginOfFrame(frame)
  const target = pluginHostOf(request.url)
  // The app's page loading a plugin into a fresh frame (it has no URL yet).
  if (host === undefined) return request.resourceType === 'subFrame' && frame.parent.parent === null
  return target === host
}

/**
 * Whether a frame below the main frame may navigate to `url`: only to its own plugin's files, and a fresh frame the
 * app made (directly under the main frame) only to a plugin's. A frame a plugin made goes nowhere.
 */
export function frameNavigationAllowed(frame: FrameLike, url: string): boolean {
  if (!frame.parent) return true
  if (frame.parent.parent) return false
  const target = pluginHostOf(url)
  if (target === undefined) return false
  const current = pluginHostOf(frame.url)
  return current === undefined ? frame.url === '' || frame.url === 'about:blank' : current === target
}
