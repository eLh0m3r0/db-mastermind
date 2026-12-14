// The assistant's tools: a classic script run in the app's sandbox (no I/O but `ctx.db`), bundled as one IIFE.
import type { DbmToolContext, DbmToolDefinition } from '/@dbm/sdk.js'
import { entries, historySql, historyTables } from './kinds.ts'

declare const dbm: { tools: { register(tool: DbmToolDefinition): void } }

dbm.tools.register({
  name: 'list',
  description: 'Lists the migration history tables of the connection (Flyway, EF Core, Rails, Django, Liquibase, Alembic, Knex, Prisma) with how many migrations each holds, the newest and how many failed.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  async run(_input: Record<string, unknown>, ctx: DbmToolContext) {
    const found = historyTables(await ctx.db.schema(), ctx.matches)
    const out = []
    for (const { table, kind } of found) {
      const list = entries(kind, await ctx.db.query(historySql(kind, table, ctx.connection.driver), { maxRows: 5000 }))
      out.push({ table: table.schema ? `${table.schema}.${table.name}` : table.name, tool: kind.label, migrations: list.length, newest: list[0]?.version ?? null, failed: list.filter((e) => e.status === 'failed').length })
    }
    return out.length ? out : 'This connection has no migration history table.'
  },
})

dbm.tools.register({
  name: 'history',
  description: 'The migrations recorded in one history table, newest first: version, description, when it was applied, status.',
  inputSchema: {
    type: 'object',
    properties: {
      table: { type: 'string', description: 'The table (name or schema.name); the first history table when left out.' },
      limit: { type: 'number', description: 'At most this many (default 50, at most 500).' },
    },
    additionalProperties: false,
  },
  async run(input: Record<string, unknown>, ctx: DbmToolContext) {
    const found = historyTables(await ctx.db.schema(), ctx.matches)
    const wanted = typeof input.table === 'string' ? input.table.toLowerCase() : undefined
    const hit = wanted ? found.find(({ table }) => table.name.toLowerCase() === wanted || `${table.schema ?? ''}.${table.name}`.toLowerCase() === wanted) : found[0]
    if (!hit) return wanted ? `No migration history table is called ${input.table}.` : 'This connection has no migration history table.'
    const limit = Math.max(1, Math.min(Math.floor(Number(input.limit) || 50), 500))
    const result = await ctx.db.query(historySql(hit.kind, hit.table, ctx.connection.driver), { maxRows: limit })
    return { table: hit.table.name, tool: hit.kind.label, migrations: entries(hit.kind, result), more: result.truncated }
  },
})
