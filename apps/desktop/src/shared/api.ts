import type {
  ConnectionConfig,
  ConnectionProposal,
  CopiedTable,
  CopyProgress,
  ColumnProfile,
  StorageReport,
  TopQueries,
  DefinedObject,
  AiPermissions,
  DataCompareResult,
  CanonicalCheck,
  CheckInfo,
  DesignTable,
  DezignChange,
  DezignLeftOut,
  DezignScripting,
  DezignSqlObject,
  DezignUserProperty,
  DezignLabel,
  DriverId,
  LeftOutKind,
  ModelFormat,
  Grant,
  Principal,
  ExplainResult,
  FilterGroup,
  FilterNode,
  QueryResult,
  RowChange,
  SchemaSnapshot,
  ServerInfo,
  SessionActivity,
  SortSpec,
  StatementOutcome,
  TablePage,
  TableRef,
  TransactionState,
  CellValue,
  PluginConnectionInfo,
  PluginErrorCode,
  PluginManifest,
  PluginWhen,
} from '@dbmastermind/core'

export type ThemePreference = 'system' | 'light' | 'dark'

/** How a .sql file is written back: its line endings and BOM (always UTF-8; a Windows-1250 file becomes UTF-8). */
export interface SqlFileFormat {
  /** Written back in the same encoding (a code page file becomes UTF-8 only for text the code page can't hold). */
  encoding: 'utf-8' | 'utf-16le' | 'utf-16be' | 'windows-1250' | 'windows-1252'
  bom: boolean
  eol: '\n' | '\r\n'
}

/** A .sql file opened in a query tab. */
export interface SqlFile {
  path: string
  name: string
  text: string
  format: SqlFileFormat
  mtimeMs: number
}

export interface AppInfo {
  version: string
  platform: NodeJS.Platform
  portable: boolean
  dataDir: string
  /** How an agent launches this app as a stdio MCP server. */
  mcpCommand: { command: string; args: string[]; issue?: 'store' | 'temporary' }
  /** No keychain to encrypt with: saved passwords and keys are only obfuscated. */
  weakSecrets?: boolean
  /** Why: Linux without GNOME Keyring or KWallet, or a Mac user without a login keychain. */
  weakSecretsReason?: 'keyring' | 'mac-keychain'
  /** Set when an organization's managed configuration file is in effect. */
  managed?: ManagedInfo
}

/** What an IT department (or whoever prepared the app folder) enforces through `dbmastermind-managed.json`. */
export interface ManagedPolicies {
  /** false: the AI assistant, inline AI and AI filters are off on every connection. */
  allowAi?: boolean
  /** Only these AI providers can be used. */
  allowedAiProviders?: AiProviderId[]
  /** Upper limit for what AI may see. */
  maxAiDataSharing?: AiDataSharing
  /** false: agents can't use DB Mastermind as an MCP server (stdio or HTTP). */
  allowMcp?: boolean
  /** false: agents can only read through MCP. */
  allowMcpWrites?: boolean
  /** No check for new versions on GitHub. */
  disableUpdateCheck?: boolean
  /** false: no plugin loads, and none can be installed. */
  allowPlugins?: boolean
  /** Only plugins with these ids may be installed or run. */
  allowedPlugins?: string[]
}

export interface ManagedInfo {
  path: string
  policies: ManagedPolicies
  connections: number
  /** The file couldn't be read; AI, MCP and plugins are off until it's fixed. */
  error?: string
}

export type McpClientId = 'claude-code' | 'claude-desktop' | 'codex' | 'cursor' | 'vscode'

export interface McpClientStatus {
  id: McpClientId
  label: string
  /** The config file DB Mastermind edits for this client. */
  path: string
  installed: boolean
  /** The config already has a `dbmastermind` server. */
  configured: boolean
}

export type AiProviderId = 'anthropic' | 'openai' | 'openrouter' | 'azure' | 'gemini' | 'ollama' | 'openai-compatible' | 'claude-code' | 'codex'

export interface AiProviderSettings {
  id: AiProviderId
  enabled: boolean
  apiKey?: string
  baseUrl?: string
  model?: string
  /** Azure deployment / resource name. */
  resourceName?: string
}

export type AiDataSharing = 'schema' | 'schema-and-samples' | 'full'

export interface AiSettings {
  activeProvider?: AiProviderId
  providers: AiProviderSettings[]
  dataSharing: AiDataSharing
  /** Permissions of connections that don't set their own (Settings → AI permissions). */
  defaults?: AiPermissions
  /** Allow the assistant to run read-only queries without asking each time. */
  autoRunReadQueries: boolean
}

/** An assistant chat kept between sessions; messages are the renderer's own format. */
export interface AiStoredChat {
  id: string
  connectionId: string
  title: string
  updatedAt: string
  messages: unknown[]
}

export interface AiChatSummary {
  id: string
  title: string
  updatedAt: string
  messageCount: number
  /** When searching: the text around the first match. */
  snippet?: string
}

export interface McpSettings {
  enabled: boolean
  port: number
  token: string
  allowWrites: boolean
}

/** Editor snippet: typing `trigger` offers `body`, whose `${name}` fields are filled in with Tab. */
export interface Snippet {
  trigger: string
  name: string
  body: string
}

export interface AppSettings {
  theme: ThemePreference
  /** Stronger text and border colors; 'system' follows the OS "increase contrast" setting. */
  contrast?: 'system' | 'normal' | 'high'
  /** Accent color or one of the playful looks (renderer lib/looks.ts); violet when unset. */
  look?: string
  /** For a look with a font of its own: 'standard' keeps the app's usual font. */
  lookFont?: 'look' | 'standard'
  /** Compact: denser rows in tables and the explorer. */
  density?: 'comfortable' | 'compact'
  /** What the tab strip does with more tabs than fit: scroll (default) or shrink the inactive ones down to a readable floor. */
  tabOverflow?: 'scroll' | 'shrink'
  language: 'en' | 'cs'
  pageSize: number
  maxResultRows: number
  editorFontSize: number
  confirmDangerousStatements: boolean
  showSystemSchemas: boolean
  nullDisplay: string
  dateFormat: 'iso' | 'locale'
  /** CSV separator; Excel in Czech (and much of Europe) expects semicolons. Unset: by the app's language. */
  csvDelimiter?: ',' | ';'
  /** Background checks for new versions on GitHub (default on). Help → Check for Updates works either way. */
  checkForUpdates?: boolean
  ai: AiSettings
  mcp: McpSettings
  /** User snippets (built-ins are always available unless overridden by trigger). */
  snippets?: Snippet[]
  /** Shared folder with the team's connections, saved queries and knowledge bases. */
  teamFolder?: string
}

