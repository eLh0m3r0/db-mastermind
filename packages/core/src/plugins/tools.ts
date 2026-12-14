import { createHash } from 'node:crypto'
import { modelError, type DbTool, type JsonSchema, type ToolContext } from '../ai-tools.js'
import { describeError } from '../engine.js'
import { splitStatements } from '../sql-split.js'
import { cleanName, cleanText } from '../untrusted.js'
import type { DriverId } from '../types.js'
import { ReadOnlyViolationError } from '../driver.js'
import { connectionFailure, pluginConnectionInfo, pluginParams, pluginResult, pluginSchema, boundedNumber, PluginCallError, storageKey } from './api.js'
import type { PluginManifest } from './manifest.js'
import { callSandboxTool, listSandboxTools, TOOL_LIMITS, type SandboxLimits, type SandboxToolDefinition } from './sandbox.js'
import { sharedGet } from './shared-store.js'
import { matchToolsWhen, toolsWhen, whenMayHold, whenFacts } from './when.js'

/**
 * A plugin's AI tools as DbTools (docs/specs/plugins.md, "AI tools"): listed for a connection when the plugin's tools
 * `when` may hold there, each call run in a fresh sandbox whose only way to the database is the tool context's guarded
 * view (`ToolContext.db`): one read per query, refused by "schema only" connections, every statement reported to
 * `onExecuted`.
 */

export interface PluginToolSource {
  manifest: PluginManifest
  /** The text of `contributes.tools.entry`, read from the plugin's folder. */
  code: string
}

export interface PluginToolsOptions {
  /** Names already taken: the built-in tools, the knowledge base's tools. */
  reserved: string[]
  /** The connection the list is for, as far as it is known without connecting. Without it every plugin's tools are listed. */
  connection?: { driver: DriverId; product?: string }
  /** The app's language, which a tool is told. */
  language?: string
  limits?: Partial<SandboxLimits>
}

const NAME = /^[a-z][a-z0-9_]{0,38}$/
const SCHEMA_LIMIT = 16 * 1024

/** Tool lists by the hash of the code that made them: reading them runs the plugin's code once, with no database. */
const listed = new Map<string, Promise<SandboxToolDefinition[]>>()

function listFor(source: PluginToolSource, limits?: Partial<SandboxLimits>): Promise<SandboxToolDefinition[]> {
  const key = createHash('sha256').update(source.manifest.id).update('\0').update(source.code).digest('hex')
  let list = listed.get(key)
  if (!list) {
    list = listSandboxTools(source.code, source.manifest.contributes.tools!.entry, limits)
    listed.set(key, list)
    // A failed list is tried again next time (a fixed file has another hash anyway).
    list.catch(() => listed.delete(key))
    if (listed.size > 200) listed.delete(listed.keys().next().value!)
  }
  return list
}

function inputSchemaOf(raw: unknown): JsonSchema | string {
  if (raw === undefined || raw === null) return { type: 'object', properties: {}, additionalProperties: false }
  if (typeof raw !== 'object' || Array.isArray(raw)) return 'inputSchema must be a JSON schema object'
  const o = raw as Record<string, unknown>
  if (o.type !== 'object') return 'inputSchema must have type "object"'
  if (o.properties !== undefined && (typeof o.properties !== 'object' || o.properties === null || Array.isArray(o.properties))) return 'inputSchema.properties must be an object'
  if (o.required !== undefined && (!Array.isArray(o.required) || o.required.some((r) => typeof r !== 'string'))) return 'inputSchema.required must be a list of names'
  if (JSON.stringify(raw).length > SCHEMA_LIMIT) return `inputSchema is larger than ${SCHEMA_LIMIT / 1024} KB`
  return { ...(o as unknown as JsonSchema), properties: (o.properties ?? {}) as JsonSchema['properties'] }
}

/**
 * The tools of these plugins for one connection. A tool whose name is taken (a built-in one, a knowledge base tool,
 * another plugin's) is dropped with a warning, as are tools that don't describe themselves properly.
 */
export async function pluginTools(plugins: PluginToolSource[], options: PluginToolsOptions): Promise<{ tools: DbTool[]; warnings: string[] }> {
  const tools: DbTool[] = []
  const warnings: string[] = []
  const taken = new Set(options.reserved)
  for (const source of plugins) {
    const m = source.manifest
    const contribution = m.contributes.tools
    if (!contribution) continue
    if (options.connection && !toolsWhen(m).some((w) => whenMayHold(w, options.connection!)) && toolsWhen(m).length) continue
    let defs: SandboxToolDefinition[]
    try {
      defs = await listFor(source, options.limits)
    } catch (err) {
      warnings.push(`${m.name}: its tools could not be read (${(err as Error).message}).`)
      continue
    }
    const own = new Set<string>()
    for (const def of defs.slice(0, 64)) {
      const short = typeof def?.name === 'string' ? def.name : ''
      if (!NAME.test(short)) {
        warnings.push(`${m.name}: a tool name must be lower case letters, digits or _ (got ${JSON.stringify(short).slice(0, 50)}).`)
        continue
      }
      const name = `${contribution.prefix}_${short}`
      const description = typeof def.description === 'string' ? cleanText(def.description, 2000).trim() : ''
      if (!description) {
        warnings.push(`${m.name}: the tool ${name} has no description.`)
        continue
      }
      const schema = inputSchemaOf(def.inputSchema)
      if (typeof schema === 'string') {
        warnings.push(`${m.name}: the tool ${name}: ${schema}.`)
        continue
      }
      if (own.has(name)) {
        warnings.push(`${m.name}: the tool ${name} is registered twice.`)
        continue
      }
      own.add(name)
      if (taken.has(name)) {
        warnings.push(`${m.name}: the tool ${name} was left out: the name is already used.`)
        continue
      }
      taken.add(name)
      tools.push(pluginTool(source, short, name, `${description} (tool of the plugin ${cleanName(m.name, 100)})`, schema, options))
    }
  }
  return { tools, warnings }
}

