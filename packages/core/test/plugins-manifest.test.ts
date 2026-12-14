import { describe, expect, it } from 'vitest'
import { compareVersions, globMatches, isPluginId, isSemver, localizedManifest, matchToolsWhen, matchWhen, packagePathProblem, parsePluginManifest, tableMatchesWhen, toolsWhen, whenMayHold, type PluginManifest } from '../src/index.js'

const base = {
  id: 'example.migration-history',
  name: 'Migration history',
  version: '1.0.0',
  apiVersion: 0,
  description: 'Shows which schema migrations ran and when.',
  author: 'Example Ltd.',
  homepage: 'https://example.com/plugin',
  minAppVersion: '1.6.0',
  permissions: ['read'],
  locales: { cs: { name: 'Historie migrací', 'views.history.title': 'Historie migrací' } },
  contributes: {
    views: [{ id: 'history', title: 'Migration history', icon: 'history', entry: 'index.html', scope: 'connection', when: { tables: [{ columns: ['installed_rank', 'version', 'script', 'installed_on', 'success'] }] } }],
    actions: [{ id: 'open-row', title: 'Show in migration history', on: 'row', view: 'history', when: { tables: [{ columns: ['installed_rank', 'version', 'script'] }] } }],
    tools: { entry: 'tools.js', prefix: 'migrations' },
  },
}

const parse = (patch: Record<string, unknown> = {}, appVersion = '1.6.0') => parsePluginManifest(JSON.stringify({ ...base, ...patch }), { appVersion })
const problems = (patch: Record<string, unknown>, appVersion?: string) => {
  const r = parse(patch, appVersion)
  return 'problems' in r ? r.problems.join('\n') : ''
}
const ok = (patch: Record<string, unknown> = {}) => {
  const r = parse(patch)
  if ('problems' in r) throw new Error(r.problems.join('\n'))
  return r.manifest
}
const withViews = (views: unknown[]) => ({ contributes: { ...base.contributes, views, actions: [] } })