/** A backup or restore: the file, or (SQL Server) the statement to run on the server. */
export interface BackupResult {
  path?: string
  bytes?: number
  sql?: string
}

/** Tools whose saved connections can be imported. */
export type ImportSourceId =
  | 'beekeeper'
  | 'dbeaver'
  | 'datagrip'
  | 'pgadmin'
  | 'ssms'
  | 'azuredatastudio'
  | 'workbench'
  | 'heidisql'
  | 'navicat'
  | 'sqldeveloper'
  | 'dbvisualizer'
  | 'tableplus'
  | 'sequelace'
  | 'sqltools'
  | 'pgpass'

export interface TeamStatus {
  folder?: string
  /** Set by the managed configuration: users can't change it. */
  locked: boolean
  connections: number
  queries: number
  error?: string
}

export interface StoredConnection extends ConnectionConfig {
  createdAt: string
  updatedAt: string
  lastUsedAt?: string
  /** Tables pinned to the top of the explorer, as `schema.table` (or `table`). */
  pinnedTables?: string[]
  /** Schemas hidden from the explorer. */
  hiddenSchemas?: string[]
  /** Comes from the organization's managed configuration: server settings are fixed, it can't be deleted. */
  managed?: boolean
  /** Comes from the team folder's connections.json (kept in sync with it). */
  team?: boolean
  /** Team connection whose knowledge base this user pointed to another folder (applies only to them). */
  knowledgeBaseLocal?: boolean
  /** AI is turned off for it by the managed configuration or the team folder (listings only, never saved). */
  aiLockedOff?: boolean
}

/** Where a connection's knowledge base lives, for the knowledge base header and the connection form. */
export interface KbLocation {
  path?: string
  /** this-computer: the app's data folder · team-folder: inside the team folder · folder: a folder the user chose. */
  place: 'none' | 'this-computer' | 'team-folder' | 'folder'
  notes: number
  /** Other connections using the same folder. */
  sharedWith: string[]
  team: boolean
  /** A team connection pointed elsewhere for this user only. */
  personal: boolean
  /** The team folder's own knowledge base of a team connection. */
  teamPath?: string
  canMoveToTeam: boolean
  isDefault: boolean
  /** This computer's folder for it (<data>/knowledge/<name>-<id>). */
  defaultPath: string
}

export type KbTarget = { kind: 'folder'; path: string } | { kind: 'same-as'; connectionId: string } | { kind: 'team' } | { kind: 'default' }

export type ExplorerPrefs = Pick<StoredConnection, 'pinnedTables' | 'hiddenSchemas'>

export interface HistoryEntry {
  id: string
  connectionId: string
  sql: string
  executedAt: string
  durationMs: number
  rowCount?: number
  error?: string
  /** Where the statement came from; missing = the SQL editor. */
  source?: 'editor' | 'grid' | 'import' | 'ai' | 'mcp'
  /** A script run as a whole: how many statements `sql` holds (one entry per run, not per statement). */
  statements?: number
}

/** A named subset of tables with its own layout ("Sales", "Billing"…). */
/** Schema designer changes saved under a name, to continue or apply later (e.g. in the next release window). */
export interface ChangeSet {
  id: string
  connectionId: string
  name: string
  /** Designer drafts by node key, as in the diagram tab. */
  design: Record<string, DesignTable>
  createdAt: string
}

/** What a diagram's tables show (from a DeZign diagram: its display level, data type display and hidden columns). */
export interface DiagramDisplay {
  columns: 'all' | 'keys' | 'primary' | 'none' | 'first10' | 'first20'
  types: 'none' | 'type' | 'domain'
  /** Columns hidden in a table's box, by table key. */
  hidden?: Record<string, string[]>
  /** How relationships are drawn: crow's feet (default) or IDEF1X (DeZign's diagram notation). */
  notation?: 'crow' | 'idef1x'
}

/** A captioned frame behind the tables of a diagram (read from the model's source; not edited here). */
export interface DiagramBox {
  id: string
  title: string
  x: number
  y: number
  w: number
  h: number
}

/** A sticky note on an ER diagram. */
export interface DiagramNote {
  id: string
  text: string
  x: number
  y: number
}

export interface SavedDiagram {
  id: string
  connectionId: string
  name: string
  /** Table keys as "schema.table" ("" schema for engines without schemas). */
  tables: string[]
  positions?: Record<string, { x: number; y: number }>
  /** Table header colors (series palette index 1–8) by table key. */
  colors?: Record<string, number>
  notes?: DiagramNote[]
  /** Stored in the team folder (`diagrams/*.json`); when saving, writes it there. */
  team?: boolean
  createdAt: string
  updatedAt: string
}

/** A query result pinned to a dashboard, shown as a chart (or a table when `chart` is null). */
export interface DashboardTile {
  id: string
  title: string
  sql: string
  /** Columns by index; `xName` / `yNames` by name win when the result has them (a knowledge base file names them). */
  chart: { kind: 'bar' | 'line' | 'scatter'; x: number; ys: number[]; xName?: string; yNames?: string[] } | null
  /** Grid columns the tile spans (1 or 2). */
  span: 1 | 2
  /** A knowledge base file's own text before and after the tile's SQL, kept as it is. */
  before?: string
  after?: string
}

export interface Dashboard {
  id: string
  connectionId: string
  name: string
  tiles: DashboardTile[]
  /** Auto-refresh period in seconds; 0 = off. */
  refreshSeconds: number
  createdAt: string
  updatedAt: string
  /** In the connection's knowledge base (`dashboards/<name>.md`), shared with everyone who uses it; else on this computer. */
  shared?: boolean
  /** A knowledge base file that can't be read as a dashboard: what is wrong (it is listed, nothing runs). */
  problem?: string
  /** A knowledge base file's text between the title and the first tile. */
  intro?: string
}

export interface SavedQuery {
  id: string
  name: string
  sql: string
  connectionId?: string
  folder?: string
  description?: string
  createdAt: string
  updatedAt: string
  /** In the connection's knowledge base (`queries/…/<name>.sql`), shared with the team. */
  shared?: boolean
  /** A shared file that can't be read: what is wrong (listed, never opened as SQL). */
  problem?: string
}

export type ExportFormat = 'csv' | 'tsv' | 'json' | 'jsonl' | 'sql' | 'markdown' | 'xlsx'

export interface ExportRequest {
  format: ExportFormat
  defaultName: string
  result: Pick<QueryResult, 'fields' | 'rows'>
  /** Target table name for SQL INSERT export. */
  tableName?: string
  connectionId?: string
}

