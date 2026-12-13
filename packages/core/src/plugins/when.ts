import type { DriverId, SchemaSnapshot } from '../types.js'
import type { PluginManifest, PluginTableShape, PluginWhen } from './manifest.js'

/** What `when` is matched against: the connection's driver, its product once connected, its tables once read. */
export interface WhenFacts {
  driver: DriverId
  product?: string
  tables?: { schema?: string; name: string; columns: { name: string }[] }[]
}

export interface MatchedTable {
  schema?: string
  name: string
}

/**
 * `*` and `?` globs, case-insensitive, matched without a regular expression: a pattern with many stars stays linear
 * enough (the classic two-pointer walk) whatever a manifest holds.
 */
export function globMatches(pattern: string, text: string): boolean {
  const p = pattern.toLowerCase()
  const s = text.toLowerCase()
  let pi = 0
  let si = 0
  let star = -1
  let mark = 0
  while (si < s.length) {
    if (pi < p.length && p[pi] === '*') {
      star = pi++
      mark = si
    } else if (pi < p.length && (p[pi] === '?' || p[pi] === s[si])) {
      pi++
      si++
    } else if (star !== -1) {
      pi = star + 1
      si = ++mark
    } else return false
  }
  while (pi < p.length && p[pi] === '*') pi++
  return pi === p.length
}

function shapeMatches(shape: PluginTableShape, table: NonNullable<WhenFacts['tables']>[number]): boolean {
  if (shape.name !== undefined && !globMatches(shape.name, table.name)) return false
  if (shape.schema !== undefined && !globMatches(shape.schema, table.schema ?? '')) return false
  const have = new Set(table.columns.map((c) => c.name.toLowerCase()))
  return shape.columns.every((c) => have.has(c.toLowerCase()))
}

/** Whether `when` holds, and the tables that made it hold (all of them, in the schema's order). */
export function matchWhen(when: PluginWhen | undefined, facts: WhenFacts): { holds: boolean; tables: MatchedTable[] } {
  if (!when) return { holds: true, tables: [] }
  if (when.drivers && !when.drivers.includes(facts.driver)) return { holds: false, tables: [] }
  if (when.products) {
    const product = facts.product?.toLowerCase()
    if (!product || !when.products.some((p) => p.toLowerCase() === product)) return { holds: false, tables: [] }
  }
  if (!when.tables) return { holds: true, tables: [] }
  const tables = (facts.tables ?? []).filter((t) => when.tables!.some((s) => shapeMatches(s, t))).map((t) => ({ ...(t.schema !== undefined ? { schema: t.schema } : {}), name: t.name }))
  return { holds: tables.length > 0, tables }
}

/** Whether a table holds for `when` (a table view's entry, a row action on that table). */
export function tableMatchesWhen(when: PluginWhen | undefined, facts: Omit<WhenFacts, 'tables'>, table: NonNullable<WhenFacts['tables']>[number]): boolean {
  if (!when) return true
  const { holds } = matchWhen({ ...when, tables: when.tables ?? [{ columns: [], name: '*' }] }, { ...facts, tables: [table] })
  return holds
}

/**
 * What is known without connecting: the driver (and the product, when the connection was open once). False only when
 * `when` surely fails; the tables are checked when a tool is called.
 */
export function whenMayHold(when: PluginWhen | undefined, facts: { driver: DriverId; product?: string }): boolean {
  if (!when) return true
  if (when.drivers && !when.drivers.includes(facts.driver)) return false
  if (when.products && facts.product && !when.products.some((p) => p.toLowerCase() === facts.product!.toLowerCase())) return false
  return true
}

/** The facts of a schema snapshot. */
export function whenFacts(driver: DriverId, product: string | undefined, snapshot: Pick<SchemaSnapshot, 'tables'> | undefined): WhenFacts {
  return { driver, ...(product ? { product } : {}), ...(snapshot ? { tables: snapshot.tables } : {}) }
}

/**
 * The conditions of a plugin's AI tools: their own `when`, else any of the views' (the union), else always. An empty
 * list means always.
 */
export function toolsWhen(m: PluginManifest): PluginWhen[] {
  const tools = m.contributes.tools
  if (!tools) return []
  if (tools.when) return [tools.when]
  const views = m.contributes.views
  if (!views.length || views.some((v) => !v.when)) return []
  return views.map((v) => v.when!)
}

/** `toolsWhen` against the facts: holds when the list is empty or any of them holds. */
export function matchToolsWhen(m: PluginManifest, facts: WhenFacts): { holds: boolean; tables: MatchedTable[] } {
  const list = toolsWhen(m)
  if (!list.length) return { holds: true, tables: [] }
  const tables: MatchedTable[] = []
  let holds = false
  for (const w of list) {
    const r = matchWhen(w, facts)
    if (r.holds) {
      holds = true
      for (const t of r.tables) if (!tables.some((x) => x.name === t.name && x.schema === t.schema)) tables.push(t)
    }
  }
  return { holds, tables }
}
