import { readFileSync } from 'node:fs'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { DatabaseService, loadPluginTools, type ConnectionConfig, type PluginToolSource } from '@dbmastermind/core'
import { allowFiles, connectionFromUrl, connectionsFromFile } from './connection-args.js'
import { createMcpServer } from './server.js'

const HELP = `dbmastermind-mcp: MCP server for your databases

Usage:
  dbmastermind-mcp --url <connection-url> [--name <name>] [options]
  dbmastermind-mcp --config <connections.json> [options]

Connections:
  --url <url>            postgres://…, mysql://…, mariadb://…, sqlserver://…, sqlite:///path, JDBC or ADO.NET strings.
                         Repeat for several databases. \${ENV_VAR} placeholders are expanded: put the URL in
                         single quotes so the shell leaves them for the server (the password stays out of the
                         agent's configuration).
  --name <name>          Name for the preceding --url (default: host/database)
  --config <file>        JSON array of connections: [{ "name", "url" | driver/host/port/database/user/password, "knowledgeBase", "readOnly", "files" }]
  --knowledge <dir>      Knowledge base folder for the preceding --url
  --allow-files <path>   DuckDB: a file or folder agents may read, for the preceding --url (repeatable; "files" in
                         --config). Without it only the database file is readable.

Options:
  --allow-writes         Allow INSERT/UPDATE/DELETE/DDL (off by default)
  --allow-knowledge-writes  Let agents create knowledge base files
  --schema-only          Never return table contents, only schema
  --read-only            Mark all connections read-only (enforced by the database where supported)
  --plugin <path>        A DB Mastermind plugin (folder or .dbmplugin file) whose AI tools agents get; repeatable.
                         Its tools run in a sandbox and only read, through the same guard as run_query.

Tip: the DB Mastermind desktop app can run as an MCP server with your saved connections and keychain passwords.
See Settings → MCP server in the app.

Examples:
  claude mcp add shop -- npx -y dbmastermind-mcp --url 'postgres://me:\${PGPASSWORD}@localhost/shop'
  codex mcp add shop -- npx -y dbmastermind-mcp --config ~/dbs.json
`

function parseArgs(argv: string[]) {
  const connections: ConnectionConfig[] = []
  const plugins: string[] = []
  const flags = { allowWrites: false, allowKnowledgeWrites: false, schemaOnly: false, readOnly: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    const next = () => {
      const v = argv[++i]
      if (v === undefined) throw new Error(`${arg} needs a value`)
      return v
    }
    switch (arg) {
      case '--url':
        connections.push(connectionFromUrl(next(), `c${connections.length + 1}`))
        break
      case '--name': {
        const last = connections.at(-1)
        if (!last) throw new Error('--name must follow --url')
        last.name = next()
        break
      }
      case '--knowledge': {
        const last = connections.at(-1)
        if (!last) throw new Error('--knowledge must follow --url')
        last.knowledgeBasePath = next()
        break
      }
      case '--allow-files':
        allowFiles(connections.at(-1), next())
        break
      case '--config':
        connections.push(...connectionsFromFile(next(), connections.length))
        break
      case '--allow-writes':
        flags.allowWrites = true
        break
      case '--allow-knowledge-writes':
        flags.allowKnowledgeWrites = true
        break
      case '--schema-only':
        flags.schemaOnly = true
        break
      case '--read-only':
        flags.readOnly = true
        break
      case '--plugin':
        plugins.push(next())
        break
      case '-h':
      case '--help':
        process.stdout.write(HELP)
        process.exit(0)
        break
      default:
        throw new Error(`Unknown argument ${arg}`)
    }
  }
  if (flags.readOnly) for (const c of connections) c.readOnly = true
  return { connections, flags, plugins }
}

/** The version agents see (serverInfo): the package's own, from the package.json beside dist/ (or src/). */
function packageVersion(): string | undefined {
  try {
    return (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: string }).version
  } catch {
    return undefined
  }
}

async function main() {
  const { connections, flags, plugins: pluginPaths } = parseArgs(process.argv.slice(2))
  if (connections.length === 0) {
    process.stderr.write(HELP)
    process.exit(1)
  }
  const plugins: PluginToolSource[] = []
  for (const path of pluginPaths) {
    const plugin = await loadPluginTools(path, { appVersion: packageVersion() })
    if (plugins.some((p) => p.manifest.id === plugin.manifest.id)) throw new Error(`--plugin ${path}: ${plugin.manifest.id} is given twice`)
    plugins.push(plugin)
  }
  const db = new DatabaseService()
  const server = createMcpServer({ db, connections, ...flags, version: packageVersion(), plugins })
  await server.connect(new StdioServerTransport())
  const shutdown = async () => {
    await db.disconnectAll()
    process.exit(0)
  }
  process.on('SIGINT', () => void shutdown())
  process.on('SIGTERM', () => void shutdown())
  process.stdin.on('close', () => void shutdown())
}

main().catch((err: unknown) => {
  process.stderr.write(`dbmastermind-mcp: ${err instanceof Error ? err.message : String(err)}\n`)
  process.exit(1)
})