/** Every result of a script at once: Excel gets a sheet per result, other formats a ZIP with a file per result. */
export interface ExportResultsRequest {
  format: ExportFormat
  defaultName: string
  results: (Pick<QueryResult, 'fields' | 'rows'> & { name: string })[]
  connectionId?: string
}

export interface ExportTableRequest {
  format: ExportFormat
  connectionId: string
  table: TableRef
  filter?: FilterNode
  sort?: SortSpec[]
  /** The table tab's session: the file has what the grid shows, uncommitted rows of its transaction too. */
  session?: string
}

export interface RunQueryRequest {
  connectionId: string
  sql: string
  runId: string
  session?: string
  maxRows?: number
  continueOnError?: boolean
  /** Values for `:name` / `?` / `$1` parameters, keyed `name` or `$1`. */
  parameterValues?: Record<string, string | null>
  /** Reads only, in a read-only transaction the database enforces and that is always rolled back (notebook blocks). */
  readOnly?: boolean
}

export interface CompareDataRequest {
  source: { connectionId: string; table: TableRef }
  target: { connectionId: string; table: TableRef }
  keyColumns?: string[]
}

export interface FetchTableRequest {
  connectionId: string
  table: TableRef
  filter?: FilterNode
  sort?: SortSpec[]
  limit: number
  offset: number
  runId?: string
  /** The table tab's id: with manual commit, reads and saves use its own transaction. */
  session?: string
}

export interface ConnectResult {
  serverInfo: ServerInfo
}

export interface KnowledgeFileInfo {
  path: string
  title: string
  size: number
  modifiedAt: string
  tables: string[]
}

export interface ImportPreview {
  format: 'csv' | 'xlsx' | 'json' | 'parquet'
  delimiter?: string
  encoding?: string
  rows: string[][]
  totalRows: number
}

export interface ImportRequest {
  connectionId: string
  table: TableRef
  path: string
  delimiter?: string
  hasHeader: boolean
  /** Target column for each file column; null skips it. */
  mapping: (string | null)[]
  emptyAsNull: boolean
  /** Delete existing rows first (same transaction). */
  replace: boolean
}

export interface AiChatMessage {
  role: 'user' | 'assistant'
  content: string
}

export interface AiChatRequest {
  chatId: string
  /** The connection the chat is about; empty for a chat about a model. */
  connectionId: string
  /**
   * A chat about a model's text, not a database: no connection is opened and the assistant gets no database tools.
   * `name` is how the user knows the model (its file or tab).
   */
  model?: { name: string }
  messages: AiChatMessage[]
  /** `model`: the model's current DBML, for a chat about a model. */
  context?: { sql?: string; table?: string; error?: string; model?: string }
}

export type AiEvent =
  | { chatId: string; type: 'text'; text: string }
  | { chatId: string; type: 'tool-start'; id: string; name: string; input: unknown }
  | { chatId: string; type: 'tool-end'; id: string; output: string; error?: boolean }
  | { chatId: string; type: 'approval'; id: string; kind: 'sql' | 'file'; detail: string }
  | { chatId: string; type: 'usage'; inputTokens: number; outputTokens: number }
  | { chatId: string; type: 'done' }
  | { chatId: string; type: 'error'; message: string; /** AiProblem's code: the window explains it and offers AI settings. */ code?: string }

export interface WorkspaceState {
  tabs: unknown[]
  activeTabId?: string
}

export interface FileFilter {
  name: string
  extensions: string[]
}

/** A model file as DBML text. */
export interface OpenedModelFile {
  path: string
  text: string
  /** A SQL script read as a model (to compare with): statements of it that could not be read. */
  skipped?: number
  /** Set when the file is another tool's model: `path` is then the source, not a file the model saves to. */
  imported?: {
    from: 'dezign'
    tables: number
    /** Table positions of the source's main diagram, keyed `schema.table`. */
    positions: Record<string, { x: number; y: number }>
    leftOut: DezignLeftOut
    /** Colors and text areas of the main diagram. */
    colors: Record<string, number>
    notes: DiagramNote[]
    boxes: DiagramBox[]
    /** What the main diagram's tables show. */
    display?: DiagramDisplay
    /** Views, sequences, procedures and triggers of the source as SQL, and the database they are written for. */
    sqlObjects: DezignSqlObject[]
    /** The custom properties the project defines (DeZign's user defined properties). */
    userProperties?: DezignUserProperty[]
    /** The labels the project defines (DeZign's labels, e.g. PII). */
    labels?: DezignLabel[]
    targetDatabase: string
    /** What the project decides about its scripts: the names of its primary keys, its domains as database types. */
    scripting: DezignScripting
    /** The source's other diagrams (subject areas): which tables each shows and where. */
    diagrams: ModelDiagram[]
    /** Fingerprint of the model as read: saving back is refused when the source has changed since. */
    hash: string
  }
  /**
   * Set when the file is a model of another tool (MySQL Workbench, drawDB, Mermaid, Prisma): it opens as a new,
   * unsaved model and the file is never written.
   */
  foreign?: ForeignModelInfo
}

/** What a model of another tool brought along (and what it could not). */
export interface ForeignModelInfo {
  format: ModelFormat
  tables: number
  relationships: number
  /** The database the model was drawn for, where the file says. */
  database?: DriverId
  /** Table positions, keyed `schema.table` (`.table` without a schema). */
  positions: Record<string, { x: number; y: number }>
  /** Table colors (series palette index 1–8). */
  colors: Record<string, number>
  notes: DiagramNote[]
  boxes: DiagramBox[]
  diagrams: ModelDiagram[]
  leftOut: Partial<Record<LeftOutKind, number>>
}

/** A named diagram of a model: a subset of its tables with their own layout. */
export interface ModelDiagram {
  id: string
  name: string
  /** Table keys, `schema.table`. */
  tables: string[]
  positions: Record<string, { x: number; y: number }>
  /** Table colors (series palette index 1–8) by table key. */
  colors?: Record<string, number>
  notes?: DiagramNote[]
  boxes?: DiagramBox[]
  display?: DiagramDisplay
}

export interface DiagramPdfRequest {
  /** The diagram as an SVG data URL (as exported for an SVG file). */
  svg: string
  name: string
  /** Size of the whole diagram in CSS pixels at 100 % zoom. */
  width: number
  height: number
  /** One page (shrunk to fit), or as many A4 pages as the diagram needs at full size. */
  pages: 'one' | 'many'
}

