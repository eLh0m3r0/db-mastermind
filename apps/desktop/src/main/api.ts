import { existsSync, readFileSync } from 'node:fs'
import { markConnected, markUserDisconnected } from './user-disconnected'
import { homedir } from 'node:os'
import { mkdir, open, readFile, rm, writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { basename, extname, join } from 'node:path'
import { app, BrowserWindow, dialog, shell } from 'electron'
import {
  buildBatchInserts,
  needsReconnect,
  sameServer,
  supportsOtherDatabases,
  whoBlocks,
  buildChangeStatements,
  detectDelimiter,
  explainQuery,
  objectDefinition,
  copyTables,
  storageReport,
  topQueries,
  DIALECT_NAMES,
  extractSql,
  schemaOverview,
  writeSqlPrompt,
  listActivity,
  listGrants,
  listPrincipals,
  buildDataDictionary,
  compareTableData,
  type DictionaryNote,
  stopSession,
  filterPrompt,
  sanitizeFilter,
  parseDelimited,
  parseXlsx,
  parseJsonRows,
  DatabaseService,
  getDialect,
  inlineParams,
  KnowledgeBase,
  staleKnowledge,
  tablesFromDdl,
  toDbml,
  resolveInside,
  SAMPLE_KNOWLEDGE,
  sampleDatabaseSql,
  parseConnectionString,
  qualify,
  type ConnectionConfig,
  type ServerInfo,
  DB_TOOLS,
  loadSqlTools,
  TOOLS_FOLDER,
  forgetHostKey,
  trustedHostKey,
  isPasswordProblem,
  pgpassLookup,
  describeError,
  PasswordRequiredError,
} from '@dbmastermind/core'
import type { ExportFormat, MastermindApi, StoredConnection } from '@shared/api'
import * as connections from './connections'
import { createExportWriter, EXPORT_EXTENSIONS, exportResultSet } from './export'
import { cancelChat, respondApproval, startChat } from './ai/assistant'
import { completeText, extractJson } from './ai/complete'
import { listModels, testProvider } from './ai/models'
import { deleteChat, deleteChatsOf, getChat, listChats, renameChat, saveChat } from './ai/chat-store'
import { detectImportSources, exportConnections, importConnections, importProjectConnections } from './importers'
import { backupDatabase, restoreDatabase } from './backup'
import { archiveModelVersion, exportDezignModel, listModelVersions, openDezignModel, openModelVersion, saveDezignModel } from './dezign-file'
import { takeOpenedFiles } from './opened-files'
import { FOREIGN_MODEL, foreignFormatOf, foreignModelFile, isForeignModel, openForeignModel, readForeignModel } from './foreign-model'
import { checkChosenPath, rememberChosenPath } from './chosen-paths'
import { saveDiagramPdf } from './diagram-pdf'
import { aiAccess, turnedOffCentrally } from './ai-access'
import { managed } from './managed'
import { checkNow, installUpdate } from './updates'
import { defaultKnowledgeFolder, inspectKnowledgeFolder, knowledgeLocation, setKnowledgeLocation } from './kb-location'
import { reloadTeam, setTeamFolder, teamDir, teamStatus } from './team'
import { removeTeamConnection, writeTeamConnection } from './team-folder'
import { addToMcpClient, mcpClientStatuses, type McpLaunch } from './mcp-clients'
import { applyMcpHttp, mcpHttpStatus } from './mcp-http'
import { buildMenu, setMenuContext } from './menu'
import { forgetEditorSession, forgetEditorSessionsOf, openTransactions, trackEditorSession } from './transactions'
import * as library from './library'
import * as dashboards from './dashboards'
import * as kbQueries from './kb-queries'
import { getSettings, updateSettings } from './settings'
import { checkSqlFilePath, LARGE_SQL_FILE, readSqlFile, rememberChosenSqlFile, sqlFileSize, sqlFileTime, writeSqlFile } from './sql-files'
import { withCommandPassword } from './password-command'
import { parquetInsertBatches, readParquet } from './parquet'
import { assertReachable, singleFlight } from './connect-guard'
import { dismissProposal, listProposals } from './connection-proposals'
import { notifyProposals, proposalsDir } from './proposals-watch'
import { pluginApi } from './plugins'

/** CSV separator: the user's choice, else semicolons in Czech (Excel there splits columns on them). */
function csvDelimiter(): ',' | ';' {
  const settings = getSettings()
  return settings.csvDelimiter ?? (settings.language === 'cs' ? ';' : ',')
}
import { reportIssueUrl } from './report-issue'
import { isPortable, secretsWithoutKeychain } from './storage'

export const db = new DatabaseService()

const running = new Map<string, AbortController>()

function track<T>(runId: string | undefined, fn: (signal?: AbortSignal) => Promise<T>): Promise<T> {
  if (!runId) return fn()
  const controller = new AbortController()
  running.set(runId, controller)
  return fn(controller.signal).finally(() => running.delete(runId))
}

/**
 * Reads CSV/TSV (UTF-8, or Windows-1250 as Czech Excel saves it), the first sheet of an .xlsx file, JSON / JSON Lines,
 * or Parquet (through the built-in DuckDB).
 */
async function readImportFile(path: string, delimiter?: string, previewRows?: number) {
  if (/\.parquet$/i.test(path)) {
    // The preview reads only what it shows; the row count comes from the file's metadata.
    const read = await readParquet(path, previewRows)
    return { format: 'parquet' as const, rows: read.rows, totalRows: read.total }
  }
  const buffer = await readFile(path)
  if (/\.xlsx$/i.test(path)) return { format: 'xlsx' as const, rows: parseXlsx(buffer) }
  if (/\.(json|jsonl|ndjson)$/i.test(path)) return { format: 'json' as const, rows: parseJsonRows(new TextDecoder('utf-8').decode(buffer)) as string[][] }
  let text: string
  let encoding = 'utf-8'
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    encoding = 'windows-1250'
    text = new TextDecoder('windows-1250').decode(buffer)
  }
  const d = delimiter || detectDelimiter(text.slice(0, 20_000))
  return { format: 'csv' as const, delimiter: d, encoding, rows: parseDelimited(text, d) }
}


function knowledge(connectionId: string): KnowledgeBase {
  const path = connections.getConnection(connectionId).knowledgeBasePath
  if (!path) throw new Error('This connection has no knowledge base folder')
  return new KnowledgeBase(path)
}

const FILES_GROUP = 'Files'

/** Czech/European exports: `;` separated with decimal commas, which DuckDB's sniffer reads as text. */
async function csvOptions(path: string): Promise<string> {
  const handle = await open(path, 'r')
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(64 * 1024), 0, 64 * 1024, 0)
    const sample = buffer.subarray(0, bytesRead).toString('utf8')
    if (detectDelimiter(sample) !== ';') return ''
    return /;-?\d+,\d+(;|\r?\n|$)/.test(sample) ? ", decimal_separator = ','" : ''
  } finally {
    await handle.close()
  }
}