describe('plugin manifest', () => {
  it('reads the spec example, adding ai-tools for contributed tools', () => {
    const m = ok()
    expect(m.id).toBe('example.migration-history')
    expect(m.permissions).toEqual(['read', 'ai-tools'])
    expect(m.contributes.views[0]!.when!.tables![0]!.columns).toHaveLength(5)
    expect(m.contributes.tools).toEqual({ entry: 'tools.js', prefix: 'migrations' })
    expect(localizedManifest(m, 'cs').name).toBe('Historie migrací')
    expect(localizedManifest(m, 'cs').contributes.views[0]!.title).toBe('Historie migrací')
    expect(localizedManifest(m, 'de').name).toBe('Migration history')
  })

  it('refuses what is not JSON, too large or not an object', () => {
    expect(parsePluginManifest('{')).toHaveProperty('problems')
    expect(parsePluginManifest('[]')).toHaveProperty('problems')
    expect(parsePluginManifest(`{"name":"${'x'.repeat(300 * 1024)}"}`)).toEqual({ problems: ['plugin.json is larger than 256 KB.'] })
  })

  it('checks the id as a name and as a host', () => {
    for (const id of ['example.log-viewer', 'hello', 'a1b', 'x.y.z9a']) expect(isPluginId(id)).toBe(true)
    for (const id of ['ab', 'Hello', '-abc', 'a..b', 'abc.', '.abc', 'a_b', 'a/b', '1.2.3', 'abc.123', 'abc.0x1f', 'xn--abc', 'a-.b', 'x'.repeat(65), 'a b']) expect(isPluginId(id), id).toBe(false)
    expect(problems({ id: '../evil' })).toMatch(/"id" must be/)
  })

  it('refuses a missing name, a bad version, a newer API and a newer app', () => {
    expect(problems({ name: '' })).toMatch(/"name" is missing/)
    expect(problems({ name: '\u202e\u0000' })).toMatch(/"name" is missing/)
    expect(problems({ version: '1.0' })).toMatch(/"version" must be/)
    expect(problems({ apiVersion: 1 })).toMatch(/needs a newer DB Mastermind \(plugin API 1/)
    expect(problems({ apiVersion: 'x' })).toMatch(/"apiVersion" must be/)
    expect(problems({ minAppVersion: '9.0.0' })).toMatch(/needs a newer DB Mastermind \(9\.0\.0/)
    expect(problems({ minAppVersion: 'soon' })).toMatch(/"minAppVersion" must be/)
    expect(problems({}, '1.5.4')).toMatch(/1\.6\.0 or later/)
  })

  it('refuses unknown permissions and unknown fields everywhere', () => {
    expect(problems({ permissions: ['read', 'write'] })).toMatch(/Unknown permission "write"/)
    expect(problems({ permissions: 'read' })).toMatch(/"permissions" must be a list/)
    expect(problems({ extra: 1 })).toMatch(/unknown field "extra"/)
    expect(problems({ contributes: { ...base.contributes, panels: [] } })).toMatch(/unknown field "panels"/)
    expect(problems(withViews([{ ...base.contributes.views[0], when: { tabels: [] } }]))).toMatch(/unknown field "tabels"/)
    expect(problems(withViews([{ ...base.contributes.views[0], when: { tables: [{ columns: ['a'], nmae: 'x' }] } }]))).toMatch(/unknown field "nmae"/)
  })

  it('checks texts', () => {
    expect(problems({ description: 5 })).toMatch(/"description" must be text/)
    expect(problems({ homepage: 'javascript:alert(1)' })).toMatch(/"homepage" must be an http/)
    const m = ok({ name: 'A\u202eB\u0007 ' + 'x'.repeat(200), author: 'Me\nYou' })
    expect(m.name).toMatch(/^AB x+$/)
    expect(m.name.length).toBe(100)
    expect(m.author).toBe('MeYou')
  })

  it('checks views', () => {
    const v = base.contributes.views[0]!
    expect(problems(withViews([{ ...v, id: 'Bad Id' }]))).toMatch(/views\[0\]\.id must be/)
    expect(problems(withViews([{ ...v, title: '' }]))).toMatch(/views\[0\]\.title is missing/)
    expect(problems(withViews([{ ...v, entry: '../index.html' }]))).toMatch(/views\[0\]\.entry is a path with "\." or "\.\."/)
    expect(problems(withViews([{ ...v, entry: '/index.html' }]))).toMatch(/an absolute path/)
    expect(problems(withViews([{ ...v, entry: 'C:/x.html' }]))).toMatch(/colon/)
    expect(problems(withViews([{ ...v, entry: 'a\\b.html' }]))).toMatch(/backslash/)
    expect(problems(withViews([{ ...v, entry: '@dbm/sdk.html' }]))).toMatch(/@dbm/)
    expect(problems(withViews([{ ...v, entry: 'index.js' }]))).toMatch(/must be an \.html file/)
    expect(problems(withViews([{ ...v, entry: 'index.htm' }]))).toMatch(/views\[0\]\.entry must be an \.html file \(like "index\.html"\)/)
    expect(problems(withViews([{ ...v, entry: 'pages/Index.HTML' }]))).toBe('')
    expect(problems(withViews([{ ...v, scope: 'row' }]))).toMatch(/scope must be/)
    expect(problems(withViews([v, v]))).toMatch(/Two views are called "history"/)
    expect(problems(withViews(Array.from({ length: 33 }, (_, i) => ({ ...v, id: `v${i}` }))))).toMatch(/more than 32/)
    expect(problems({ contributes: { views: 'x' } })).toMatch(/must be a list/)
    expect(ok(withViews([{ ...v, icon: 'not an icon!' }])).contributes.views[0]!.icon).toBeUndefined()
  })

  it('checks actions', () => {
    const a = base.contributes.actions[0]!
    const with_ = (actions: unknown[]) => ({ contributes: { ...base.contributes, actions } })
    expect(problems(with_([{ ...a, on: 'cell' }]))).toMatch(/on must be/)
    expect(problems(with_([{ ...a, view: 'other' }]))).toMatch(/view must name a view/)
    expect(problems(with_([a, a]))).toMatch(/Two actions/)
  })

  it('checks tools', () => {
    const tools = (t: unknown) => ({ contributes: { ...base.contributes, tools: t } })
    expect(problems(tools({ entry: 'tools.js', prefix: 'X' }))).toMatch(/tools\.prefix must be/)
    expect(problems(tools({ entry: 'tools.js', prefix: 'a' }))).toMatch(/tools\.prefix must be/)
    expect(problems(tools({ entry: 'tools.ts', prefix: 'ab' }))).toMatch(/must be a \.js file/)
    expect(problems(tools({ prefix: 'ab' }))).toMatch(/tools\.entry is missing/)
  })

  it('checks `when`', () => {
    const v = base.contributes.views[0]!
    const when = (w: unknown) => problems(withViews([{ ...v, when: w }]))
    expect(when({ drivers: ['postgres', 'oracle9'] })).toMatch(/unknown "oracle9"/)
    expect(when({ drivers: 'postgres' })).toMatch(/must be a list of names/)
    expect(when({ tables: [{ columns: [1] }] })).toMatch(/columns must be a list of column names/)
    expect(when({ tables: [{ columns: [] }] })).toMatch(/needs "columns" or a "name"/)
    expect(when({ tables: [{ columns: ['a'], name: 'x'.repeat(200) }] })).toMatch(/at most 128/)
    expect(when({ tables: {} })).toMatch(/must be a list of table shapes/)
    expect(when([])).toMatch(/must be an object/)
  })

  it('checks locales', () => {
    expect(problems({ locales: { cs: { 'views.nope.title': 'x' } } })).toMatch(/unknown key "views\.nope\.title"/)
    expect(problems({ locales: { 'not a lang': {} } })).toMatch(/not a language code/)
    expect(problems({ locales: { cs: { name: 5 } } })).toMatch(/must be text/)
  })

  it('package paths', () => {
    expect(packagePathProblem('a/b/c.js')).toBeUndefined()
    for (const [p, why] of [
      ['', /empty/],
      ['a//b', /empty part/],
      ['./a', /"\."/],
      ['a/../b', /"\."/],
      ['a/\u0001', /control/],
      ['CON.txt', /reserves/],
      ['a/b.', /ending in a dot/],
      ['a/b?', /</],
      ['@DBM/sdk.js', /@dbm/],
    ] as const) expect(packagePathProblem(p), p).toMatch(why)
  })

  it('orders versions', () => {
    expect(compareVersions('1.0.0', '1.0.1')).toBeLessThan(0)
    expect(compareVersions('1.10.0', '1.9.9')).toBeGreaterThan(0)
    expect(compareVersions('1.0.0-beta.2', '1.0.0')).toBeLessThan(0)
    expect(compareVersions('1.0.0-beta.10', '1.0.0-beta.2')).toBeGreaterThan(0)
    expect(compareVersions('1.0.0+a', '1.0.0+b')).toBe(0)
  })

  it('semantic versions: numeric pre-release identifiers without leading zeros; build metadata as it is', () => {
    for (const v of ['1.0.0', '1.0.0-0', '1.0.0-beta.1', '1.0.0-beta.10', '1.0.0-0a', '1.0.0-01a', '1.0.0-rc-1', '1.0.0-x.7.z.92', '1.0.0+001', '1.0.0-beta+exp.sha.5114f85', '1.0.0-alpha.0']) expect(isSemver(v), v).toBe(true)
    for (const v of ['1.0.0-beta.01', '1.0.0-01', '1.0.0-00', '1.0.0-alpha.00.1', '01.0.0', '1.0', '1.0.0-', '1.0.0-beta..1', '1.0.0+']) expect(isSemver(v), v).toBe(false)
    const base = { id: 'example.v', name: 'V', apiVersion: 0, contributes: { views: [] } }
    expect(parsePluginManifest(JSON.stringify({ ...base, version: '1.0.0-beta.01' }))).toMatchObject({ problems: [expect.stringMatching(/version/)] })
    expect(parsePluginManifest(JSON.stringify({ ...base, version: '1.0.0', minAppVersion: '1.6.0-rc.01' }))).toMatchObject({ problems: [expect.stringMatching(/minAppVersion/)] })
  })
})

describe('plugin `when`', () => {
  const tables = [
    { schema: 'public', name: 'flyway_schema_history', columns: ['installed_rank', 'version', 'script', 'installed_on', 'success'].map((name) => ({ name })) },
    { schema: 'app', name: 'AuditLog', columns: [{ name: 'ID' }, { name: 'Message' }] },
    { name: 'orders', columns: [{ name: 'id' }] },
  ]

  it('globs, case-insensitively and linearly', () => {
    expect(globMatches('*log', 'AuditLog')).toBe(true)
    expect(globMatches('flyway_*', 'flyway_schema_history')).toBe(true)
    expect(globMatches('a?c', 'abc')).toBe(true)
    expect(globMatches('a?c', 'abbc')).toBe(false)
    expect(globMatches('*', '')).toBe(true)
    expect(globMatches('a*b*c', 'aXbYc')).toBe(true)
    expect(globMatches('a*', '*')).toBe(false)
    const started = Date.now()
    expect(globMatches(`${'*a'.repeat(60)}b`, 'a'.repeat(128))).toBe(false)
    expect(Date.now() - started).toBeLessThan(100)
  })

  it('matches drivers, products and table shapes', () => {
    expect(matchWhen(undefined, { driver: 'postgres' }).holds).toBe(true)
    expect(matchWhen({ drivers: ['mysql'] }, { driver: 'postgres', tables }).holds).toBe(false)
    expect(matchWhen({ products: ['CockroachDB'] }, { driver: 'postgres', product: 'PostgreSQL', tables }).holds).toBe(false)
    expect(matchWhen({ products: ['cockroachdb'] }, { driver: 'postgres', product: 'CockroachDB', tables }).holds).toBe(true)
    expect(matchWhen({ products: ['CockroachDB'] }, { driver: 'postgres' }).holds).toBe(false)
    expect(matchWhen({ tables: [{ columns: ['VERSION', 'script'] }] }, { driver: 'postgres', tables })).toEqual({ holds: true, tables: [{ schema: 'public', name: 'flyway_schema_history' }] })
    expect(matchWhen({ tables: [{ columns: ['message'], name: '*log', schema: 'APP' }] }, { driver: 'mssql', tables }).tables).toEqual([{ schema: 'app', name: 'AuditLog' }])
    expect(matchWhen({ tables: [{ columns: ['message'], schema: 'public' }] }, { driver: 'mssql', tables }).holds).toBe(false)
    expect(matchWhen({ tables: [{ columns: [], name: 'orders' }] }, { driver: 'sqlite', tables }).tables).toEqual([{ name: 'orders' }])
    expect(matchWhen({ tables: [{ columns: ['id'] }] }, { driver: 'sqlite' }).holds).toBe(false)
    expect(tableMatchesWhen({ tables: [{ columns: ['id'] }] }, { driver: 'sqlite' }, tables[2]!)).toBe(true)
    expect(tableMatchesWhen({ tables: [{ columns: ['message'] }] }, { driver: 'sqlite' }, tables[2]!)).toBe(false)
    expect(tableMatchesWhen({ drivers: ['sqlite'] }, { driver: 'sqlite' }, tables[1]!)).toBe(true)
  })

  it('without connecting: only the driver (and a known product) can say no', () => {
    expect(whenMayHold({ drivers: ['postgres'], tables: [{ columns: ['x'] }] }, { driver: 'postgres' })).toBe(true)
    expect(whenMayHold({ drivers: ['mysql'] }, { driver: 'postgres' })).toBe(false)
    expect(whenMayHold({ products: ['CockroachDB'] }, { driver: 'postgres' })).toBe(true)
    expect(whenMayHold({ products: ['CockroachDB'] }, { driver: 'postgres', product: 'PostgreSQL' })).toBe(false)
  })

  it("tools: their own `when`, else the views' union, else always", () => {
    const m = (views: unknown[], tools: unknown) => ({ id: 'a.b', name: 'x', version: '1.0.0', apiVersion: 0, permissions: [], locales: {}, contributes: { views, actions: [], tools } }) as unknown as PluginManifest
    expect(toolsWhen(m([], { entry: 't.js', prefix: 'ab' }))).toEqual([])
    expect(toolsWhen(m([{ when: { drivers: ['mysql'] } }, { when: { drivers: ['postgres'] } }], { entry: 't.js', prefix: 'ab' }))).toHaveLength(2)
    expect(toolsWhen(m([{ when: { drivers: ['mysql'] } }, {}], { entry: 't.js', prefix: 'ab' }))).toEqual([])
    expect(toolsWhen(m([{ when: { drivers: ['mysql'] } }], { entry: 't.js', prefix: 'ab', when: { drivers: ['duckdb'] } }))).toEqual([{ drivers: ['duckdb'] }])
    const union = m([{ when: { drivers: ['mysql'] } }, { when: { tables: [{ columns: ['message'] }] } }], { entry: 't.js', prefix: 'ab' })
    expect(matchToolsWhen(union, { driver: 'mysql' }).holds).toBe(true)
    expect(matchToolsWhen(union, { driver: 'mssql', tables }).tables).toEqual([{ schema: 'app', name: 'AuditLog' }])
    expect(matchToolsWhen(union, { driver: 'mssql', tables: [] }).holds).toBe(false)
  })
})