/** What an export of a model to another tool's format takes besides the model itself. */
export interface ModelExportLayout {
  positions?: Record<string, { x: number; y: number }>
  /** Schema the window puts schema-less tables under (keys of `positions`). */
  defaultSchema?: string
  /** Engine of the model's database, when it has one. */
  driver?: DriverId
  /** Name offered in the save dialog. */
  name?: string
}

/** A version archived in a model's project (DeZign keeps them in the project). */
export interface ModelVersion {
  /** Handle for `openModelVersion`. */
  id: string
  number: string
  label: string
  date: string
  comments: string
}

export interface DezignSaveRequest {
  /** The `.dez` or `.dezproj` the model was opened from. */
  path: string
  /** The edited model (DBML). */
  text: string
  hash: string
  positions?: Record<string, { x: number; y: number }>
  /** Text areas and table colors (palette index) of the main diagram. */
  notes?: DiagramNote[]
  colors?: Record<string, number>
  /**
   * The notes and colors given are everything the diagrams should have (a tab that loaded them from the source).
   * Without it only edits of existing notes are saved: a tab from before they were loaded has none to compare.
   */
  layout?: boolean
  diagrams?: ModelDiagram[]
  /** What the main diagram's tables show. */
  display?: DiagramDisplay
  /** The main diagram's frames (group boxes), all of them. */
  boxes?: DiagramBox[]
  /** Diagrams of the project to take out of it (ids). */
  removedDiagrams?: string[]
  /** The project's domains as the model lists them: changed types and new ones are written. */
  domains?: { name: string; dataType: string; was?: string }[]
  /** Domains taken out of the project (never one a column follows). */
  removeDomains?: string[]
  /** Tables renamed here (`schema.table` in the project → now). */
  renamedTables?: Record<string, string>
  /** The code of the project's views by id: a changed one is written. */
  views?: { id: string; code: string }[]
  /** Another database for the project (DeZign's id, e.g. `postgresql16`): written into it with the model's types. */
  targetDatabase?: string
  /** The project's triggers, procedures and sequences as edited (new ones without an id): the differences are written. */
  sqlObjects?: DezignSqlObject[]
  /** The project's scripts before and after a CREATE and an ALTER script: written where they differ. */
  scripts?: { create?: [string, string]; alter?: [string, string] }
  /** Schema the window puts schema-less tables under (keys of `positions`). */
  defaultSchema?: string
  /** Only report what would change. */
  dryRun?: boolean
}

export interface DezignSaveOutcome {
  changes: DezignChange[]
  written: number
  deleted: number
  /** Folder with copies of the files as they were before this save. */
  backup?: string
  /** Fingerprint of the saved model, for the next save. */
  hash: string
}

/** Everything the renderer can ask the main process to do. */
export interface MastermindApi {
  getAppInfo(): Promise<AppInfo>
  getSettings(): Promise<AppSettings>
  updateSettings(patch: Partial<AppSettings>): Promise<AppSettings>

  listConnections(): Promise<StoredConnection[]>
  saveConnection(config: ConnectionConfig): Promise<StoredConnection>
  /** Updates explorer preferences (pins, hidden schemas) without touching or reconnecting the connection. */
  setExplorerPrefs(id: string, prefs: ExplorerPrefs): Promise<void>
  deleteConnection(id: string): Promise<void>
  duplicateConnection(id: string): Promise<StoredConnection>
  testConnection(config: ConnectionConfig): Promise<ServerInfo>
  /**
   * `password` is used for this connection (asked for when none is saved or it was rejected), saved if `save`.
   * `quiet`: the background retry; a password command runs only once the server answers.
   */
  connect(id: string, password?: { value: string; save: boolean }, options?: { quiet?: boolean }): Promise<ConnectResult>
  disconnect(id: string): Promise<void>
  isConnected(id: string): Promise<boolean>
  parseConnectionString(text: string): Promise<Partial<ConnectionConfig>>
  /** Writes the full statement history of a connection (or all) to CSV; returns the path or null. */
  exportHistory(connectionId?: string): Promise<string | null>
  /** State of the local HTTP MCP endpoint (Settings → MCP server). */
  mcpHttpStatus(): Promise<{ running: boolean; error?: string; url: string }>
  /** Backs the database up to a file (pg_dump, mysqldump, SQLite/DuckDB copy); SQL Server returns the BACKUP statement. */
  backupDatabase(connectionId: string): Promise<BackupResult | null>
  /** Restores a backup file into the database (replaces its contents); SQL Server returns the RESTORE statement. */
  restoreDatabase(connectionId: string): Promise<BackupResult | null>
  /** Checks for a new version now (Help → Check for Updates). */
  checkForUpdatesNow(): Promise<
    { state: 'up-to-date' | 'downloading' | 'ready'; version: string } | { state: 'available'; version: string; url: string } | { state: 'store'; url: string } | { state: 'administrator'; version: string; url: string } | { state: 'disabled' | 'development' | 'offline' }
  >
  /** AI tools defined in the connection's knowledge base (tools/*.sql) and files that aren't valid tools. */
  listTeamTools(connectionId: string): Promise<{ tools: { name: string; description: string; params: string[] }[]; errors: string[] }>
  /** Writes a commented tools/*.sql template into the knowledge base; returns its path. */
  createTeamTool(connectionId: string): Promise<string>
  /** Restarts the app into a downloaded update. */
  installUpdate(): Promise<void>
  /** The team folder in use and what it shares. */
  teamStatus(): Promise<TeamStatus>
  /** Picks a team folder (dialog when `path` is undefined; null clears it). */
  setTeamFolder(path?: string | null): Promise<TeamStatus>
  /** Writes a connection (without passwords) to the team folder's connections.json. */
  addConnectionToTeam(id: string): Promise<void>
  /** Removes a connection from the team folder's connections.json (it stays on this computer). */
  removeConnectionFromTeam(id: string): Promise<void>
  /** Which agent apps are installed and already know about DB Mastermind. */
  mcpClients(): Promise<McpClientStatus[]>
  /** Adds DB Mastermind to an agent app's MCP config (keeping a `.bak` copy); returns the changed file. */
  /** The trusted host key fingerprint of an SSH server (remembered on first connect), if any. */
  sshHostKey(host: string, port?: number): Promise<string | null>
  forgetSshHostKey(host: string, port?: number): Promise<void>
  addToMcpClient(id: McpClientId): Promise<{ path: string; via: 'cli' | 'file'; backup: boolean }>
  /** New connections added, and existing ones that got a missing password from the import. */
  importConnections(source: ImportSourceId | 'file'): Promise<{ added: number; passwords: number }>
  /**
   * Imports the connections a project describes: a folder (its .env files, docker-compose files and
   * prisma/schema.prisma, top level only), a .env file or a compose file (asks for a folder without `path`).
   * Null when cancelled.
   */
  importProjectConnections(path?: string): Promise<{ added: number; passwords: number; found: number; project: string } | null>
  /** Database tools on this computer with saved connections to import, and how many each has. */
  detectImportSources(): Promise<{ id: ImportSourceId; label: string; count: number }[]>
  /** Writes connections without passwords or keys to a JSON file for colleagues; all when `ids` is empty. */
  exportConnections(ids?: string[]): Promise<string | null>
  /** Creates (or reuses) the demo SQLite database with its knowledge base; returns the connection id. */
  createSampleDatabase(): Promise<string>