/** Parallel requests on a closed connection (a restored tab's data, count and schema) open it once. */
const connectOnce = singleFlight<ServerInfo>()

/** A live MySQL / MariaDB connection's sql_mode: how SQL text written for it spells string literals. */
function modesOf(id: string | undefined) {
  return id && db.isOpen(id) ? db.serverInfo(id)?.sqlModes : undefined
}

export async function ensureConnected(id: string) {
  if (db.isOpen(id)) return
  await connectOnce(id, async () => {
    const serverInfo = await db.connect(await withCommandPassword(connections.getConnection(id)))
    // The window may still show the connection as failed (it was unreachable when it tried).
    for (const w of BrowserWindow.getAllWindows()) w.webContents.send('connection:opened', { connectionId: id, serverInfo })
    return serverInfo
  })
}

const FORMAT_NAMES: Record<ExportFormat, string> = {
  csv: 'CSV',
  tsv: 'TSV',
  json: 'JSON',
  jsonl: 'JSON Lines',
  sql: 'SQL',
  markdown: 'Markdown',
  xlsx: 'Excel',
}

/** `zip`: several results in another format than Excel. */
async function askSavePath(format: ExportFormat, defaultName: string, zip = false): Promise<string | null> {
  const ext = zip ? 'zip' : EXPORT_EXTENSIONS[format]
  const window = BrowserWindow.getFocusedWindow()
  const options = {
    title: 'Export',
    defaultPath: `${defaultName.replace(/[\\/:*?"<>|]/g, '_')}.${ext}`,
    filters: [{ name: zip ? `ZIP (${FORMAT_NAMES[format]})` : FORMAT_NAMES[format], extensions: [ext] }],
  }
  const result = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options)
  return result.canceled || !result.filePath ? null : result.filePath
}


