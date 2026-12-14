import { cleanName, cleanText, FILE_LIMITS } from '../untrusted.js'
import type { DriverId } from '../types.js'

/**
 * A plugin's `plugin.json` (docs/specs/plugins.md, "Package"). Everything in it comes from the plugin's author: it is
 * checked field by field, unknown fields are refused (a typo in `when` would otherwise make a view show everywhere),
 * and names and texts are cleaned as another tool's model is (untrusted.ts).
 */

/** The plugin API this app speaks. A plugin for a newer one is refused. */
export const PLUGIN_API_VERSION = 0

export const PLUGIN_PERMISSIONS = ['read', 'ai-tools'] as const
export type PluginPermission = (typeof PLUGIN_PERMISSIONS)[number]

export const PLUGIN_DRIVERS: readonly DriverId[] = ['postgres', 'mysql', 'mariadb', 'mssql', 'oracle', 'sqlite', 'duckdb', 'clickhouse', 'bigquery', 'trino']

/** A table or view a plugin is made for: every column must exist; `name` and `schema` are globs (`*`, `?`). */
export interface PluginTableShape {
  columns: string[]
  name?: string
  schema?: string
}

/** Where a contribution applies: every given part must hold; none given means always. */
export interface PluginWhen {
  drivers?: DriverId[]
  products?: string[]
  tables?: PluginTableShape[]
}

export interface PluginView {
  id: string
  title: string
  icon?: string
  /** A package path of an HTML file. */
  entry: string
  scope: 'connection' | 'table'
  when?: PluginWhen
}

export interface PluginAction {
  id: string
  title: string
  icon?: string
  on: 'connection' | 'table' | 'row'
  /** A view of the same plugin. */
  view: string
  when?: PluginWhen
}

export interface PluginToolsContribution {
  /** A package path of one classic script. */
  entry: string
  /** Tools are called `<prefix>_<name>`. */
  prefix: string
  when?: PluginWhen
}

export interface PluginManifest {
  id: string
  name: string
  version: string
  apiVersion: number
  description?: string
  author?: string
  homepage?: string
  minAppVersion?: string
  permissions: PluginPermission[]
  /** Overrides by language: `name`, `description`, `views.<id>.title`, `actions.<id>.title`. */
  locales: Record<string, Record<string, string>>
  contributes: {
    views: PluginView[]
    actions: PluginAction[]
    tools?: PluginToolsContribution
  }
}

export const MANIFEST_FILE = 'plugin.json'
/** `plugin.json` at most. */
export const MANIFEST_LIMIT = FILE_LIMITS.pluginManifest

const LIMITS = { views: 32, actions: 64, shapes: 32, columns: 64, drivers: 16, products: 16, locales: 32, localeKeys: 256 }

/**
 * Lower case letters, digits, dots and dashes, 3–64 characters, as the spec says; also a valid host name, because the
 * id is the frame's host (`dbm-plugin://<id>/`): labels between dots are not empty and don't start or end with a dash,
 * and the last label is not a number (a URL parser would read `1.2` or `0x1f` as an IP address and change it) and not
 * an IDNA label (`xn--`, which a URL parser decodes).
 */
export function isPluginId(id: unknown): id is string {
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9.-]{2,63}$/.test(id)) return false
  const labels = id.split('.')
  if (labels.some((l) => !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(l) || l.startsWith('xn--'))) return false
  const last = labels.at(-1)!
  return !/^\d+$/.test(last) && !/^0x[0-9a-f]*$/.test(last)
}

const CONTRIBUTION_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/
// (A numeric pre-release identifier has no leading zeros, as semver.org says; build metadata may have them.)
const PRE_ID = '(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)'
const SEMVER = new RegExp(`^(0|[1-9]\\d{0,8})\\.(0|[1-9]\\d{0,8})\\.(0|[1-9]\\d{0,8})(?:-(${PRE_ID}(?:\\.${PRE_ID})*))?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`)
const LANGUAGE = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/
export const TOOL_PREFIX = /^[a-z][a-z0-9_]{1,23}$/

export function isSemver(v: unknown): v is string {
  return typeof v === 'string' && v.length <= 64 && SEMVER.test(v)
}