function pluginTool(source: PluginToolSource, short: string, name: string, description: string, inputSchema: JsonSchema, options: PluginToolsOptions): DbTool {
  const m = source.manifest
  return {
    name,
    description,
    inputSchema,
    readOnly: true,
    async run(ctx: ToolContext, input: Record<string, unknown>): Promise<string> {
      const config = ctx.db.config(ctx.connectionId)
      const info = ctx.db.serverInfo(ctx.connectionId)
      const list = toolsWhen(m)
      if (list.length && !list.some((w) => whenMayHold(w, { driver: config.driver, product: info?.product }))) {
        return `The plugin "${m.name}" is not made for this connection (${info?.product ?? config.driver}): don't use ${name} here.`
      }
      let matches: { schema?: string; name: string }[] = []
      try {
        const snapshot = await ctx.db.schema(ctx.connectionId)
        const r = matchToolsWhen(m, whenFacts(config.driver, info?.product, snapshot))
        if (!r.holds) return `This connection has none of the tables the plugin "${m.name}" is made for, so ${name} can't be used here. Answer with the other tools.`
        matches = r.tables
      } catch (err) {
        return modelError(ctx, describeError(err))
      }
      const limits = { ...TOOL_LIMITS, ...options.limits }
      const controller = new AbortController()
      const giveUp = () => controller.abort()
      ctx.signal?.addEventListener('abort', giveUp, { once: true })
      if (ctx.signal?.aborted) giveUp()
      let statements = 0
      const host = {
        async query(sql: string, raw: unknown) {
          const o = (raw ?? {}) as Record<string, unknown>
          if (typeof o !== 'object' || Array.isArray(o)) throw new Error('query options must be an object')
          for (const k of Object.keys(o)) if (k !== 'params' && k !== 'maxRows') throw new Error(`Unknown query option ${k}`)
          if (++statements > limits.statements) throw new Error(`A tool may run at most ${limits.statements} statements per call.`)
          if (!ctx.allowData) throw new Error('Refused: the user only shares the schema with the assistant, not table contents.')
          let maxRows: number
          let params: Record<string, string | null>
          try {
            maxRows = boundedNumber(o.maxRows, 'maxRows', Math.min(1000, limits.rowsPerStatement), 1, limits.rowsPerStatement)
            params = pluginParams(o.params)
          } catch (err) {
            throw new Error((err as Error).message)
          }
          if (splitStatements(sql, config.driver).filter((s) => s.text).length !== 1) throw new Error('Refused: one statement per query.')
          let outcomes: Awaited<ReturnType<typeof ctx.db.read>>
          try {
            outcomes = await ctx.db.read(ctx.connectionId, sql, { maxRows, parameterValues: params, signal: controller.signal })
          } catch (err) {
            throw new Error(toolFailure(ctx, err))
          }
          for (const outcome of outcomes) ctx.onExecuted?.(outcome)
          const failed = outcomes.find((x) => x.error)
          // (The tool sees the database's message; `ERROR: ` is added once, when an error leaves the tool.)
          if (failed?.error) throw new Error(connectionFailure(failed.error) ?? modelError(ctx, failed.error).replace(/^ERROR: /, ''))
          const result = outcomes[0]?.results?.find((r) => r.fields.length) ?? outcomes[0]?.results?.[0]
          if (!result) return { columns: [], rows: [], truncated: false, durationMs: outcomes[0]?.durationMs ?? 0 }
          return pluginResult(result, maxRows)
        },
        async schema(raw: unknown) {
          const o = (raw ?? {}) as Record<string, unknown>
          // A tool reads what the app knows of the schema; it can't ask for a fresh read (the user's explorer does).
          if (Object.keys(o).length) throw new Error('db.schema() in a tool takes no options.')
          try {
            return pluginSchema(await ctx.db.schema(ctx.connectionId))
          } catch (err) {
            throw new Error(toolFailure(ctx, err))
          }
        },
        async sharedGet(key: string) {
          if (!ctx.knowledge) return undefined
          try {
            return await sharedGet(ctx.knowledge, m.id, storageKey(key))
          } catch (err) {
            throw new Error(err instanceof PluginCallError ? err.message : 'The shared value could not be read.')
          }
        },
      }
      try {
        return await callSandboxTool({
          code: source.code,
          filename: m.contributes.tools!.entry,
          name: short,
          input,
          context: { connection: pluginConnectionInfo(config, info), matches, language: options.language ?? 'en' },
          host,
          limits,
          signal: controller.signal,
        })
      } catch (err) {
        return `ERROR: ${(err as Error).message}`
      } finally {
        // A call that ended (an answer, a limit, the deadline, the user stopping it) stops its statement too.
        controller.abort()
        ctx.signal?.removeEventListener('abort', giveUp)
      }
    },
  }
}

/**
 * A failure that reaches a tool's code: the guard's refusals and the database's own errors as the model would see
 * them, a connection failure as a fixed sentence (never the host, user, port or a path), anything else as one line.
 */
function toolFailure(ctx: ToolContext, err: unknown): string {
  const failure = connectionFailure(err)
  if (failure) return failure
  if (err instanceof ReadOnlyViolationError || err instanceof PluginCallError) return err.message
  if ((err as { name?: string })?.name === 'AbortError' || ctx.signal?.aborted) return 'Cancelled.'
  return 'The query could not be run.'
}