/** How an agent starts this app as a stdio MCP server. */
export function mcpLaunch(): McpLaunch {
  const args = [...(app.isPackaged ? [] : [app.getAppPath()]), ...(process.platform === 'linux' ? ['--no-sandbox'] : []), '--mcp']
  // An AppImage runs from a mount that exists only while it runs: agents start the .AppImage file itself.
  if (process.platform === 'linux' && process.env.APPIMAGE) return { command: process.env.APPIMAGE, args }
  if (process.windowsStore) return { command: process.execPath, args, issue: 'store' }
  if (process.platform === 'darwin' && app.isPackaged && /^\/Volumes\/|\/AppTranslocation\//.test(process.execPath)) return { command: process.execPath, args, issue: 'temporary' }
  return { command: process.execPath, args }
}
function weakSecretsInfo() {
  const reason = secretsWithoutKeychain()
  return reason ? { weakSecrets: true, weakSecretsReason: reason } : { weakSecrets: false }
}

export const api: MastermindApi = {
  ...pluginApi,
  async getAppInfo() {
    return {
      version: app.getVersion(),
      platform: process.platform,
      portable: isPortable,
      dataDir: app.getPath('userData'),
      // Linux: Chromium's SUID sandbox check runs before any app code; headless MCP mode doesn't need it.
      mcpCommand: mcpLaunch(),
      managed: managed()?.info,
      ...weakSecretsInfo(),
    }
  },
  async getSettings() {
    return getSettings()
  },
  async updateSettings(patch) {
    const next = updateSettings(patch)
    if (patch.language) buildMenu()
    if (patch.mcp) await applyMcpHttp()
    return next
  },

  async listConnections() {
    return connections.listConnections().map((c) => (turnedOffCentrally(c.id) ? { ...c, aiLockedOff: true } : c))
  },
  async saveConnection(config) {
    const before = db.isOpen(config.id) ? connections.getConnection(config.id) : undefined
    // (The files agents may read are only ever set by Query a file here in main, never by the form.)
    const files = connections.listConnections().find((c) => c.id === config.id)?.files
    const saved = connections.saveConnection({ ...config, files })
    if (before && !needsReconnect(before, connections.getConnection(saved.id))) {
      // A name, color, AI permissions or commit mode: no new connection, so open transactions stay open.
      db.reconfigure(connections.getConnection(saved.id))
    } else if (db.isOpen(saved.id)) {
      // Reconnect with new settings next time it's used.
      forgetEditorSessionsOf(saved.id)
      await db.disconnect(saved.id)
    }
    return saved
  },
  async setExplorerPrefs(id, prefs) {
    connections.setExplorerPrefs(id, prefs)
  },
  async deleteConnection(id) {
    await db.disconnect(id)
    connections.deleteConnection(id)
    for (const d of library.listDiagrams(id)) library.deleteDiagram(d.id)
    for (const c of library.listChangeSets(id)) library.deleteChangeSet(c.id)
    for (const d of library.listDashboards(id)) library.deleteDashboard(d.id)
    deleteChatsOf(id)
  },
  async duplicateConnection(id) {
    return connections.duplicateConnection(id)
  },
  async testConnection(config) {
    // The form's own command (the user typed it here); a team or managed connection's never runs.
    return db.test(await withCommandPassword(config as ConnectionConfig))
  },
  async connect(id, password, options) {
    // (The window's background retry is quiet: it is not the user connecting again.)
    if (!options?.quiet) markConnected(id)
    // Already open (another database's connection opened with a typed password): nothing to ask again.
    const open = !password && db.isOpen(id) ? db.serverInfo(id) : undefined
    if (open) {
      connections.touchConnection(id)
      return { serverInfo: open }
    }
    const stored = connections.getConnection(id)
    // The background retry must not run a password manager (and its prompt) every minute while the server is away.
    if (options?.quiet && !password && !stored.password && stored.passwordCommand?.trim()) await assertReachable(stored)
    // No saved password for PostgreSQL: use ~/.pgpass (PGPASSFILE) like psql and pgAdmin do.
    const pgpass = !password && !stored.password && stored.driver === 'postgres' ? readPgpassPassword(stored) : undefined
    // A typed password, then the connection's own password command, then ~/.pgpass (the same order everywhere).
    const openIt = async () => {
      const fromCommand = password ? stored : await withCommandPassword(stored)
      const config = password ? { ...stored, password: password.value } : fromCommand.password ? fromCommand : pgpass ? { ...stored, password: pgpass } : stored
      return db.connect(config)
    }
    let serverInfo
    try {
      // Without a typed password this joins a connect already under way (one command run, one driver).
      serverInfo = password ? await openIt() : await connectOnce(id, openIt)
    } catch (err) {
      // No saved password (imports leave them out) or a wrong one: the window asks for it.
      // (Entra ID with the signed-in account has no password to ask for: its error says what to do.)
      if (isPasswordProblem(err) && !String(stored.options?.authentication ?? '').startsWith('entra')) throw new PasswordRequiredError(describeError(err).message)
      throw err
    }
    if (password?.save) connections.saveConnection({ ...connections.getConnection(id), password: password.value })
    connections.touchConnection(id)
    return { serverInfo }
  },
  async disconnect(id) {
    markUserDisconnected(id)
    forgetEditorSessionsOf(id)
    await db.disconnect(id)
  },
  async isConnected(id) {
    return db.isOpen(id)
  },
  async parseConnectionString(text) {
    return parseConnectionString(text)
  },
  async mcpHttpStatus() {
    return mcpHttpStatus()
  },
  async backupDatabase(connectionId) {
    return backupDatabase(connectionId)
  },
  async restoreDatabase(connectionId) {
    return restoreDatabase(connectionId)
  },
  async checkForUpdatesNow() {
    return checkNow(
      (info) => {
        for (const w of BrowserWindow.getAllWindows()) w.webContents.send('update:ready', info)
      },
      (info) => {
        for (const w of BrowserWindow.getAllWindows()) w.webContents.send('update:failed', info)
      },
    )
  },
  async listTeamTools(connectionId) {
    const config = connections.getConnection(connectionId)
    if (!config.knowledgeBasePath) return { tools: [], errors: [] }
    const { tools, errors } = await loadSqlTools(new KnowledgeBase(config.knowledgeBasePath), DB_TOOLS.map((t) => t.name))
    return { tools: tools.map((t) => ({ name: t.name, description: t.description, params: Object.keys(t.inputSchema.properties) })), errors }
  },
  async createTeamTool(connectionId) {
    const config = connections.getConnection(connectionId)
    if (!config.knowledgeBasePath) throw new Error('Set a knowledge base folder for this connection first')
    const dir = join(config.knowledgeBasePath, TOOLS_FOLDER)
    await mkdir(dir, { recursive: true })
    let path = join(dir, 'new_tool.sql')
    for (let n = 2; existsSync(path); n++) path = join(dir, `new_tool_${n}.sql`)
    const name = path.replace(/^.*[\\/]/, '').replace(/\.sql$/, '')
    await writeFile(
      path,
      `-- tool: ${name}\n-- description: What this answers, so the AI knows when to use it (e.g. "Open invoices of one customer")\n-- param: customer_id (number, required): customers.id\n-- Read-only: SELECT / WITH only. Parameters are bound, never pasted into the SQL.\nSELECT *\nFROM customers\nWHERE id = :customer_id\n`,
      'utf8',
    )
    return path
  },
  async installUpdate() {
    await installUpdate()
  },
  async teamStatus() {
    return teamStatus()
  },
  async setTeamFolder(path) {
    if (path === undefined) {
      const window = BrowserWindow.getFocusedWindow()
      const options = { title: 'Team folder', properties: ['openDirectory' as const, 'createDirectory' as const] }
      const r = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
      if (r.canceled || !r.filePaths[0]) return teamStatus()
      path = r.filePaths[0]
    }
    return setTeamFolder(path)
  },
  async addConnectionToTeam(id) {
    const dir = teamDir()
    if (!dir) throw new Error('Choose a team folder first (Settings → General)')
    writeTeamConnection(dir, connections.getConnection(id))
    await reloadTeam()
  },
  async removeConnectionFromTeam(id) {
    const dir = teamDir()
    if (!dir) return
    removeTeamConnection(dir, id)
    await reloadTeam()
  },
  async mcpClients() {
    return mcpClientStatuses()
  },
  async sshHostKey(host, port) {
    return trustedHostKey(host, port) ?? null
  },
  async forgetSshHostKey(host, port) {
    forgetHostKey(host, port)
  },
  async addToMcpClient(id) {
    return addToMcpClient(id, mcpLaunch())
  },
  async exportHistory(connectionId) {
    const window = BrowserWindow.getFocusedWindow()
    const options = { title: 'Export history', defaultPath: 'db-mastermind-history.csv', filters: [{ name: 'CSV', extensions: ['csv'] }] }
    const r = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options)
    if (r.canceled || !r.filePath) return null
    const names = new Map(connections.listConnections().map((c) => [c.id, c.name]))
    const csv = (v: unknown) => (v === undefined || v === null ? '' : /[",\n\r]/.test(String(v)) ? `"${String(v).replaceAll('"', '""')}"` : String(v))
    const lines = ['executed_at,connection,source,duration_ms,rows,error,sql']
    for (const h of library.listHistory(connectionId, undefined, Number.MAX_SAFE_INTEGER).reverse()) {
      lines.push([h.executedAt, names.get(h.connectionId) ?? h.connectionId, h.source ?? 'editor', h.durationMs, h.rowCount, h.error, h.sql].map(csv).join(','))
    }
    // BOM so Excel opens UTF-8 (Czech characters) correctly.
    await writeFile(r.filePath, `\uFEFF${lines.join('\r\n')}\r\n`, 'utf8')
    return r.filePath
  },
  async importConnections(source) {
    return importConnections(source)
  },
  importProjectConnections: (path) => importProjectConnections(path),
  async detectImportSources() {
    return detectImportSources()
  },
  async exportConnections(ids) {
    return exportConnections(ids)
  },

  async createSampleDatabase() {
    const dir = join(app.getPath('userData'), 'sample')
    const file = join(dir, 'coffee-shop.db')
    const kbDir = join(dir, 'coffee-shop-knowledge')
    const existing = connections.listConnections().find((c) => c.driver === 'sqlite' && c.filePath === file)
    if (existing && existsSync(file)) return existing.id
    await mkdir(kbDir, { recursive: true })
    await rm(file, { force: true })
    const sample = new DatabaseSync(file)
    try {
      sample.exec('BEGIN')
      for (const sql of sampleDatabaseSql()) sample.exec(sql)
      sample.exec('COMMIT')
    } finally {
      sample.close()
    }
    for (const [name, content] of Object.entries(SAMPLE_KNOWLEDGE)) await writeFile(join(kbDir, name), content, 'utf8')
    const saved = connections.saveConnection({
      id: existing?.id ?? '',
      // Named in the app's language like the group below; a saved connection keeps the name it has.
      name: existing?.name ?? (getSettings().language === 'cs' ? 'Ukázková kavárna' : 'Demo coffee shop'),
      driver: 'sqlite',
      filePath: file,
      knowledgeBasePath: kbDir,
      color: '#0f9f6e',
      // (A group is the user's own text from then on: named once, in the app's language.)
      group: existing?.group ?? (getSettings().language === 'cs' ? 'Ukázky' : 'Examples'),
    })
    return saved.id
  },

  async getSchema(connectionId, refresh) {
    await ensureConnected(connectionId)
    return db.schema(connectionId, refresh)
  },
  async canonicalChecks(connectionId, items) {
    await ensureConnected(connectionId)
    return db.canonicalChecks(connectionId, items)
  },
  async listDatabases(connectionId) {
    await ensureConnected(connectionId)
    return db.driver(connectionId).listDatabases()
  },
  async openDatabase(connectionId, database) {
    const source = connections.getConnection(connectionId)
    if (!supportsOtherDatabases(source.driver)) throw new Error('This database has no other databases to open')
    if ((source.database ?? '') === database) return source.id
    const existing = connections.listConnections().find((c) => c.id !== source.id && (c.database ?? '') === database && sameServer(c, source))
    if (existing) return existing.id
    // Named after the server's connection, without a database suffix it got the same way.
    const base = source.database && source.name.endsWith(` / ${source.database}`) ? source.name.slice(0, -` / ${source.database}`.length) : source.name
    const saved = connections.saveConnection({
      ...source,
      id: '',
      name: `${base} / ${database}`,
      database,
      // Explorer choices and notes belong to the other database.
      pinnedTables: undefined,
      hiddenSchemas: undefined,
      knowledgeBasePath: undefined,
      managed: undefined,
      team: undefined,
      knowledgeBaseLocal: undefined,
      // AI turned off by the organization for the server stays off for its other databases.
      ...(turnedOffCentrally(source.id) ? { ai: { access: 'off' as const }, aiEnabled: false } : {}),
    } as StoredConnection)
    // A password typed for this session (not saved) opens the new one too, without asking again.
    const typed = !source.password && db.isOpen(source.id) ? db.config(source.id).password : undefined
    if (typed) await db.connect({ ...connections.getConnection(saved.id), password: typed }).catch(() => undefined)
    return saved.id
  },

  async runQuery(request) {
    await ensureConnected(request.connectionId)
    if (request.session) trackEditorSession(request.connectionId, request.session)
    const outcomes = await track(request.runId, (signal) =>
      db.runScript(request.connectionId, request.sql, {
        session: request.session,
        editor: !!request.session,
        maxRows: request.maxRows ?? getSettings().maxResultRows,
        continueOnError: request.continueOnError,
        parameterValues: request.parameterValues,
        readOnly: request.readOnly || undefined,
        signal,
      }),
    )
    // One History entry per run: a long script would otherwise flood it with one entry per statement.
    const ran = outcomes.filter((o) => o.sql.trim())
    if (ran.length) {
      const failed = ran.findIndex((o) => o.error)
      library.addHistory({
        connectionId: request.connectionId,
        sql: ran.length === 1 ? ran[0]!.sql : request.sql,
        executedAt: new Date().toISOString(),
        durationMs: ran.reduce((n, o) => n + o.durationMs, 0),
        rowCount: ran.reduce((n, o) => n + (o.results?.reduce((m, r) => m + r.rowCount, 0) ?? 0), 0),
        error: failed < 0 ? undefined : ran.length === 1 ? ran[0]!.error!.message : `Statement ${failed + 1}: ${ran[failed]!.error!.message}`,
        statements: ran.length > 1 ? ran.length : undefined,
      })
    }
    return outcomes
  },
  async explainQuery(connectionId, sql, analyze, session) {
    await ensureConnected(connectionId)
    return explainQuery(db, connectionId, sql, analyze, { session })
  },
  async objectDefinition(connectionId, object) {
    await ensureConnected(connectionId)
    return (await objectDefinition(db, connectionId, object)).sql
  },
  listConnectionProposals: () => listProposals(proposalsDir()),
  async dismissConnectionProposal(file) {
    await dismissProposal(proposalsDir(), file)
    notifyProposals()
  },
  async copyTables(request) {
    await Promise.all([ensureConnected(request.sourceId), ensureConnected(request.targetId)])
    const result = await track(request.runId, (signal) =>
      copyTables(db, request.sourceId, request.targetId, {
        tables: request.tables,
        targetSchema: request.targetSchema,
        create: true,
        mode: request.mode,
        signal,
        onProgress: (p) => {
          for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send('copy:progress', { ...p, runId: request.runId })
        },
      }),
    )
    const source = connections.getConnection(request.sourceId).name
    for (const t of result) {
      library.addHistory({ connectionId: request.targetId, sql: `-- Copied ${t.rows} rows of ${t.table} from ${source} into ${t.target}${request.mode === 'replace' ? ' (replacing its rows)' : ''}`, executedAt: new Date().toISOString(), durationMs: 0, rowCount: t.rows, source: 'import' })
    }
    return result
  },
  async topQueries(connectionId) {
    await ensureConnected(connectionId)
    return topQueries(db, connectionId)
  },
  async storageReport(connectionId) {
    await ensureConnected(connectionId)
    return storageReport(db, connectionId)
  },
  async listActivity(connectionId) {
    await ensureConnected(connectionId)
    return listActivity(db, connectionId)
  },
  async listPrincipals(connectionId) {
    await ensureConnected(connectionId)
    return listPrincipals(db, connectionId)
  },
  async listGrants(connectionId, principal) {
    await ensureConnected(connectionId)
    return listGrants(db, connectionId, principal)
  },
  async stopSession(connectionId, sessionId, mode) {
    await ensureConnected(connectionId)
    if (connections.getConnection(connectionId).readOnly) throw new Error('This connection is read-only')
    await stopSession(db, connectionId, sessionId, mode)
  },
  async exportDataDictionary(connectionId, format, schemas) {
    await ensureConnected(connectionId)
    const config = connections.getConnection(connectionId)
    const snapshot = await db.schema(connectionId)
    const notes = new Map<string, DictionaryNote[]>()
    if (config.knowledgeBasePath) {
      const kb = knowledge(connectionId)
      for (const file of await kb.list().catch(() => [])) {
        if (!file.tables.length) continue
        const doc = await kb.read(file.path).catch(() => null)
        if (!doc?.body.trim()) continue
        for (const table of file.tables) {
          const key = table.toLowerCase()
          notes.set(key, [...(notes.get(key) ?? []), { title: doc.title, body: doc.body }])
        }
      }
    }
    const ext = format === 'html' ? 'html' : 'md'
    const window = BrowserWindow.getFocusedWindow()
    const options = {
      title: 'Data dictionary',
      defaultPath: `${config.name.replace(/[\\/:*?"<>|]/g, '_')} - data dictionary.${ext}`,
      filters: [{ name: format === 'html' ? 'HTML' : 'Markdown', extensions: [ext] }],
    }
    const result = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options)
    if (result.canceled || !result.filePath) return null
    const info = db.serverInfo(connectionId)
    const content = buildDataDictionary(snapshot, {
      format,
      schemas,
      notes,
      title: config.name,
      subtitle: [info ? `${info.product} ${info.version}`.trim() : config.driver, snapshot.database].filter(Boolean).join(' · '),
    })
    await writeFile(result.filePath, content, 'utf8')
    return result.filePath
  },
  async openModelFile(path, defaultDir, request) {
    const scripts = !!request?.scripts
    if (!path) {
      const window = BrowserWindow.getFocusedWindow()
      const filters = [
        { name: 'Models (DBML, DeZign for Databases)', extensions: ['dbml', 'dez', 'dezproj'] },
        ...(scripts ? [{ name: 'SQL DDL script (e.g. pg_dump, mysqldump, SSMS)', extensions: ['sql', 'ddl'] }] : [{ name: 'Models of other tools (MySQL Workbench, drawDB, Mermaid, Prisma)', extensions: ['mwb', 'json', 'ddb', 'mmd', 'mermaid', 'prisma'] }]),
      ]
      const options = {
        title: scripts ? 'Compare with' : 'Open model',
        defaultPath: defaultDir,
        properties: ['openFile' as const],
        filters: scripts ? [{ name: 'Models and SQL scripts', extensions: ['dbml', 'dez', 'dezproj', 'sql', 'ddl'] }, ...filters] : [{ name: 'All models', extensions: ['dbml', 'dez', 'dezproj', 'mwb', 'json', 'ddb', 'mmd', 'mermaid', 'prisma'] }, ...filters],
      }
      const r = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
      if (r.canceled || !r.filePaths[0]) return null
      path = r.filePaths[0]
      rememberChosenPath(path)
    }
    // Another tool's file (and any .json) only when the user handed it to the app: the renderer can't name one.
    if (FOREIGN_MODEL.test(path) || /\.json$/i.test(path)) path = checkChosenPath(path)
    const ext = extname(path).toLowerCase()
    if (ext === '.dez' || ext === '.dezproj') return openDezignModel(path)
    if (scripts && (ext === '.sql' || ext === '.ddl')) {
      // As the database the script creates: the types, keys and comments it declares.
      const { tables, skipped } = await tablesFromDdl(await readFile(path, 'utf8'))
      return { path, text: toDbml(tables), skipped: skipped.length }
    }
    // Another tool's model opens as a new model of its own (the file is only read).
    if (!scripts && (await isForeignModel(path))) return openForeignModel(path)
    if (ext !== '.dbml') throw new Error('Models are .dbml files, DeZign for Databases models (.dez, .dezproj), MySQL Workbench models (.mwb), drawDB diagrams (.json, .ddb), Mermaid ER diagrams (.mmd, .mermaid) or Prisma schemas (.prisma)')
    return { path, text: await readFile(path, 'utf8') }
  },
  saveDezignModel: (request) => saveDezignModel(request),
  takeOpenedFiles: async () => takeOpenedFiles(),
  listModelVersions: (path) => listModelVersions(path),
  openModelVersion: (path, id) => openModelVersion(path, id),
  archiveModelVersion: (path, request) => archiveModelVersion(path, request),
  async saveSqlFile(text, name, defaultDir) {
    const window = BrowserWindow.getFocusedWindow()
    const options = { title: 'Save SQL', defaultPath: defaultDir ? join(defaultDir, name) : name, filters: [{ name: 'SQL', extensions: ['sql'] }] }
    const r = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options)
    if (r.canceled || !r.filePath) return null
    if (extname(r.filePath).toLowerCase() !== '.sql') throw new Error('Scripts are saved as .sql files')
    await writeFile(r.filePath, text, 'utf8')
    return r.filePath
  },
  async openSqlFile(path, options) {
    if (path === undefined) {
      const window = BrowserWindow.getFocusedWindow()
      const options = { title: 'Open SQL file', properties: ['openFile' as const], filters: [{ name: 'SQL', extensions: ['sql'] }, { name: 'All files', extensions: ['*'] }] }
      const r = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
      if (r.canceled || !r.filePaths[0]) return null
      path = r.filePaths[0]
      rememberChosenSqlFile(path)
    }
    const full = checkSqlFilePath(path)
    const size = await sqlFileSize(full)
    if (size > LARGE_SQL_FILE && !options?.large) return { path: full, name: basename(full), tooLarge: size }
    return readSqlFile(full)
  },
  async writeSqlFile(path, text, format, expectedMtimeMs, force) {
    return writeSqlFile(checkSqlFilePath(path), text, format, { expectedMtimeMs, force })
  },
  async saveSqlFileAs(text, name) {
    const window = BrowserWindow.getFocusedWindow()
    const options = { title: 'Save SQL file', defaultPath: /\.sql$/i.test(name) ? name : `${name.replace(/[\\/:*?"<>|]/g, '_')}.sql`, filters: [{ name: 'SQL', extensions: ['sql'] }] }
    const r = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options)
    if (r.canceled || !r.filePath) return null
    const format = { encoding: 'utf-8' as const, bom: false, eol: (process.platform === 'win32' ? '\r\n' : '\n') as '\n' | '\r\n' }
    rememberChosenSqlFile(r.filePath)
    const mtimeMs = await writeSqlFile(r.filePath, text, format, { force: true })
    return { path: r.filePath, name: basename(r.filePath), format, mtimeMs }
  },
  sqlFileTime: (path) => sqlFileTime(path),
  saveDiagramPdf: (request) => saveDiagramPdf(request),
  async saveImageFile(dataUrl, name) {
    const ext = extname(name).slice(1).toLowerCase() === 'svg' ? 'svg' : 'png'
    const window = BrowserWindow.getFocusedWindow()
    const options = { title: 'Save image', defaultPath: name, filters: [{ name: ext === 'svg' ? 'SVG image' : 'PNG image', extensions: [ext] }] }
    const r = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options)
    if (r.canceled || !r.filePath) return null
    const comma = dataUrl.indexOf(',')
    const meta = dataUrl.slice(0, comma)
    const body = dataUrl.slice(comma + 1)
    await writeFile(r.filePath, meta.endsWith(';base64') ? Buffer.from(body, 'base64') : Buffer.from(decodeURIComponent(body), 'utf8'))
    return r.filePath
  },
  async importDdlFile() {
    const window = BrowserWindow.getFocusedWindow()
    const options = {
      title: 'Import tables',
      properties: ['openFile' as const],
      filters: [
        { name: 'SQL, Prisma, Mermaid, drawDB or MySQL Workbench', extensions: ['sql', 'ddl', 'txt', 'prisma', 'mmd', 'mermaid', 'md', 'json', 'ddb', 'mwb'] },
        { name: 'All files', extensions: ['*'] },
      ],
    }
    const r = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
    if (r.canceled || !r.filePaths[0]) return null
    const path = r.filePaths[0]
    rememberChosenPath(path)
    // The format is the file's: its extension, else what its text looks like (a .txt may hold a Prisma schema).
    const source = /\.mwb$/i.test(path) ? '' : await readFile(path, 'utf8')
    if (foreignFormatOf(path, source)) {
      const opened = foreignModelFile(path, await readForeignModel(path))
      return { path, dbml: opened.text, skipped: [], foreign: opened.foreign }
    }
    const { tables, skipped } = await tablesFromDdl(source)
    // The default schemas of the script's database (public, dbo) become the model's default one.
    const own = (schema: string | undefined) => (schema && /^(public|dbo|main)$/i.test(schema) ? undefined : schema)
    const placed = tables.map((t) => ({ ...t, schema: own(t.schema), foreignKeys: t.foreignKeys.map((f) => ({ ...f, refSchema: own(f.refSchema) })) }))
    return { path, dbml: toDbml(placed), skipped }
  },
  isModelFile: async (path) => isForeignModel(checkChosenPath(path)),
  async saveCodeFile(text, name) {
    const window = BrowserWindow.getFocusedWindow()
    const ext = extname(name).slice(1).toLowerCase()
    const kinds: Record<string, string> = { prisma: 'Prisma schema', ts: 'TypeScript', py: 'Python' }
    if (!kinds[ext]) throw new Error('Code is saved as .prisma, .ts or .py files')
    // (Only a name to offer: where it goes is the user's choice in the dialog.)
    const options = { title: 'Save code', defaultPath: basename(name), filters: [{ name: kinds[ext]!, extensions: [ext] }] }
    const r = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options)
    if (r.canceled || !r.filePath) return null
    // Only the kind of file the dialog offered: the renderer must not be able to write anything else.
    if (extname(r.filePath).slice(1).toLowerCase() !== ext) throw new Error(`Save it as a .${ext} file`)
    await writeFile(r.filePath, text, 'utf8')
    return r.filePath
  },
  async saveModelFile(text, path, defaultDir, layout) {
    if (!path) {
      const window = BrowserWindow.getFocusedWindow()
      const name = `${(layout?.name ?? 'model').replace(/\.\w+$/, '').replace(/[\\/:*?"<>|]/g, '_') || 'model'}.dbml`
      const options = {
        title: 'Save model',
        defaultPath: defaultDir ? join(defaultDir, name) : name,
        filters: [
          { name: 'DBML', extensions: ['dbml'] },
          { name: 'DeZign for Databases project', extensions: ['dez'] },
          { name: 'DeZign for Databases project, folder based (for Git)', extensions: ['dezproj'] },
        ],
      }
      const r = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options)
      if (r.canceled || !r.filePath) return null
      path = r.filePath
      // Only a file the user just chose in the dialog can become a DeZign project.
      if (['.dez', '.dezproj'].includes(extname(path).toLowerCase())) return exportDezignModel(path, text, layout)
    }
    // Only model files: the renderer must not be able to write anything else.
    if (extname(path).toLowerCase() !== '.dbml') throw new Error('Models are saved as .dbml files')
    await writeFile(path, text, 'utf8')
    return path
  },
  async queryFile(path) {
    if (!path) {
      const window = BrowserWindow.getFocusedWindow()
      const options = {
        title: 'Query a file with SQL',
        properties: ['openFile' as const],
        filters: [
          { name: 'Data files', extensions: ['csv', 'tsv', 'txt', 'parquet', 'json', 'jsonl', 'ndjson', 'xlsx', 'db', 'sqlite', 'sqlite3', 'db3', 'duckdb'] },
          { name: 'All files', extensions: ['*'] },
        ],
      }
      const r = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
      if (r.canceled || !r.filePaths[0]) return null
      path = r.filePaths[0]
      rememberChosenPath(path)
    } else {
      // A path from the renderer is one the user handed to the app (opened with it, dropped, given on the command
      // line): anything else is refused, as for models and projects (chosen-paths.ts).
      path = checkChosenPath(path)
    }
    // A database file opens as its own connection (it used to go through read_csv and fail).
    const database = await databaseFileDriver(path)
    if (database) {
      const same = connections.listConnections().find((c) => c.driver === database && c.filePath === path)
      const saved = same ?? connections.saveConnection({ id: '', name: basename(path), driver: database, filePath: path })
      return { connectionId: saved.id, sql: '', title: basename(path), database: true }
    }
    // One in-memory DuckDB connection serves all ad-hoc file queries.
    const existing = connections.listConnections().find((c) => c.driver === 'duckdb' && !c.filePath && c.group === FILES_GROUP)
    const connection = existing ?? connections.saveConnection({ id: '', name: 'Files (DuckDB)', driver: 'duckdb', group: FILES_GROUP })
    const literal = `'${path.replaceAll("'", "''")}'`
    // SQL nobody confirmed (the AI asked about this file, an agent through MCP) may read the files the user handed
    // to this connection, and no other: kept with the connection (the --mcp child and later runs read them there),
    // the 50 most recent that still exist.
    const files = [path, ...(connection.files ?? []).filter((f) => f !== path && existsSync(f))].slice(0, 50)
    if (JSON.stringify(files) !== JSON.stringify(connection.files ?? [])) connections.saveConnection({ ...connection, files })
    db.allowFiles(connection.id, [path])
    const ext = extname(path).slice(1).toLowerCase()
    const reader =
      ext === 'parquet' ? `read_parquet(${literal})`
      : ext === 'json' || ext === 'jsonl' || ext === 'ndjson' ? `read_json(${literal})`
      : ext === 'xlsx' ? `read_xlsx(${literal})`
      : `read_csv(${literal}${await csvOptions(path)})`
    return { connectionId: connection.id, sql: `SELECT *\nFROM ${reader}\nLIMIT 1000;\n`, title: basename(path) }
  },
  async compareData(request) {
    await Promise.all([ensureConnected(request.source.connectionId), ensureConnected(request.target.connectionId)])
    return compareTableData(db, request)
  },
  async cancelQuery(runId) {
    running.get(runId)?.abort()
  },
  async releaseSession(connectionId, session) {
    forgetEditorSession(connectionId, session)
    await db.releaseSession(connectionId, session)
  },
  async transactionState(connectionId, session) {
    if (!db.isOpen(connectionId)) return null
    return (await db.transactionState(connectionId, session)) ?? null
  },
  async openTransactions() {
    return openTransactions(db)
  },
  async whoBlocks(connectionId, session) {
    if (!db.isOpen(connectionId)) return { ids: [], sessions: [] }
    return whoBlocks(db, connectionId, session).catch(() => ({ ids: [], sessions: [] }))
  },
  async endTransaction(connectionId, session, action) {
    // Never reconnect for this: a new connection has no transaction to end.
    if (!db.isOpen(connectionId)) return 'none'
    return (await db.endTransaction(connectionId, session, action)) ?? 'none'
  },

  async profileColumn(request) {
    await ensureConnected(request.connectionId)
    return track(request.runId, (signal) => db.profileColumn(request.connectionId, { table: request.table, column: request.column, filter: request.filter, session: request.session, signal }))
  },
  async fetchTable(request) {
    await ensureConnected(request.connectionId)
    return track(request.runId, (signal) =>
      db.fetchTable(request.connectionId, {
        table: request.table,
        filter: request.filter,
        sort: request.sort,
        limit: request.limit,
        offset: request.offset,
        signal,
        session: request.session,
      }),
    )
  },
  async countTable(request) {
    await ensureConnected(request.connectionId)
    return track(request.runId, (signal) =>
      db.countTable(request.connectionId, { table: request.table, filter: request.filter, signal, session: request.session }),
    )
  },
  async tableQuerySql(request) {
    await ensureConnected(request.connectionId)
    return db.tableQuerySql(request.connectionId, { table: request.table, filter: request.filter, sort: request.sort, columns: request.columns })
  },
  async importPreview(path, delimiter) {
    const data = await readImportFile(path, delimiter, 50)
    return { format: data.format, delimiter: data.delimiter, encoding: data.encoding, rows: data.rows.slice(0, 51), totalRows: ('totalRows' in data ? data.totalRows : undefined) ?? data.rows.length }
  },
  async importFile(request) {
    await ensureConnected(request.connectionId)
    const dialect = db.driver(request.connectionId).dialect
    const imported = (count: number) => {
      library.addHistory({
        connectionId: request.connectionId,
        sql: `-- Imported ${count} rows from ${basename(request.path)} into ${qualify(dialect, request.table)}`,
        executedAt: new Date().toISOString(),
        durationMs: 0,
        rowCount: count,
        source: 'import',
      })
      return count
    }
    if (/\.parquet$/i.test(request.path)) {
      // Streamed: one chunk of the file in memory at a time, all of it in one transaction.
      const counted = { rows: 0 }
      await db.transactionBatches(request.connectionId, parquetInsertBatches(request.path, { ...request, dialect }, counted))
      return imported(counted.rows)
    }
    const data = await readImportFile(request.path, request.delimiter)
    const rows = request.hasHeader ? data.rows.slice(1) : data.rows
    const used = request.mapping.map((target, i) => ({ target, i })).filter((m): m is { target: string; i: number } => !!m.target)
    if (!used.length) throw new Error('Map at least one column')
    const statements = buildBatchInserts(
      request.table,
      used.map((m) => m.target),
      rows.map((r) => used.map((m) => r[m.i] ?? null)),
      dialect,
      { emptyAsNull: request.emptyAsNull },
    )
    if (request.replace) statements.unshift({ sql: `DELETE FROM ${qualify(dialect, request.table)}`, params: [] })
    await db.transactionRaw(request.connectionId, statements)
    return imported(rows.length)
  },
  async previewChanges(connectionId, table, changes) {
    const dialect = getDialect(connections.getConnection(connectionId).driver)
    return buildChangeStatements(table, changes, dialect).map((q) => inlineParams(q, dialect, modesOf(connectionId)))
  },
  async applyChanges(connectionId, table, changes, session) {
    await ensureConnected(connectionId)
    if (session && db.config(connectionId).manualCommit) trackEditorSession(connectionId, session)
    const affected = await db.applyChanges(connectionId, table, changes, { session })
    const dialect = getDialect(connections.getConnection(connectionId).driver)
    for (const q of buildChangeStatements(table, changes, dialect)) {
      library.addHistory({
        connectionId,
        sql: inlineParams(q, dialect, modesOf(connectionId)),
        executedAt: new Date().toISOString(),
        durationMs: 0,
        source: 'grid',
      })
    }
    return affected
  },

  async listHistory(connectionId, search, limit) {
    return library.listHistory(connectionId, search, limit)
  },
  async clearHistory(connectionId) {
    library.clearHistory(connectionId)
  },
  async listSavedQueries() {
    return [...library.listSavedQueries(), ...(await kbQueries.listKnowledgeQueries())]
  },
  async saveQuery(query) {
    if (query.id && kbQueries.isKnowledgeQuery(query.id)) return kbQueries.saveKnowledgeQuery({ ...query, id: query.id })
    return library.saveQuery(query)
  },
  async deleteSavedQuery(id) {
    if (kbQueries.isKnowledgeQuery(id)) await kbQueries.deleteKnowledgeQuery(id)
    else library.deleteSavedQuery(id)
  },
  async shareSavedQuery(id, connectionId) {
    return kbQueries.shareQuery(id, connectionId)
  },
  async unshareSavedQuery(id) {
    return kbQueries.unshareQuery(id)
  },
  async listDashboards(connectionId) {
    return dashboards.listDashboards(connectionId)
  },
  async saveDashboard(dashboard) {
    return dashboards.saveDashboard(dashboard)
  },
  async shareDashboard(id) {
    return dashboards.shareDashboard(id)
  },
  async unshareDashboard(id) {
    return dashboards.unshareDashboard(id)
  },
  async deleteDashboard(id) {
    await dashboards.deleteDashboard(id)
  },
  async listDiagrams(connectionId) {
    return library.listDiagrams(connectionId)
  },
  async saveDiagram(diagram) {
    return library.saveDiagram(diagram)
  },
  async deleteDiagram(id) {
    library.deleteDiagram(id)
  },
  async listChangeSets(connectionId) {
    return library.listChangeSets(connectionId)
  },
  async saveChangeSet(changeSet) {
    return library.saveChangeSet(changeSet)
  },
  async deleteChangeSet(id) {
    library.deleteChangeSet(id)
  },

  async exportResult(request) {
    const path = await askSavePath(request.format, request.defaultName)
    if (!path) return null
    const dialect = request.connectionId ? getDialect(connections.getConnection(request.connectionId).driver) : undefined
    const writer = createExportWriter(path, request.format, request.result.fields, { tableName: request.tableName, dialect, csvDelimiter: csvDelimiter(), modes: modesOf(request.connectionId) })
    await writer.writeRows(request.result.rows)
    await writer.close()
    return path
  },
  async exportResults(request) {
    const path = await askSavePath(request.format, request.defaultName, request.format !== 'xlsx')
    if (!path) return null
    const dialect = request.connectionId ? getDialect(connections.getConnection(request.connectionId).driver) : undefined
    await exportResultSet(path, request.format, request.results, { dialect, csvDelimiter: csvDelimiter() })
    return path
  },
  async exportTable(request) {
    const path = await askSavePath(request.format, request.table.name)
    if (!path) return null
    await ensureConnected(request.connectionId)
    const dialect = db.driver(request.connectionId).dialect
    const batch = 5000
    let offset = 0
    let writer: ReturnType<typeof createExportWriter> | undefined
    // Page through the table so exports of any size use constant memory.
    for (;;) {
      const page = await db.fetchTable(request.connectionId, {
        table: request.table,
        filter: request.filter,
        sort: request.sort,
        limit: batch,
        offset,
        session: request.session,
      })
      writer ??= createExportWriter(path, request.format, page.result.fields, {
        tableName: qualify(dialect, request.table),
        dialect,
        csvDelimiter: csvDelimiter(),
        modes: modesOf(request.connectionId),
      })
      await writer.writeRows(page.result.rows)
      offset += page.result.rows.length
      if (page.result.rows.length < batch) break
    }
    await writer?.close()
    return path
  },
  async exportQuery(request) {
    const path = await askSavePath(request.format, request.defaultName)
    if (!path) return null
    await ensureConnected(request.connectionId)
    const dialect = db.driver(request.connectionId).dialect
    let writer: ReturnType<typeof createExportWriter> | undefined
    let rows = 0
    try {
      for await (const batch of db.streamQuery(request.connectionId, request.sql.trim().replace(/;\s*$/, ''))) {
        writer ??= createExportWriter(path, request.format, batch.fields, { tableName: request.defaultName, dialect, csvDelimiter: csvDelimiter(), modes: modesOf(request.connectionId) })
        await writer.writeRows(batch.rows)
        rows += batch.rows.length
      }
    } finally {
      await writer?.close()
    }
    return { path, rows }
  },
  async pickFile(options) {
    const window = BrowserWindow.getFocusedWindow()
    if (options.save) {
      const r = await dialog.showSaveDialog(window!, { title: options.title, filters: options.filters, defaultPath: options.defaultPath })
      return r.canceled ? null : (r.filePath ?? null)
    }
    const r = await dialog.showOpenDialog(window!, {
      title: options.title,
      filters: options.filters,
      defaultPath: options.defaultPath,
      properties: ['openFile'],
    })
    return r.canceled ? null : (r.filePaths[0] ?? null)
  },
  async pickDirectory(title) {
    const window = BrowserWindow.getFocusedWindow()
    const r = await dialog.showOpenDialog(window!, { title, properties: ['openDirectory', 'createDirectory'] })
    return r.canceled ? null : (r.filePaths[0] ?? null)
  },
  async readTextFile(path) {
    return readFile(path, 'utf8')
  },
  async reportIssue() {
    await shell.openExternal(reportIssueUrl())
  },
  async setMenuContext(context) {
    setMenuContext(context)
  },
  async openExternal(url) {
    if (/^https?:\/\//.test(url)) await shell.openExternal(url)
  },
  async showItemInFolder(path) {
    shell.showItemInFolder(path)
  },

  async kbEnsureFolder(connectionId) {
    const config = connections.getConnection(connectionId)
    if (config.knowledgeBasePath) return config.knowledgeBasePath
    const folder = defaultKnowledgeFolder(config)
    await mkdir(folder, { recursive: true })
    connections.saveConnection({ ...config, knowledgeBasePath: folder })
    return folder
  },
  async kbLocation(connectionId) {
    return knowledgeLocation(connectionId)
  },
  async kbInspectFolder(path) {
    return inspectKnowledgeFolder(path)
  },
  async kbSetLocation(connectionId, target, copy) {
    return setKnowledgeLocation(connectionId, target, copy)
  },
  async kbIssues(connectionId) {
    await ensureConnected(connectionId)
    return staleKnowledge(knowledge(connectionId), await db.schema(connectionId))
  },
  async kbList(connectionId) {
    return knowledge(connectionId).list()
  },
  async kbListSql(connectionId, folder) {
    if (folder !== 'tools' && folder !== 'queries') throw new Error('Unknown folder')
    return (await knowledge(connectionId).listSql(folder)).map((f) => f.path)
  },
  async kbReadSql(connectionId, path) {
    if (!/^(tools|queries)\/.+\.sql$/i.test(path)) throw new Error('Not a SQL file of the knowledge base')
    return knowledge(connectionId).readText(path)
  },
  async kbRead(connectionId, path) {
    return (await knowledge(connectionId).read(path)).content
  },
  async kbWrite(connectionId, path, content) {
    const saved = await knowledge(connectionId).write(path, content)
    // Relations may have changed: refresh lazily.
    if (db.isOpen(connectionId)) void db.schema(connectionId, true).catch(() => {})
    return saved
  },
  async kbDelete(connectionId, path) {
    await knowledge(connectionId).remove(path)
  },
  async listAiModels(provider) {
    return listModels(provider)
  },
  async testAiProvider(provider) {
    return testProvider(provider)
  },
  async aiChat(request) {
    // Runs in the background; progress arrives as 'ai:event' messages.
    startChat(request)
  },
  async aiWriteSql(connectionId, request, sql, selection) {
    const config = connections.getConnection(connectionId)
    if (aiAccess(config).access === 'off') throw new Error('AI is turned off for this connection')
    await ensureConnected(connectionId)
    const snapshot = await db.schema(connectionId)
    let notes: string | undefined
    if (config.knowledgeBasePath) {
      const hits = await knowledge(connectionId).search(request, 3).catch(() => [])
      notes = hits.map((h) => `${h.title}: ${h.excerpt}`).join('\n') || undefined
    }
    const { system, prompt } = writeSqlPrompt({ driver: config.driver, dialectName: DIALECT_NAMES[config.driver], request, schema: schemaOverview(snapshot), sql, selection, notes })
    return extractSql(await completeText(system, prompt))
  },
  async aiSuggestFilter(connectionId, table, request) {
    const config = connections.getConnection(connectionId)
    if (aiAccess(config).access === 'off') throw new Error('AI is turned off for this connection')
    await ensureConnected(connectionId)
    const info = await db.findTable(connectionId, table)
    if (!info) throw new Error('Table not found')
    const { system, prompt } = filterPrompt(info, request)
    return sanitizeFilter(extractJson(await completeText(system, prompt)), info)
  },
  async listAiChats(connectionId, query) {
    return listChats(connectionId, query)
  },
  async getAiChat(id) {
    return getChat(id)
  },
  async saveAiChat(chat) {
    saveChat(chat)
  },
  async renameAiChat(id, title) {
    renameChat(id, title)
  },
  async deleteAiChat(id) {
    deleteChat(id)
  },
  async cancelAiChat(chatId) {
    cancelChat(chatId)
  },
  async respondAiApproval(id, answer) {
    respondApproval(id, answer)
  },

  async loadWorkspace() {
    return library.loadWorkspace()
  },
  async saveWorkspace(state) {
    library.saveWorkspace(state)
  },
}