  getSchema(connectionId: string, refresh?: boolean): Promise<SchemaSnapshot>
  /** How the database would store each check's condition on its table (PostgreSQL), to tell a changed condition. */
  canonicalChecks(connectionId: string, items: { table: TableRef; check: CheckInfo }[]): Promise<CanonicalCheck[]>
  listDatabases(connectionId: string): Promise<string[]>
  /**
   * Another database on the same server, as a connection of its own (its own read-only, color, commit mode and AI
   * permissions): the one that already exists for it, or a copy of this one with that database. Returns its id.
   */
  openDatabase(connectionId: string, database: string): Promise<string>

  runQuery(request: RunQueryRequest): Promise<StatementOutcome[]>
  cancelQuery(runId: string): Promise<void>
  /** `session`: the query tab's, so the plan sees its temp tables, settings and open transaction. */
  explainQuery(connectionId: string, sql: string, analyze?: boolean, session?: string): Promise<ExplainResult>
  /** A view's, function's or procedure's SQL as the database keeps it, ready to run (a table: its generated CREATE). */
  objectDefinition(connectionId: string, object: DefinedObject): Promise<string>
  releaseSession(connectionId: string, session: string): Promise<void>
  /** A query tab's transaction as the database sees it; null when not connected or the database has none to manage. */
  transactionState(connectionId: string, session: string): Promise<TransactionState | null>
  /** While a tab's statement runs: the sessions it waits for on a lock (server ids; this app's own as session keys). */
  whoBlocks(connectionId: string, session: string): Promise<{ ids: string[]; sessions: string[] }>
  /** Every session with an open transaction (the window asks after it was reopened or reloaded). */
  openTransactions(): Promise<{ connectionId: string; session: string; state: TransactionState }[]>
  /** Commit / Roll back of a query tab's open transaction; resolves with the state after it. */
  endTransaction(connectionId: string, session: string, action: 'commit' | 'rollback'): Promise<TransactionState>
  listActivity(connectionId: string): Promise<SessionActivity[]>
  /** Copies tables (structure and data) to another connection; progress on 'copy:progress', stopped by cancelQuery(runId). */
  copyTables(request: { sourceId: string; targetId: string; tables: TableRef[]; targetSchema?: string; mode: 'append' | 'replace'; runId: string }): Promise<CopiedTable[]>
  /** Connections agents proposed (MCP propose_connection) that wait for the user. */
  listConnectionProposals(): Promise<{ file: string; proposal: ConnectionProposal }[]>
  dismissConnectionProposal(file: string): Promise<void>

