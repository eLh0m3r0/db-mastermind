import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import {
  buildSystemPrompt,
  connectionProposal,
  type ConnectionProposal,
  DB_TOOLS,
  describeError,
  KnowledgeBase,
  loadSqlTools,
  pluginTools,
  type PluginToolSource,
  schemaOverview,
  type DbTool,
  type ConnectionConfig,
  type DatabaseService,
  type StatementOutcome,
  type ToolContext,
  agentDatabase,
} from '@dbmastermind/core'

export interface McpServerOptions {
  db: DatabaseService
  connections: ConnectionConfig[]
  /** Allow INSERT/UPDATE/DELETE/DDL from agents (read-only connections stay read-only). */
  allowWrites?: boolean
  /** Allow agents to create knowledge base files. */
  allowKnowledgeWrites?: boolean
  /** Hide table contents (query results, samples) from agents. */
  schemaOnly?: boolean
  version?: string
  /** Called for every statement an agent ran (audit log). */
  onExecuted?: (connectionId: string, outcome: StatementOutcome) => void
  /**
   * Asks the user before a write on connections whose AI access is "write" (the app's own assistant, which can show
   * a confirmation). External agents can't be asked, so without this they need agentWrites.
   */
  confirmWrite?: (sql: string) => Promise<boolean>
  /** Session for writes confirmed through `confirmWrite` (see ToolContext.writeSession). */
  writeSession?: string
  /**
   * Runs before a database tool; a returned message is the tool's answer instead (the app's assistant asks the user
   * before saving a knowledge base file or, when set so, before a read query).
   */
  beforeTool?: (name: string, args: Record<string, unknown>) => Promise<string | undefined>
  /**
   * Hands a connection an agent proposes to the app, which shows it to the user to review (the desktop app only).
   * Without it there is no propose_connection tool.
   */
  proposeConnection?: (proposal: ConnectionProposal) => Promise<void>
  /** Completes a connection before it is opened (the desktop app: a password from the user's password command). */
  prepareConnection?: (config: ConnectionConfig) => Promise<ConnectionConfig>
  /**
   * Plugins whose AI tools agents get (docs/specs/plugins.md): enabled and allowed ones only. A function is asked on
   * every request, so a plugin turned off in the app is gone at the next call.
   */
  plugins?: PluginToolSource[] | (() => PluginToolSource[])
  /** The language plugin tools are told (the app's). */
  language?: string
}

const INSTRUCTIONS = `DB Mastermind gives you safe access to the user's databases.
Start with list_connections, then list_tables / search_schema / describe_table to learn the schema before writing SQL.
The knowledge base (search_knowledge, read_knowledge) holds the team's notes on what tables mean and how they relate: check it for business questions.
run_query is read-only unless the user enabled writes. Always limit exploratory queries.`