/** Semver order (build metadata ignored, a pre-release before its release): negative, 0 or positive. */
export function compareVersions(a: string, b: string): number {
  const pa = SEMVER.exec(a)
  const pb = SEMVER.exec(b)
  if (!pa || !pb) return a.localeCompare(b)
  for (let i = 1; i <= 3; i++) {
    const d = Number(pa[i]) - Number(pb[i])
    if (d) return d
  }
  const ra = pa[4]
  const rb = pb[4]
  if (!ra || !rb) return ra ? -1 : rb ? 1 : 0
  const xa = ra.split('.')
  const xb = rb.split('.')
  for (let i = 0; i < Math.max(xa.length, xb.length); i++) {
    if (xa[i] === undefined) return -1
    if (xb[i] === undefined) return 1
    const na = /^\d+$/.test(xa[i]!)
    const nb = /^\d+$/.test(xb[i]!)
    if (na && nb && Number(xa[i]) !== Number(xb[i])) return Number(xa[i]) - Number(xb[i])
    if (na !== nb) return na ? -1 : 1
    if (xa[i] !== xb[i]) return xa[i]! < xb[i]! ? -1 : 1
  }
  return 0
}

/** Package paths (package.ts checks the same rules for every file of a package). */
const WINDOWS_DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i

/**
 * A path inside a package: relative, `/`-separated, no `.` or `..` part, no backslash, no colon (drive letters,
 * Windows streams), no control characters, no part Windows can't hold (a device name, a trailing dot or space), and
 * nothing under `@dbm/` (the app's own files). Returns the problem, or undefined.
 */