  /** Installed plugins (docs/specs/plugins.md), in the app's language. */
  listPlugins(): Promise<PluginListing>
  /** The app's open dialog for a `.dbmplugin` file (or, `folder`, a plugin folder); null when cancelled. */
  choosePluginSource(kind: 'file' | 'folder'): Promise<string | null>
  /** Reads and checks a package or folder for the install dialog; nothing is written. */
  inspectPlugin(path: string): Promise<PluginPackageInfo>
  /** `sha256`: what the dialog showed (a file changed since is refused). A folder is used in place. */
  installPlugin(path: string, sha256?: string): Promise<PluginInfo>
  removePlugin(id: string, withData: boolean): Promise<void>
  setPluginEnabled(id: string, enabled: boolean): Promise<void>
  reloadPlugin(id: string): Promise<void>
  /** A development folder's plugin packed into a .dbmplugin the user saves (null: cancelled). */
  packPlugin(id: string): Promise<{ path: string; sha256: string } | null>
  /** Installs a plugin the team folder offers, by its file name; `sha256` is what the user was shown. */
  installTeamPlugin(file: string, sha256: string): Promise<PluginInfo>
  /** The "your team offers" notice was shown for these package hashes. */
  markTeamPluginsSeen(hashes: string[]): Promise<void>
  /** Registers a plugin tab (again after a reload) and gives its frame's URL and context. */
  pluginOpenTab(tab: { tabId: string; pluginId: string; viewId: string; connectionId: string; target?: PluginTarget; payload?: unknown; state?: unknown; visible?: boolean }): Promise<PluginTabOpened>
  /** A call of a plugin frame, relayed as it came: main checks everything. */
  pluginCall(tabId: string, method: string, args: unknown): Promise<PluginCallAnswer>
  pluginCloseTab(tabId: string): Promise<void>
  /** Whether a plugin tab is shown: what only the tab in front may do (clipboard, new tabs, dialogs) depends on it. */
  pluginTabVisible(tabId: string, visible: boolean): Promise<void>
  /** Whether the frame of a plugin tab that never answered is still on its own page (it never loaded the SDK). */
  pluginFrameOnOwnPage(tabId: string): Promise<boolean>
  /** The statements that took the most time (pg_stat_statements, performance_schema, Query stats, v$sqlstats). */
  topQueries(connectionId: string): Promise<TopQueries>
  /** Table and index sizes and indexes nothing used since the statistics started. */
  storageReport(connectionId: string): Promise<StorageReport>
  listPrincipals(connectionId: string): Promise<Principal[]>
  listGrants(connectionId: string, principal: string): Promise<Grant[]>
  stopSession(connectionId: string, sessionId: string, mode: 'cancel' | 'terminate'): Promise<void>
  /** Writes HTML/Markdown documentation of the schema (with knowledge base notes); returns the path or null if cancelled. */
  exportDataDictionary(connectionId: string, format: 'html' | 'markdown', schemas?: string[]): Promise<string | null>
  compareData(request: CompareDataRequest): Promise<DataCompareResult>
  /** Opens a CSV / Parquet / JSON / Excel file for SQL in the built-in DuckDB; asks for the file when `path` is omitted. */
  /** Opens a model file: .dbml, or a DeZign for Databases model (.dez, .dezproj) read as DBML. Asks for it when `path` is omitted. */
  /** `scripts`: a SQL DDL script (a database dump) may be picked too, read as the model it creates. */
  openModelFile(path?: string, defaultDir?: string, options?: { scripts?: boolean }): Promise<OpenedModelFile | null>
  /** Saves a .dbml model; asks where when `path` is omitted. Returns the path, or null if cancelled. */
  /**
   * Saves a model. With `path` it must be a .dbml file; without, the user picks the file and its format: DBML, or
   * a new DeZign for Databases project (.dez) made from the model with `layout`.
   */
  saveModelFile(text: string, path?: string, defaultDir?: string, layout?: ModelExportLayout): Promise<string | null>
  /** Reads a SQL DDL script (pg_dump, mysqldump, SSMS…) into DBML; asks for the file. */
  /** Saves a SQL script (migrations); asks where, suggesting `name`. Returns the path or null. */
  saveSqlFile(text: string, name: string, defaultDir?: string): Promise<string | null>
  /** Reads a .sql file for a query tab; asks for it when `path` is omitted. Null when cancelled. */
  /**
   * `large`: the person agreed to open a file above the size limit. Without it such a file is not read: the answer
   * names it and its size (`tooLarge`, bytes) so the window can ask.
   */
  openSqlFile(path?: string, options?: { large?: boolean }): Promise<SqlFile | { path: string; name: string; tooLarge: number } | null>
  /**
   * Writes a query tab's text back to its file. A file changed on disk since `expectedMtimeMs` is refused
   * (code FILE_CHANGED) unless `force`; a missing one too (FILE_MISSING). Returns the new modification time.
   */
  writeSqlFile(path: string, text: string, format: SqlFileFormat, expectedMtimeMs?: number, force?: boolean): Promise<number>
  /** Saves text as a new .sql file (asks where, suggesting `name`); null when cancelled. */
  saveSqlFileAs(text: string, name: string): Promise<Omit<SqlFile, 'text'> | null>
  /** A file's modification time; null when it no longer exists. */
  sqlFileTime(path: string): Promise<number | null>
  /** Saves a PNG/SVG data URL through a save dialog; null when cancelled. */
  saveImageFile(dataUrl: string, name: string): Promise<string | null>
  /** Prints a diagram to a PDF file; returns the path, or null if cancelled. */
  saveDiagramPdf(request: DiagramPdfRequest): Promise<string | null>
  /** The versions archived in a DeZign project, newest first. */
  listModelVersions(path: string): Promise<ModelVersion[]>
  /** An archived version as a DBML model. */
  /** An archived version of a DeZign project, read like the project itself (its `path` is the project's). */
  openModelVersion(path: string, id: string): Promise<OpenedModelFile>
  /**
   * Archives the DeZign project as it is saved now (DeZign's File → Versions → Archive current version). `hash`
   * is the model the tab opened or last saved: a project that changed on disk since is not archived.
   */
  archiveModelVersion(path: string, request: { label?: string; comments?: string; hash: string }): Promise<{ number: number; label: string }>
  /** Files the app was started with (command line, double-click); each is handed out once. */
  takeOpenedFiles(): Promise<string[]>
  /** Writes an edited model back into the DeZign project it came from. */
  saveDezignModel(request: DezignSaveRequest): Promise<DezignSaveOutcome>
  /**
   * Reads tables for a model from a file: a SQL script (pg_dump, mysqldump, SSMS…), a Prisma schema, a MySQL
   * Workbench model, a drawDB diagram or a Mermaid ER diagram (asks for the file). `foreign` carries the layout and
   * what was left out of the other tools' formats.
   */
  importDdlFile(): Promise<{ path: string; dbml: string; skipped: { sql: string; error: string }[]; foreign?: ForeignModelInfo } | null>
  /** Whether a file handed to the app is a model (a drawDB .json) or data to query (any other .json). */
  isModelFile(path: string): Promise<boolean>
  /** Saves generated code (Prisma, Drizzle, SQLAlchemy, TypeScript) through a save dialog suggesting `name`; null when cancelled. */
  saveCodeFile(text: string, name: string): Promise<string | null>
  /** A data file opens in the built-in DuckDB with a first SELECT; a SQLite/DuckDB database file as its own connection (`database`). */
  queryFile(path?: string): Promise<{ connectionId: string; sql: string; title: string; database?: boolean } | null>

  fetchTable(request: FetchTableRequest): Promise<TablePage>
  countTable(request: Omit<FetchTableRequest, 'limit' | 'offset'>): Promise<number>
  /** The table tab's filter, sort and columns as a SELECT of every row, values written in; nothing runs. */
  tableQuerySql(request: Omit<FetchTableRequest, 'limit' | 'offset' | 'runId' | 'session'> & { columns?: string[] }): Promise<string>
  /** Rows, NULLs, distinct values, min / max and the most common values of a column, with the tab's filter. */
  profileColumn(request: Omit<FetchTableRequest, 'limit' | 'offset' | 'sort'> & { column: string }): Promise<ColumnProfile>
  importPreview(path: string, delimiter?: string): Promise<ImportPreview>
  importFile(request: ImportRequest): Promise<number>
  previewChanges(connectionId: string, table: TableRef, changes: RowChange[]): Promise<string[]>
  applyChanges(connectionId: string, table: TableRef, changes: RowChange[], session?: string): Promise<number[]>