export function createMcpServer(options: McpServerOptions): Server {
  const { db, connections } = options
  const server = new Server(
    { name: 'dbmastermind', version: options.version ?? '0.1.0' },
    { capabilities: { tools: {}, resources: {}, prompts: {} }, instructions: INSTRUCTIONS },
  )
  const single = connections.length === 1
  /** A connection that carries AI permissions is served only when they allow agents. */
  const shared = (c: ConnectionConfig) => !c.ai || (c.ai.access !== 'off' && c.ai.agents !== false)

  const findConnection = (ref: unknown): ConnectionConfig => {
    const key = String(ref ?? '').trim().toLowerCase()
    const found = (ref === undefined || ref === '') && single ? connections[0] : connections.find((c) => c.id.toLowerCase() === key || c.name.toLowerCase() === key)
    if (!found) {
      throw new Error(
        `Unknown connection "${String(ref ?? '')}". Available: ${connections.filter(shared).map((c) => c.name).join(', ') || 'none'}`,
      )
    }
    // Whoever built the list should have left it out; a connection whose own permissions say no is not served anyway.
    if (!shared(found)) throw new Error(`"${found.name}" is not shared with AI agents (its AI permissions), so this was not run.`)
    return found
  }

  const contextFor = async (config: ConnectionConfig): Promise<ToolContext> => {
    if (!db.isOpen(config.id)) await db.connect(options.prepareConnection ? await options.prepareConnection(config) : config)
    // A connection's own permissions (set in the app) win over the server-wide flags.
    const allowData = !options.schemaOnly && (!config.ai || config.ai.access === 'read' || config.ai.access === 'write')
    return {
      // The tools' only way to the database: the guarded view (agent-db.ts).
      db: agentDatabase(db, { allowData }),
      connectionId: config.id,
      knowledge: config.knowledgeBasePath ? new KnowledgeBase(config.knowledgeBasePath) : undefined,
      allowData,
      allowKnowledgeWrites: config.ai ? config.ai.knowledgeWrites === true : options.allowKnowledgeWrites,
      confirmWrite:
        options.confirmWrite && config.ai?.access === 'write'
          ? options.confirmWrite
          : (config.ai ? config.ai.agentWrites === true && config.ai.access === 'write' : options.allowWrites)
            ? async () => true
            : undefined,
      maxRows: 100,
      onExecuted: options.onExecuted ? (o) => options.onExecuted!(config.id, o) : undefined,
      writeSession: options.confirmWrite && config.ai?.access === 'write' ? options.writeSession : undefined,
    }
  }

  const connectionProperty = {
    type: 'string',
    description: single ? 'Optional, there is only one connection' : `Connection name: ${connections.map((c) => c.name).join(', ')}`,
  }

  const reserved = ['list_connections', ...DB_TOOLS.map((t) => t.name)]
  /** Team tools (knowledge base tools/*.sql) by name, with the connections that define them. */
  const teamTools = async () => {
    const byName = new Map<string, { tool: DbTool; connections: string[] }>()
    for (const c of connections) {
      if (!c.knowledgeBasePath) continue
      const { tools } = await loadSqlTools(new KnowledgeBase(c.knowledgeBasePath), reserved)
      for (const t of tools) {
        const entry = byName.get(t.name) ?? { tool: t, connections: [] }
        entry.connections.push(c.name)
        byName.set(t.name, entry)
      }
    }
    return byName
  }

  const pluginSources = () => (typeof options.plugins === 'function' ? options.plugins() : (options.plugins ?? []))
  /** A connection's plugin tools: names taken by the built-in tools and its knowledge base's tools stay theirs. */
  const pluginToolsOf = async (c: ConnectionConfig, team: DbTool[]) => {
    const sources = pluginSources()
    if (!sources.length) return []
    const extra = options.proposeConnection ? ['propose_connection'] : []
    const { tools } = await pluginTools(sources, { reserved: [...reserved, ...extra, ...team.map((t) => t.name)], connection: { driver: c.driver, product: db.serverInfo(c.id)?.product }, language: options.language })
    return tools
  }
  /** Plugin tools by name, with the connections they are listed for. */
  const allPluginTools = async (teamNames: Set<string>) => {
    const byName = new Map<string, { tool: DbTool; connections: string[] }>()
    if (!pluginSources().length) return byName
    for (const c of connections) {
      const team = c.knowledgeBasePath ? (await loadSqlTools(new KnowledgeBase(c.knowledgeBasePath), reserved)).tools : []
      for (const t of await pluginToolsOf(c, team)) {
        // (One list for every connection: a name a knowledge base's tool has elsewhere stays that tool's.)
        if (teamNames.has(t.name)) continue
        const entry = byName.get(t.name) ?? { tool: t, connections: [] }
        entry.connections.push(c.name)
        byName.set(t.name, entry)
      }
    }
    return byName
  }

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const team = await teamTools()
    const plugin = await allPluginTools(new Set(team.keys()))
    return {
      tools: [
        ...[...plugin.values()].map(({ tool, connections: names }) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: {
            ...tool.inputSchema,
            properties: { connection: { type: 'string', description: `Connection: ${names.join(', ')}` }, ...tool.inputSchema.properties },
            required: single ? tool.inputSchema.required : ['connection', ...(tool.inputSchema.required ?? [])],
          },
          annotations: { readOnlyHint: true },
        })),
        ...[...team.values()].map(({ tool, connections: names }) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: {
            ...tool.inputSchema,
            properties: { connection: { type: 'string', description: `Connection: ${names.join(', ')}` }, ...tool.inputSchema.properties },
            required: single ? tool.inputSchema.required : ['connection', ...(tool.inputSchema.required ?? [])],
          },
          annotations: { readOnlyHint: true },
        })),
        {
          name: 'list_connections',
          description: 'List the databases available through DB Mastermind.',
          inputSchema: { type: 'object' as const, properties: {} },
          annotations: { readOnlyHint: true },
        },
        ...(options.proposeConnection
          ? [
              {
                name: 'propose_connection',
                description:
                  'Propose a new database connection to the user. DB Mastermind shows it to them; they review it, type the password themselves and save it (nothing is saved or connected before that). Never include a password: one in a URL is dropped. Give a url, or driver with host, port, database and user.',
                inputSchema: {
                  type: 'object' as const,
                  properties: {
                    name: { type: 'string', description: 'A short name for the connection, e.g. "Shop (staging)"' },
                    url: { type: 'string', description: 'postgres://user@host:5432/db, mysql://…, sqlserver://…, JDBC strings' },
                    driver: { type: 'string', enum: ['postgres', 'mssql', 'mysql', 'mariadb', 'sqlite', 'oracle', 'duckdb', 'clickhouse', 'bigquery', 'trino'] },
                    host: { type: 'string' },
                    port: { type: 'number' },
                    database: { type: 'string' },
                    user: { type: 'string' },
                    filePath: { type: 'string', description: 'For SQLite and DuckDB files' },
                  },
                  additionalProperties: false,
                },
                annotations: { readOnlyHint: false, destructiveHint: false },
              },
            ]
          : []),
        ...DB_TOOLS.filter((t) => t.name !== 'write_knowledge' || options.allowKnowledgeWrites || connections.some((c) => c.ai?.knowledgeWrites)).map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: {
            ...t.inputSchema,
            properties: { connection: connectionProperty, ...t.inputSchema.properties },
            required: single ? t.inputSchema.required : ['connection', ...(t.inputSchema.required ?? [])],
          },
          annotations: { readOnlyHint: t.readOnly || (t.name === 'run_query' && !options.allowWrites && !connections.some((c) => c.ai?.agentWrites)) },
        })),
      ],
    }
  })

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args = {} } = request.params
    try {
      if (name === 'list_connections') {
        const lines = connections.filter(shared).map(
          (c) =>
            `${c.name} — ${c.driver}${c.driver === 'sqlite' ? ` ${c.filePath}` : ` ${c.host ?? ''}${c.database ? `/${c.database}` : ''}`}${c.readOnly ? ' (read-only)' : ''}${c.environment ? ` [${c.environment}]` : ''}${c.knowledgeBasePath ? ' (has knowledge base)' : ''}`,
        )
        return { content: [{ type: 'text', text: lines.join('\n') || 'No connections are shared with agents.' }] }
      }
      if (name === 'propose_connection' && options.proposeConnection) {
        const proposal = connectionProposal(args as Record<string, unknown>, server.getClientVersion()?.name)
        await options.proposeConnection(proposal)
        return {
          content: [{ type: 'text', text: `Proposed "${proposal.name}" (${proposal.driver}${proposal.host ? ` on ${proposal.host}${proposal.port ? `:${proposal.port}` : ''}` : ''}). The user reviews it in DB Mastermind, types the password and saves it; it is not available to you until they do and allow agents on it.` }],
        }
      }
      const config = findConnection((args as Record<string, unknown>).connection)
      const ctx = await contextFor(config)
      const team = DB_TOOLS.some((t) => t.name === name) ? [] : (await loadSqlTools(ctx.knowledge, reserved)).tools
      const tool = DB_TOOLS.find((t) => t.name === name) ?? team.find((t) => t.name === name) ?? (await pluginToolsOf(config, team)).find((t) => t.name === name)
      if (!tool) throw new Error(`Unknown tool ${name}${reserved.includes(name) ? '' : ` for ${config.name}`}`)
      const stop = await options.beforeTool?.(name, args as Record<string, unknown>)
      if (stop) return { content: [{ type: 'text', text: stop }] }
      const text = await tool.run(ctx, args as Record<string, unknown>)
      return { content: [{ type: 'text', text }] }
    } catch (err) {
      return { content: [{ type: 'text', text: `ERROR: ${describeError(err).message}` }], isError: true }
    }
  })

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: connections.filter(shared).map((c) => ({
      uri: `dbmastermind://${encodeURIComponent(c.name)}/schema`,
      name: `${c.name} schema`,
      description: `Tables, columns and relationships of ${c.name}`,
      mimeType: 'text/plain',
    })),
  }))

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const m = /^dbmastermind:\/\/([^/]+)\/schema$/.exec(request.params.uri)
    if (!m) throw new Error('Unknown resource')
    const config = findConnection(decodeURIComponent(m[1]!))
    await contextFor(config)
    const snapshot = await db.schema(config.id)
    return { contents: [{ uri: request.params.uri, mimeType: 'text/plain', text: schemaOverview(snapshot, 200_000) }] }
  })

  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: [
      {
        name: 'explore_database',
        description: 'Get oriented in a database: schema overview, knowledge base and suggested next steps.',
        arguments: [{ name: 'connection', description: 'Connection name', required: !single }],
      },
      {
        name: 'document_database',
        description: 'Write a knowledge base for a database (one Markdown file per area) from its schema and data.',
        arguments: [{ name: 'connection', description: 'Connection name', required: !single }],
      },
    ],
  }))

  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    const config = findConnection(request.params.arguments?.connection)
    const ctx = await contextFor(config)
    const system = await buildSystemPrompt(ctx)
    if (request.params.name === 'document_database') {
      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: `${system}\n\nTask: document the database "${config.name}" as a knowledge base. Use the tools to study the schema, relationships and samples of data. Then write Markdown files with write_knowledge (if available) or output them: README.md with an overview and a map of areas; one file per functional area describing each table's purpose, important columns, codes/enums, and how tables join. Put \`tables: [...]\` in front matter and list relationships the database does not declare as \`relations: ["a.col -> b.col"]\`.`,
            },
          },
        ],
      }
    }
    return {
      messages: [{ role: 'user', content: { type: 'text', text: `${system}\n\nGive me a short orientation in this database: main areas, the most important tables and how they connect.` } }],
    }
  })

  return server
}