export function packagePathProblem(path: string): string | undefined {
  if (typeof path !== 'string' || !path) return 'an empty path'
  if (path.length > 512) return 'a path longer than 512 characters'
  if (/[\u0000-\u001f\u007f-\u009f]/.test(path)) return 'a path with control characters'
  if (path.includes('\\')) return 'a path with a backslash'
  if (path.includes(':')) return 'a path with a colon (a drive letter or a stream)'
  if (path.startsWith('/')) return 'an absolute path'
  const parts = path.split('/')
  for (const part of parts) {
    if (!part) return 'a path with an empty part'
    if (part === '.' || part === '..') return 'a path with "." or ".."'
    if (part.length > 255) return 'a file name longer than 255 characters'
    if (/[ .]$/.test(part)) return 'a file name ending in a dot or a space'
    if (WINDOWS_DEVICE.test(part)) return 'a file name Windows reserves'
    if (/[<>"|?*]/.test(part)) return 'a file name with < > " | ? or *'
  }
  if (parts[0]!.toLowerCase() === '@dbm') return 'a path under @dbm/ (reserved for the app)'
  return undefined
}

export type ManifestResult = { manifest: PluginManifest } | { problems: string[] }

export interface ManifestCheckOptions {
  /** The running app's version: `minAppVersion` is checked against it. */
  appVersion?: string
}

type Json = Record<string, unknown>
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Reads and checks a plugin.json. Returns the manifest, or every problem found (each a sentence for the user). */
export function parsePluginManifest(text: string, options: ManifestCheckOptions = {}): ManifestResult {
  if (typeof text !== 'string') return { problems: ['plugin.json is not text.'] }
  if (new TextEncoder().encode(text).length > MANIFEST_LIMIT) return { problems: [`plugin.json is larger than ${MANIFEST_LIMIT / 1024} KB.`] }
  let raw: unknown
  try {
    raw = JSON.parse(text.replace(/^﻿/, ''))
  } catch (err) {
    return { problems: [`plugin.json is not valid JSON: ${(err as Error).message}`] }
  }
  return checkPluginManifest(raw, options)
}

export function checkPluginManifest(raw: unknown, options: ManifestCheckOptions = {}): ManifestResult {
  const problems: string[] = []
  const problem = (s: string) => void problems.push(s)
  if (!isObject(raw)) return { problems: ['plugin.json must hold one JSON object.'] }
  unknownKeys(raw, ['$schema', 'id', 'name', 'version', 'apiVersion', 'description', 'author', 'homepage', 'minAppVersion', 'permissions', 'locales', 'contributes'], 'plugin.json', problem)

  const id = raw.id
  if (!isPluginId(id)) problem('"id" must be 3–64 lower case letters, digits, dots and dashes (like "example.log-viewer"), a valid host name.')
  const name = typeof raw.name === 'string' ? cleanName(raw.name, 100) : ''
  if (!name) problem('"name" is missing.')
  if (!isSemver(raw.version)) problem('"version" must be a semantic version like 1.0.0.')
  const apiVersion = raw.apiVersion
  if (typeof apiVersion !== 'number' || !Number.isInteger(apiVersion) || apiVersion < 0) problem('"apiVersion" must be a whole number (0).')
  else if (apiVersion > PLUGIN_API_VERSION) problem(`This plugin needs a newer DB Mastermind (plugin API ${apiVersion}; this version has ${PLUGIN_API_VERSION}).`)
  const optionalText = (key: string, max: number, oneLine: boolean) => {
    const v = raw[key]
    if (v === undefined) return undefined
    if (typeof v !== 'string') return void problem(`"${key}" must be text.`)
    return (oneLine ? cleanName(v, max) : cleanText(v, max).trim()) || undefined
  }
  const description = optionalText('description', 2000, false)
  const author = optionalText('author', 200, true)
  let homepage = optionalText('homepage', 500, true)
  if (homepage && !/^https?:\/\/[^\s/]+/i.test(homepage)) {
    problem('"homepage" must be an http or https address.')
    homepage = undefined
  }
  let minAppVersion: string | undefined
  if (raw.minAppVersion !== undefined) {
    if (!isSemver(raw.minAppVersion)) problem('"minAppVersion" must be a semantic version like 1.6.0.')
    else {
      minAppVersion = raw.minAppVersion
      if (options.appVersion && isSemver(options.appVersion) && compareVersions(minAppVersion, options.appVersion) > 0) {
        problem(`This plugin needs a newer DB Mastermind (${minAppVersion} or later; this is ${options.appVersion}).`)
      }
    }
  }

  const permissions = new Set<PluginPermission>()
  if (raw.permissions !== undefined) {
    if (!Array.isArray(raw.permissions)) problem('"permissions" must be a list.')
    else {
      for (const p of raw.permissions) {
        if (typeof p === 'string' && (PLUGIN_PERMISSIONS as readonly string[]).includes(p)) permissions.add(p as PluginPermission)
        else problem(`Unknown permission ${JSON.stringify(p).slice(0, 60)}: the plugin may need a newer DB Mastermind.`)
      }
    }
  }

  const views: PluginView[] = []
  const actions: PluginAction[] = []
  let tools: PluginToolsContribution | undefined
  const contributes = raw.contributes ?? {}
  if (!isObject(contributes)) problem('"contributes" must be an object.')
  else {
    unknownKeys(contributes, ['views', 'actions', 'tools'], '"contributes"', problem)
    const list = (key: string, max: number): unknown[] => {
      const v = contributes[key]
      if (v === undefined) return []
      if (!Array.isArray(v)) return void problem(`"contributes.${key}" must be a list.`), []
      if (v.length > max) problem(`"contributes.${key}" has more than ${max} entries.`)
      return v.slice(0, max)
    }
    list('views', LIMITS.views).forEach((v, i) => {
      const where = `views[${i}]`
      if (!isObject(v)) return problem(`${where} must be an object.`)
      unknownKeys(v, ['id', 'title', 'icon', 'entry', 'scope', 'when'], where, problem)
      const vid = contributionId(v.id, where, problem)
      const title = requiredTitle(v.title, where, problem)
      // (.html only: the app serves a page with the type .html gives it; .htm would come as a download.)
      const entry = entryPath(v.entry, where, /\.html$/i, 'an .html file (like "index.html")', problem)
      if (v.scope !== 'connection' && v.scope !== 'table') problem(`${where}.scope must be "connection" or "table".`)
      const when = checkWhen(v.when, `${where}.when`, problem)
      if (vid && views.some((x) => x.id === vid)) problem(`Two views are called "${vid}".`)
      if (vid && title && entry && (v.scope === 'connection' || v.scope === 'table')) {
        views.push({ id: vid, title, ...iconOf(v.icon), entry, scope: v.scope, ...(when ? { when } : {}) })
      }
    })
    list('actions', LIMITS.actions).forEach((a, i) => {
      const where = `actions[${i}]`
      if (!isObject(a)) return problem(`${where} must be an object.`)
      unknownKeys(a, ['id', 'title', 'icon', 'on', 'view', 'when'], where, problem)
      const aid = contributionId(a.id, where, problem)
      const title = requiredTitle(a.title, where, problem)
      if (a.on !== 'connection' && a.on !== 'table' && a.on !== 'row') problem(`${where}.on must be "connection", "table" or "row".`)
      const view = typeof a.view === 'string' ? a.view : ''
      if (!views.some((v) => v.id === view)) problem(`${where}.view must name a view of this plugin.`)
      const when = checkWhen(a.when, `${where}.when`, problem)
      if (aid && actions.some((x) => x.id === aid)) problem(`Two actions are called "${aid}".`)
      if (aid && title && view && (a.on === 'connection' || a.on === 'table' || a.on === 'row')) {
        actions.push({ id: aid, title, ...iconOf(a.icon), on: a.on, view, ...(when ? { when } : {}) })
      }
    })
    const t = contributes.tools
    if (t !== undefined) {
      if (!isObject(t)) problem('"contributes.tools" must be an object.')
      else {
        unknownKeys(t, ['entry', 'prefix', 'when'], 'tools', problem)
        const entry = entryPath(t.entry, 'tools', /\.(js|mjs|cjs)$/i, 'a .js file', problem)
        if (typeof t.prefix !== 'string' || !TOOL_PREFIX.test(t.prefix)) problem('tools.prefix must be 2–24 lower case letters, digits or _, starting with a letter.')
        const when = checkWhen(t.when, 'tools.when', problem)
        if (entry && typeof t.prefix === 'string' && TOOL_PREFIX.test(t.prefix)) tools = { entry, prefix: t.prefix, ...(when ? { when } : {}) }
        permissions.add('ai-tools')
      }
    }
  }

  const locales: Record<string, Record<string, string>> = {}
  if (raw.locales !== undefined) {
    if (!isObject(raw.locales)) problem('"locales" must be an object.')
    else {
      const allowed = new Set(['name', 'description', ...views.map((v) => `views.${v.id}.title`), ...actions.map((a) => `actions.${a.id}.title`)])
      const entries = Object.entries(raw.locales)
      if (entries.length > LIMITS.locales) problem(`"locales" has more than ${LIMITS.locales} languages.`)
      for (const [lang, texts] of entries.slice(0, LIMITS.locales)) {
        if (!LANGUAGE.test(lang)) problem(`"locales": ${JSON.stringify(lang).slice(0, 40)} is not a language code.`)
        else if (!isObject(texts)) problem(`"locales.${lang}" must be an object.`)
        else {
          const out: Record<string, string> = {}
          for (const [key, value] of Object.entries(texts).slice(0, LIMITS.localeKeys)) {
            if (!allowed.has(key)) problem(`"locales.${lang}": unknown key ${JSON.stringify(key).slice(0, 80)}.`)
            else if (typeof value !== 'string') problem(`"locales.${lang}.${key}" must be text.`)
            else {
              const cleaned = key === 'description' ? cleanText(value, 2000).trim() : cleanName(value, 100)
              if (cleaned) out[key] = cleaned
            }
          }
          locales[lang] = out
        }
      }
    }
  }

  if (problems.length) return { problems }
  return {
    manifest: {
      id: id as string,
      name,
      version: raw.version as string,
      apiVersion: apiVersion as number,
      ...(description ? { description } : {}),
      ...(author ? { author } : {}),
      ...(homepage ? { homepage } : {}),
      ...(minAppVersion ? { minAppVersion } : {}),
      permissions: PLUGIN_PERMISSIONS.filter((p) => permissions.has(p)),
      locales,
      contributes: { views, actions, ...(tools ? { tools } : {}) },
    },
  }
}

function unknownKeys(o: Json, known: string[], where: string, problem: (s: string) => void) {
  for (const key of Object.keys(o)) if (!known.includes(key)) problem(`${where}: unknown field ${JSON.stringify(key).slice(0, 60)}.`)
}

function contributionId(v: unknown, where: string, problem: (s: string) => void): string | undefined {
  if (typeof v === 'string' && CONTRIBUTION_ID.test(v)) return v
  problem(`${where}.id must be 1–64 lower case letters, digits, _ or -.`)
  return undefined
}

function requiredTitle(v: unknown, where: string, problem: (s: string) => void): string | undefined {
  const title = typeof v === 'string' ? cleanName(v, 100) : ''
  if (!title) problem(`${where}.title is missing.`)
  return title || undefined
}

function iconOf(v: unknown): { icon?: string } {
  return typeof v === 'string' && /^[a-z0-9-]{1,40}$/.test(v) ? { icon: v } : {}
}

function entryPath(v: unknown, where: string, kind: RegExp, what: string, problem: (s: string) => void): string | undefined {
  if (typeof v !== 'string') return void problem(`${where}.entry is missing.`)
  const bad = packagePathProblem(v)
  if (bad) return void problem(`${where}.entry is ${bad}.`)
  if (!kind.test(v)) return void problem(`${where}.entry must be ${what}.`)
  return v
}

const GLOB = /^[^\u0000-\u001f]{1,128}$/

function checkWhen(v: unknown, where: string, problem: (s: string) => void): PluginWhen | undefined {
  if (v === undefined) return undefined
  if (!isObject(v)) return void problem(`${where} must be an object.`)
  unknownKeys(v, ['drivers', 'products', 'tables'], where, problem)
  const out: PluginWhen = {}
  const strings = (key: string, max: number): string[] | undefined => {
    const list = v[key]
    if (list === undefined) return undefined
    if (!Array.isArray(list) || list.some((x) => typeof x !== 'string')) return void problem(`${where}.${key} must be a list of names.`)
    if (list.length > max) problem(`${where}.${key} has more than ${max} entries.`)
    return (list as string[]).slice(0, max)
  }
  const drivers = strings('drivers', LIMITS.drivers)
  if (drivers) {
    const unknown = drivers.filter((d) => !PLUGIN_DRIVERS.includes(d as DriverId))
    if (unknown.length) problem(`${where}.drivers: unknown ${unknown.map((d) => JSON.stringify(d).slice(0, 40)).join(', ')} (known: ${PLUGIN_DRIVERS.join(', ')}).`)
    out.drivers = drivers.filter((d) => PLUGIN_DRIVERS.includes(d as DriverId)) as DriverId[]
  }
  const products = strings('products', LIMITS.products)
  if (products) out.products = products.map((p) => cleanName(p, 100)).filter(Boolean)
  if (v.tables !== undefined) {
    if (!Array.isArray(v.tables)) problem(`${where}.tables must be a list of table shapes.`)
    else {
      if (v.tables.length > LIMITS.shapes) problem(`${where}.tables has more than ${LIMITS.shapes} shapes.`)
      out.tables = []
      v.tables.slice(0, LIMITS.shapes).forEach((s, i) => {
        const at = `${where}.tables[${i}]`
        if (!isObject(s)) return problem(`${at} must be an object.`)
        unknownKeys(s, ['columns', 'name', 'schema'], at, problem)
        const columns = s.columns ?? []
        if (!Array.isArray(columns) || columns.some((c) => typeof c !== 'string' || !cleanName(c))) return problem(`${at}.columns must be a list of column names.`)
        if (columns.length > LIMITS.columns) return problem(`${at}.columns has more than ${LIMITS.columns} names.`)
        for (const key of ['name', 'schema'] as const) {
          if (s[key] !== undefined && (typeof s[key] !== 'string' || !GLOB.test(s[key]))) problem(`${at}.${key} must be a name or a pattern of at most 128 characters.`)
        }
        if (!columns.length && typeof s.name !== 'string') return problem(`${at} needs "columns" or a "name".`)
        out.tables!.push({
          columns: (columns as string[]).map((c) => cleanName(c)),
          ...(typeof s.name === 'string' && GLOB.test(s.name) ? { name: s.name } : {}),
          ...(typeof s.schema === 'string' && GLOB.test(s.schema) ? { schema: s.schema } : {}),
        })
      })
    }
  }
  return out
}

/** The manifest's texts in a language, falling back to its own. */
export function localizedManifest(m: PluginManifest, language: string): PluginManifest {
  const texts = m.locales[language] ?? m.locales[language.split('-')[0]!]
  if (!texts) return m
  return {
    ...m,
    name: texts.name ?? m.name,
    ...(texts.description ?? m.description ? { description: texts.description ?? m.description } : {}),
    contributes: {
      ...m.contributes,
      views: m.contributes.views.map((v) => ({ ...v, title: texts[`views.${v.id}.title`] ?? v.title })),
      actions: m.contributes.actions.map((a) => ({ ...a, title: texts[`actions.${a.id}.title`] ?? a.title })),
    },
  }
}