  listHistory(connectionId?: string, search?: string, limit?: number): Promise<HistoryEntry[]>
  clearHistory(connectionId?: string): Promise<void>
  listSavedQueries(): Promise<SavedQuery[]>
  saveQuery(query: Omit<SavedQuery, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }): Promise<SavedQuery>
  deleteSavedQuery(id: string): Promise<void>
  listDiagrams(connectionId: string): Promise<SavedDiagram[]>
  saveDiagram(diagram: Omit<SavedDiagram, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }): Promise<SavedDiagram>
  deleteDiagram(id: string): Promise<void>
  listChangeSets(connectionId: string): Promise<ChangeSet[]>
  saveChangeSet(changeSet: Omit<ChangeSet, 'id' | 'createdAt'>): Promise<ChangeSet>
  deleteChangeSet(id: string): Promise<void>
  listDashboards(connectionId: string): Promise<Dashboard[]>
  saveDashboard(dashboard: Omit<Dashboard, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }): Promise<Dashboard>
  deleteDashboard(id: string): Promise<void>
  /** Shares a dashboard of this computer with the team (a file in the connection's knowledge base). */
  shareDashboard(id: string): Promise<Dashboard>
  /** Keeps a shared dashboard on this computer only (its file leaves the knowledge base). */
  unshareDashboard(id: string): Promise<Dashboard>
  /** Shares a saved query of this computer with the team (a file in the connection's knowledge base). */
  shareSavedQuery(id: string, connectionId: string): Promise<SavedQuery>
  /** Keeps a shared saved query on this computer only (its file leaves the knowledge base). */
  unshareSavedQuery(id: string): Promise<SavedQuery>

  exportResult(request: ExportRequest): Promise<string | null>
  exportResults(request: ExportResultsRequest): Promise<string | null>
  exportTable(request: ExportTableRequest): Promise<string | null>
  /** Runs one statement again and streams every row to a file (no row limit). */
  exportQuery(request: { format: ExportFormat; connectionId: string; sql: string; defaultName: string }): Promise<{ path: string; rows: number } | null>
  pickFile(options: { title?: string; filters?: FileFilter[]; save?: boolean; defaultPath?: string }): Promise<string | null>
  pickDirectory(title?: string): Promise<string | null>
  readTextFile(path: string): Promise<string>
  /** GitHub's bug form with the app version and OS filled in. */
  reportIssue(): Promise<void>
  openExternal(url: string): Promise<void>
  /** Which menu commands apply: the native menu greys out the rest (they would do nothing). */
  setMenuContext(context: MenuContext): Promise<void>
  showItemInFolder(path: string): Promise<void>

  /** Knowledge base of a connection; creates a default folder in the data dir when asked. */
  kbEnsureFolder(connectionId: string): Promise<string>
  kbLocation(connectionId: string): Promise<KbLocation>
  /** Whether a folder is empty (notes can be copied into it) and how many notes it has. */
  kbInspectFolder(path: string): Promise<{ empty: boolean; notes: number }>
  /** Points the knowledge base elsewhere; `copy` copies the current notes into an empty target folder. */
  kbSetLocation(connectionId: string, target: KbTarget, copy: boolean): Promise<KbLocation>
  kbList(connectionId: string): Promise<KnowledgeFileInfo[]>
  /** Paths of the .sql files under tools/ or queries/ of the knowledge base. */
  kbListSql(connectionId: string, folder: 'tools' | 'queries'): Promise<string[]>
  /** One .sql file of tools/ or queries/, as text (never run). */
  kbReadSql(connectionId: string, path: string): Promise<string>
  /** Notes mentioning tables, columns or relationships the database no longer has. */
  kbIssues(connectionId: string): Promise<{ path: string; message: string }[]>
  kbRead(connectionId: string, path: string): Promise<string>
  kbWrite(connectionId: string, path: string, content: string): Promise<string>
  kbDelete(connectionId: string, path: string): Promise<void>

  listAiModels(provider: AiProviderSettings): Promise<string[]>
  testAiProvider(provider: AiProviderSettings): Promise<string>
  /** Streams AiEvents on the 'ai:event' channel; resolves when the run has started. */
  aiChat(request: AiChatRequest): Promise<void>
  /** Natural language → filter for one table, validated against its columns. */
  /** Inline SQL writing (Cmd/Ctrl+I): returns SQL for the request, rewriting `selection` when given. */
  aiWriteSql(connectionId: string, request: string, sql?: string, selection?: string): Promise<string>
  aiSuggestFilter(connectionId: string, table: TableRef, request: string): Promise<FilterGroup>
  cancelAiChat(chatId: string): Promise<void>
  /** Saved assistant chats of a connection, newest first. */
  listAiChats(connectionId: string, query?: string): Promise<AiChatSummary[]>
  getAiChat(id: string): Promise<AiStoredChat | null>
  saveAiChat(chat: { id: string; connectionId: string; title?: string; messages: unknown[] }): Promise<void>
  renameAiChat(id: string, title: string): Promise<void>
  deleteAiChat(id: string): Promise<void>
  /** `always` approves this and all later requests of the same kind in the chat. */
  respondAiApproval(id: string, answer: boolean | 'always'): Promise<void>

  loadWorkspace(): Promise<WorkspaceState | null>
  saveWorkspace(state: WorkspaceState): Promise<void>
}

/** Events pushed from main to renderer. */
export interface MainEvents {
  'menu:command': string
  'update:available': { version: string; url: string }
  /** A self-updating install downloaded a new version; it installs on restart. */
  'update:ready': { version: string }
  /** A download Check for Updates said was under way failed (macOS). */
  'update:failed': { version: string; message: string }
  'connection:lost': { connectionId: string; message: string }
  /** Main opened a connection on its own (a query or export after the VPN came back): the sidebar shows it connected. */
  'connection:opened': { connectionId: string; serverInfo: ServerInfo }
  'ai:event': AiEvent
  /** Files in the team folder changed: reload connections and saved queries. */
  'team:changed': undefined
  /** An agent proposed a connection (or one was saved / dismissed): the window lists them again. */
  'connection:proposals': undefined
  /** Progress of a copy between connections (copyTables). */
  'copy:progress': CopyProgress & { runId: string }
  /** A file handed to the running app (double-click in the system, a second launch with a path). */
  'file:open': string
  /** A plugin was installed, removed, switched on or off, or reloaded (its id). */
  'plugins:changed': string
}

export type IpcResult<T> = { ok: true; value: T } | { ok: false; error: { message: string; code?: string; name?: string } }

export const API_CHANNEL = 'mastermind:api'