/** The .pgpass password for a PostgreSQL connection, as libpq would find it. */
function readPgpassPassword(config: ConnectionConfig): string | undefined {
  const file = process.env.PGPASSFILE ?? (process.platform === 'win32' ? join(app.getPath('appData'), 'postgresql', 'pgpass.conf') : join(homedir(), '.pgpass'))
  try {
    return existsSync(file) ? pgpassLookup(readFileSync(file, 'utf8'), config) : undefined
  } catch {
    return undefined
  }
}

/** SQLite or DuckDB for a database file (by extension, or SQLite's header for other names); undefined for data files. */
async function databaseFileDriver(path: string): Promise<'sqlite' | 'duckdb' | undefined> {
  const ext = extname(path).slice(1).toLowerCase()
  if (ext === 'duckdb') return 'duckdb'
  if (['db', 'sqlite', 'sqlite3', 'db3'].includes(ext)) return 'sqlite'
  if (['csv', 'tsv', 'txt', 'parquet', 'json', 'jsonl', 'ndjson', 'xlsx'].includes(ext)) return undefined
  try {
    const handle = await open(path, 'r')
    try {
      const head = Buffer.alloc(16)
      await handle.read(head, 0, 16, 0)
      return head.toString('latin1') === 'SQLite format 3\0' ? 'sqlite' : undefined
    } finally {
      await handle.close()
    }
  } catch {
    return undefined
  }
}