export const API_METHODS = [
  'getAppInfo',
  'getSettings',
  'updateSettings',
  'listConnections',
  'saveConnection',
  'setExplorerPrefs',
  'deleteConnection',
  'duplicateConnection',
  'testConnection',
  'connect',
  'disconnect',
  'isConnected',
  'parseConnectionString',
  'importConnections',
  'importProjectConnections',
  'detectImportSources',
  'exportHistory',
  'mcpHttpStatus',
  'mcpClients',
  'backupDatabase',
  'restoreDatabase',
  'installUpdate',
  'listTeamTools',
  'createTeamTool',
  'checkForUpdatesNow',
  'teamStatus',
  'setTeamFolder',
  'addConnectionToTeam',
  'removeConnectionFromTeam',
  'sshHostKey',
  'forgetSshHostKey',
  'addToMcpClient',
  'exportConnections',
  'createSampleDatabase',
  'getSchema',
  'canonicalChecks',
  'listDatabases',
  'openDatabase',
  'runQuery',
  'cancelQuery',
  'explainQuery',
  'releaseSession',
  'transactionState',
  'endTransaction',
  'whoBlocks',
  'openTransactions',
  'listActivity',
  'listPrincipals',
  'listGrants',
  'stopSession',
  'exportDataDictionary',
  'compareData',
  'queryFile',
  'openModelFile',
  'saveModelFile',
  'saveDezignModel',
  'takeOpenedFiles',
  'listModelVersions',
  'openModelVersion',
  'archiveModelVersion',
  'importDdlFile',
  'isModelFile',
  'saveCodeFile',
  'saveSqlFile',
  'saveImageFile',
  'saveDiagramPdf',
  'fetchTable',
  'countTable',
  'tableQuerySql',
  'importPreview',
  'importFile',
  'previewChanges',
  'applyChanges',
  'listHistory',
  'clearHistory',
  'listSavedQueries',
  'saveQuery',
  'deleteSavedQuery',
  'listDiagrams',
  'saveDiagram',
  'deleteDiagram',
  'listChangeSets',
  'saveChangeSet',
  'deleteChangeSet',
  'listDashboards',
  'saveDashboard',
  'deleteDashboard',
  'shareDashboard',
  'unshareDashboard',
  'shareSavedQuery',
  'unshareSavedQuery',
  'exportResult',
  'exportTable',
  'exportQuery',
  'exportResults',
  'pickFile',
  'pickDirectory',
  'readTextFile',
  'reportIssue',
  'openExternal',
  'setMenuContext',
  'showItemInFolder',
  'kbEnsureFolder',
  'kbLocation',
  'kbInspectFolder',
  'kbSetLocation',
  'kbList',
  'kbListSql',
  'kbReadSql',
  'kbIssues',
  'kbRead',
  'kbWrite',
  'kbDelete',
  'listAiModels',
  'testAiProvider',
  'aiChat',
  'aiSuggestFilter',
  'aiWriteSql',
  'cancelAiChat',
  'listAiChats',
  'getAiChat',
  'saveAiChat',
  'renameAiChat',
  'deleteAiChat',
  'respondAiApproval',
  'loadWorkspace',
  'saveWorkspace',
  'objectDefinition',
  'openSqlFile',
  'writeSqlFile',
  'saveSqlFileAs',
  'sqlFileTime',
  'profileColumn',
  'topQueries',
  'storageReport',
  'listConnectionProposals',
  'dismissConnectionProposal',
  'copyTables',
  'listPlugins',
  'choosePluginSource',
  'inspectPlugin',
  'installPlugin',
  'removePlugin',
  'setPluginEnabled',
  'reloadPlugin',
  'packPlugin',
  'installTeamPlugin',
  'markTeamPluginsSeen',
  'pluginOpenTab',
  'pluginCall',
  'pluginCloseTab',
  'pluginTabVisible',
  'pluginFrameOnOwnPage',
] as const satisfies readonly (keyof MastermindApi)[]

// Compile error if a method is added to MastermindApi but not to API_METHODS.
const _exhaustive: Exclude<keyof MastermindApi, (typeof API_METHODS)[number]> extends never ? true : never = true
void _exhaustive

/** What the window shows, for greying out menu commands that can't act there. */
export interface MenuContext {
  tab?: 'query' | 'table' | 'model' | 'knowledge' | string
  /** The current connection is connected. */
  connected: boolean
  /** A connection is selected (connected or not). */
  connection?: boolean
}

// ---- Plugins (docs/specs/plugins.md) ----

export type PluginSourceKind = 'file' | 'folder' | 'managed'

export interface PluginInfo {
  id: string
  name: string
  version: string
  author?: string
  description?: string
  homepage?: string
  permissions: PluginManifest['permissions']
  source: PluginSourceKind
  /** 'folder': where it is loaded from. */
  folder?: string
  /** 'policy': the organization turned it (or every plugin) off; 'broken': its files can't be read. */
  status: 'ok' | 'disabled' | 'policy' | 'broken'
  problem?: string
  views: { id: string; title: string; icon?: string; scope: 'connection' | 'table'; when?: PluginWhen }[]
  actions: { id: string; title: string; on: 'connection' | 'table' | 'row'; view: string; when?: PluginWhen }[]
  tools?: { prefix: string }
}

export interface PluginListing {
  plugins: PluginInfo[]
  /** The organization turned plugins off. */
  turnedOff: boolean
  /** Managed plugins that could not be installed. */
  managedProblems: string[]
  /** What the team folder's plugins/ offers (only with a team folder). */
  team?: { offers: PluginTeamOffer[]; problems: string[] }
}

/** A `.dbmplugin` in `<team folder>/plugins/`: offered, installed only by the user's click. */
export interface PluginTeamOffer extends PluginPackageInfo {
  /** Its file name in the team's plugins folder (how it is installed). */
  file: string
  /** Its package hash has not been announced on this computer yet. */
  newHash: boolean
}

export interface PluginPackageInfo {
  manifest: PluginManifest
  sha256?: string
  kind: 'file' | 'folder'
  installed?: { version: string; source: PluginSourceKind }
  change: 'new' | 'update' | 'downgrade' | 'same'
  /** Why it can't be installed here (the organization's policy, a plugin the organization installed). */
  refusal?: string
}

export type PluginTarget = { table?: { schema?: string; name: string }; row?: Record<string, CellValue> }

export interface PluginTabContext {
  apiVersion: 0
  appVersion: string
  plugin: { id: string; version: string }
  view: { id: string }
  connection: PluginConnectionInfo
  target?: PluginTarget
  matches: { schema?: string; name: string }[]
  payload?: unknown
  state?: unknown
  language: string
  platform: 'mac' | 'windows' | 'linux'
}

export type PluginTabOpened =
  | { ok: true; url: string; title: string; context: PluginTabContext; sharedStorage: boolean }
  | { ok: false; reason: 'not-installed' | 'disabled' | 'policy' | 'broken' | 'no-view' | 'no-connection'; message: string }

export type PluginInstruction =
  | { kind: 'title'; title: string }
  | { kind: 'toast'; message: string; toastKind: 'info' | 'success' | 'error' }
  | { kind: 'openQuery'; sql: string; title?: string }
  | { kind: 'openTable'; schema?: string; name: string }
  | { kind: 'openView'; viewId: string; title: string; payload?: unknown; beside: boolean }
  | { kind: 'askAssistant'; text: string }
  | { kind: 'state'; value: unknown }

export type PluginCallAnswer = { ok: true; value?: unknown; instruction?: PluginInstruction } | { ok: false; error: { code: PluginErrorCode; message: string; position?: number } }

/** The `name` of a plugin tab's frame: main finds the frame by it. */
export const pluginFrameName = (tabId: string) => `dbm-plugin-tab:${tabId}`
