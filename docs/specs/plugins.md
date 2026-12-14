# Plugins (1.6.0)

A plugin adds its own screens and AI tools on top of a database connection: a viewer for one system's log table,
a job monitor for a scheduler's tables, a migration history, an order inspector for an ERP. What it shows is the
plugin's business; what it may do with the database is decided by the app.

This file is the design and the contract. The author's guide is `docs/plugins.md`; the public promise about safety
is in `SECURITY.md`.

## Principles

1. **A plugin is code from somebody else.** It runs with no Node, no Electron API, no network and no file system.
   Everything it does goes through a small API the app answers from the main process.
2. **The database is reached only through the guarded read path** (`runScript(…, { readOnly: true })`, the agent
   profile: one read per call, the allowlist, the read-only transaction that is always rolled back). A plugin never
   gets `DatabaseService`. API version 0 has no write: a plugin that wants to change data opens the SQL in a query
   tab, where the user runs it.
3. **A plugin is bound to the connection it was opened on.** No API member takes a connection id. It learns the
   connection's name, driver and database, never its host, user or password.
4. **Installing is the user's own act** (or the organization's, through the managed configuration). Nothing is
   loaded from a shared folder silently.
5. **The UX rules of Milestone 11 hold**: no new toolbar button, nothing shown before it is relevant (a plugin's
   view appears where its `when` holds), no new settings beyond the list of installed plugins.
6. **The API is experimental** (`apiVersion: 0`) until a second real plugin has used it: members are added only
   when a plugin needs them, and the guide says so.
7. **No marketplace, no driver plugins.** Both stay as the roadmap has them.

## What a plugin can contribute

| Contribution | What it is | Where the user meets it |
|---|---|---|
| **View** | A screen in a tab, drawn by the plugin's own HTML/JS in a sandboxed frame | The connection's context menu and the command palette (scope `connection`); a table's context menu in the tree and in the table tab (scope `table`) |
| **Action** | A menu item that opens one of the plugin's views with something in hand: a table, a row, the connection | Context menu of a table, of a row in the grid, of the connection |
| **AI tools** | Functions the assistant and MCP agents can call, written in JavaScript, run in a sandbox with no I/O except guarded reads | The assistant's and agents' tool lists for matching connections |

Each contribution has a `when`: a view for a log table shows only on connections that have such a table.

Reserved for later, named here so the manifest doesn't need to change shape: row detail panels, dashboard tiles,
cell renderers, importers/exporters, writes with confirmation, a declared list of network hosts.

## Package

A folder, or the same folder zipped as `<name>.dbmplugin`, with `plugin.json` at its root:

```json
{
  "id": "example.migration-history",
  "name": "Migration history",
  "version": "1.0.0",
  "apiVersion": 0,
  "description": "Shows which schema migrations ran and when.",
  "author": "Example Ltd.",
  "homepage": "https://example.com/plugin",
  "minAppVersion": "1.6.0",
  "permissions": ["read"],
  "locales": { "cs": { "name": "Historie migrací", "views.history.title": "Historie migrací" } },
  "contributes": {
    "views": [
      {
        "id": "history",
        "title": "Migration history",
        "icon": "history",
        "entry": "index.html",
        "scope": "connection",
        "when": { "tables": [{ "columns": ["installed_rank", "version", "script", "installed_on", "success"] }] }
      }
    ],
    "actions": [
      { "id": "open-row", "title": "Show in migration history", "on": "row", "view": "history",
        "when": { "tables": [{ "columns": ["installed_rank", "version", "script"] }] } }
    ],
    "tools": { "entry": "tools.js", "prefix": "migrations" }
  }
}
```

- `id`: `[a-z0-9][a-z0-9.-]{2,63}`, lower case, and a valid host name (`isPluginId`): labels between dots are not
  empty and start and end with a letter or digit, no label starts with `xn--` (a URL parser would decode it), and the
  last label is not a number or `0x…` (a URL parser would read the host as an IP address). It names the install
  folder, the storage and the frame's host.
- `version`: semver (a numeric pre-release identifier has no leading zeros; build metadata may). `apiVersion`: an integer; a plugin for a newer API than the app knows is refused with "needs a
  newer DB Mastermind". `minAppVersion` is checked the same way.
- `permissions`: `read` (query the connection it is opened on) and `ai-tools` (implied by `contributes.tools`:
  listing it is optional, and the install dialog names it whenever the plugin has tools). Shown to the user in words
  before installing. Unknown permissions refuse the install (a newer plugin).
- `locales`: flat overrides by language for `name`, `description`, `views.<id>.title`, `actions.<id>.title`. The
  plugin's own UI text is its own (it is told the app's language).
- `icon`: a lower-case name, kept in the manifest; version 0 shows the generic plugin icon for every entry.
- `when` (all given parts must hold):
  - `drivers`: driver ids (`postgres`, `mysql`, `mariadb`, `mssql`, `oracle`, `sqlite`, `duckdb`, `clickhouse`,
    `bigquery`, `trino`); CockroachDB is `postgres` with `products: ["CockroachDB"]`.
  - `products`: `serverInfo().product` values.
  - `tables`: a list of table shapes; the condition holds when at least one table or view matches one shape. A
    shape has `columns` (every name must exist; compared case-insensitively) and optionally `name` (a glob,
    case-insensitive: `*log`, `flyway_schema_history`) and `schema` (a glob). A shape needs `columns` or a `name`;
    one with only a `name` matches that table whatever its columns.
  - no `when`: always.
- View `scope`: `connection` (one entry per connection; the view receives every matching table as `matches`) or
  `table` (one entry per matching table; the view receives it as `target`).
- Action `on`: `connection`, `table` or `row`. A row action is offered on rows of tables that match its `when`; the
  view receives the table and the row's values (as the grid has them, `CellValue`s) as `target`.

### Limits and refusals (core/untrusted.ts)

- Package: at most 32 MB zipped, 128 MB unpacked, 4,000 files, one file at most 32 MB; the unpacked size is counted
  while inflating (a header may lie). `plugin.json` at most 256 KB.
- Paths: relative, `/`-separated, no `..`, no absolute path, no drive letter, no backslash, no control characters,
  no name that differs from another only by case; a folder with a symbolic link inside is refused (lstat).
- Names and texts from the manifest lose control characters and bidi overrides and are bounded
  (`cleanImportedModel`'s rules).
- A path under `@dbm/` is reserved for the app (see the SDK below) and refused in a package.

## Installing, updating, removing

`main/plugins/` (`registry.ts`) owns the registry `<data>/plugins.json` and the folders `<data>/plugins/<id>/` (the
unpacked package) and `<data>/plugin-data/<id>/` (its storage).

- **Settings → Plugins** lists installed plugins: name, version, author, description, what it may do (in words),
  where it came from, an enable switch, Remove. Two buttons: **Install plugin…** (a `.dbmplugin` file) and **Load
  from folder…** (development: the folder is used in place, not copied; it reloads when its files change and has
  Reload and **Pack…**, which saves the folder as a `.dbmplugin` where the user chooses).
- `dbm plugin check <folder or .dbmplugin>` (packages/mcp, `core/plugins/check.ts`) reads a plugin with every check
  of an install, lists the manifest's problems one by one, the views and actions, and the AI tools its tools file
  registers (run in the sandbox, as the app does; a name the built-in tools use is left out with a warning);
  exit code 1 for a problem or a warning. A folder's and an archive's manifest problems are the same lines
  (`PluginPackageError.problems`). `dbm plugin pack <folder> [--out file]` packs the files the folder reader
  accepts in a stable order with a fixed date made of local fields (fflate writes the zip's DOS date from local
  fields, so the same folder gives the same bytes in every time zone), reads the result back as an install would,
  and prints its SHA-256 (what `managed.json` pins). Both compare `minAppVersion` with dbm's own version: a plugin
  that needs a newer app gets a note ("needs DB Mastermind 99.0.0 or newer; this dbm is 1.6.0"), not a problem —
  `check` passes and `pack` packs it, since an author may build for the next release; only the app and
  `dbmastermind-mcp --plugin` refuse to load it.
- Dropping a `.dbmplugin` on the window, or opening one with the app, starts the same install.
- Before anything is copied, a dialog shows the name, author, version, the description and the permissions in
  words, and says: "A plugin is code from its author. Install only plugins you trust." Installing over the same id
  shows the old and the new version (an update, or a downgrade said plainly).
- Unpacking goes into a temporary folder beside the target, is checked, and is renamed into place; a failed install
  leaves the old version working.
- Removing deletes the folder and asks whether the plugin's data on this computer should go too (default: keep).
  Open tabs of the plugin show "This plugin is not installed any more."
- The registry keeps the SHA-256 of the package file (or, for a folder, nothing). Paths from the renderer go through
  `checkChosenPath`.

### Organizations

`managed.json`:

```json
{
  "plugins": [{ "path": "\\\\server\\share\\plugins\\migration-history.dbmplugin", "sha256": "…" }],
  "policies": { "allowPlugins": true, "allowedPlugins": ["example.migration-history"] }
}
```

- `plugins`: installed for everybody at start (and updated when the file's hash changes); marked "installed by your
  organization"; can't be removed or disabled. With `sha256` a file that doesn't match is refused.
- `allowPlugins: false`: no plugin loads, the Plugins section says the organization turned plugins off.
- `allowedPlugins`: only these ids may be installed or run.

### Team folder

`<team folder>/plugins/*.dbmplugin` are **offered**, never installed (`main/plugins/team-offers.ts`): Settings →
Plugins lists them under "From your team" — read with every check of an install, at most 50, plain files directly
in that folder (no link, no subfolder) — with Install for a new one or Update when its version is higher than the
installed one ("Installed" when the same, "Older than the installed version" without a button; the organization's
refusals as for a file). Installing goes by the file's name and the SHA-256 the dialog showed (a file changed since
is refused). A notice ("Your team offers plugins: …", with Show) appears once per package hash, not per version: a
file that changes is announced again (`<data>/plugin-team-seen.json` keeps the latest 500 hashes). Anyone who can write to a shared folder must not get to run code on a colleague's
computer without that colleague's click — the same rule as for `passwordCommand`. Tests: plugins-team.test.ts.

## Running a view

A plugin tab (`kind: 'plugin'` with `pluginId`, `viewId`, `target?`, `payload?`, `state?`) shows

```html
<iframe sandbox="allow-scripts allow-forms" src="dbm-plugin://<id>/<entry>?…"></iframe>
```

- `dbm-plugin` is a privileged scheme (`standard`, `secure`, `supportFetchAPI`, `corsEnabled`) served by
  `protocol.handle` from the plugin's folder: a path is resolved on the real path inside the folder (no-follow), the
  content type comes from an extension allowlist (html, js, mjs, css, json, svg, png, jpg, jpeg, gif, webp, avif,
  ico, woff, woff2, wasm, txt, md, map), anything else is 404. Responses carry `Access-Control-Allow-Origin: *`
  (the frame's origin is opaque), `X-Content-Type-Options: nosniff`, `Cache-Control: no-store` and, for HTML:

  ```
  Content-Security-Policy: default-src 'none'; script-src dbm-plugin://<id> 'wasm-unsafe-eval';
    style-src dbm-plugin://<id> 'unsafe-inline'; img-src dbm-plugin://<id> data: blob:;
    font-src dbm-plugin://<id> data:; media-src dbm-plugin://<id> data: blob:; worker-src blob:;
    connect-src dbm-plugin://<id>; form-action 'none'; base-uri 'none'; frame-src 'none'; object-src 'none'
  ```

- No `allow-same-origin`: the frame has an opaque origin, so no cookies, `localStorage` or IndexedDB (the API has
  storage), and it can't reach the app's page. No `allow-popups`, `allow-modals`, `allow-downloads`,
  `allow-top-navigation`; no `allow` attribute (no clipboard read, camera, …). `allow-forms` only so `submit`
  events fire; `form-action 'none'` stops the submission itself.
- The app's page allows the frame with `frame-src dbm-plugin:` in its own CSP.
- **Nothing leaves the frame.** Main refuses (a) any navigation of a plugin frame to a URL that isn't its own
  plugin's (`will-frame-navigate`), and (b) any request made by a plugin frame whose URL isn't `dbm-plugin:`,
  `data:` or `blob:` (`session.webRequest.onBeforeRequest`, by the request's frame). CSP is the first wall, these
  are the second: a frame can navigate itself, which CSP doesn't stop. (Chromium does not report a sandboxed
  frame's navigation of itself to another site through `will-frame-navigate`: the request wall is what stops it,
  and the frame is left on Chromium's error page, which runs nothing, until the tab is reopened. e2e/flow121.)
  A request with no web contents is held to the rule for a frame Electron doesn't know: only the app's own schemes.
  What Electron 45 reports, found by e2e/flow122 and a standalone check: a dedicated worker's request carries the
  window's `webContentsId` and, as `frame`, the document that made the worker; `referrer` is empty for an opaque
  origin and there is no initiator; a worker's fetch of a `dbm-plugin:` URL never reaches `webRequest` (the
  protocol handler serves it), so for those the CSP's `connect-src` is what keeps a plugin to its own files. Opaque
  frames can't make shared or service workers.
- **The third wall: no network in the windows' session.** Neither CSP nor `webRequest` sees everything: a
  `<link rel=preconnect>` opened a TCP connection to a local server and WebRTC sent STUN datagrams (and a TURN
  user name can carry data) in flow122 before this. The windows never need the network (the page is `file:` and
  `dbm-plugin:`; main uses Node's own fetch; electron-updater has a session of its own), so the default session's
  proxy is a local sink that drops every connection, loopback included (`<-loopback>`; a development build's dev
  server is the one exception, so `npm run dev` and HMR work: `e2e/dev-mode-check.mjs` starts `electron-vite dev`,
  connects over CDP and checks the page and an HMR edit), and every app window has `setWebRTCIPHandlingPolicy('disable_non_proxied_udp')`
  (no UDP at all; WebRTC's TCP goes to the sink).
- Tabs stay mounted like the app's other tabs. A tab whose plugin is disabled, removed or refused by policy shows
  a plain message instead of the frame.

### The bridge

- The frame loads the app's SDK from `dbm-plugin://<id>/@dbm/sdk.js` (served by the app, never from the package),
  the theme from `@dbm/theme.css` and types from `@dbm/dbm.d.ts`.
- After the frame's `load`, the page posts one `{ type: 'dbm:init', port }` message to it with a `MessagePort`;
  everything else goes over the port. The page accepts nothing from the frame on `window` messages.
- Every call is `{ id, method, args }` → `{ id, ok, value | error }`. The page forwards it to main as
  `pluginCall(tabId, method, args)`; **main** looks the tab up in its own table of open plugin tabs (registered when
  the tab opened, with its plugin and connection), checks the method against the plugin's permissions and the API
  version, validates the arguments, and answers. The renderer is a relay: it adds nothing a frame could forge.
- Methods the page itself answers (it owns the tabs and the toasts) are still validated in main first
  (`pluginCall` returns an instruction for the page: open this tab, show this toast).
- Unknown methods and arguments of the wrong shape are errors, never ignored.

### API version 0 (`window.dbm`, also the default export of `@dbm/sdk.js`)

```ts
interface Dbm {
  /** Resolved once the bridge is up. */
  ready: Promise<DbmContext>
  db: {
    /** One read-only statement. Parameters are `:name` in the SQL, bound, never pasted. */
    query(sql: string, options?: { params?: Record<string, string | number | boolean | null>; maxRows?: number; timeoutMs?: number; signal?: AbortSignal }): Promise<DbmResult>
    /** Tables and views with columns, keys and indexes, as the app's explorer knows them. */
    schema(options?: { refresh?: boolean }): Promise<DbmSchema>
  }
  ui: {
    setTitle(title: string): void
    toast(message: string, options?: { kind?: 'info' | 'success' | 'error' }): void
    /** A new query tab on this connection with this text. Nothing runs. */
    openQuery(query: { sql: string; title?: string }): Promise<void>
    /** The app's own table tab. */
    openTable(table: { schema?: string; name: string }): Promise<void>
    /** Another tab of this plugin on this connection; `beside` shows it next to this one. */
    openView(viewId: string, options?: { payload?: unknown; title?: string; beside?: boolean }): Promise<void>
    copyText(text: string): Promise<void>
    /** The app's save dialog, then a file written piece by piece. Resolves to null when the user cancels. */
    createFile(options: { suggestedName: string }): Promise<DbmFile | null>
    /** Puts text into the assistant's input for this connection. The user sends it. */
    askAssistant(text: string): Promise<void>
  }
  storage: {
    /** This computer, this plugin, this connection (or every connection with scope 'plugin'). */
    local: DbmStore & { forPlugin: DbmStore }
    /** The connection's knowledge base (`plugins/<id>/<key>.json`): shared with the team when it is. */
    shared: DbmStore & { available: boolean }
  }
  /** Saved with the tab: comes back as `context.state` when the workspace is restored. */
  state: { set(value: unknown): void }
  on(event: 'theme' | 'language' | 'visibility' | 'connection', listener: (value: unknown) => void): () => void
}

interface DbmContext {
  apiVersion: 0
  appVersion: string
  plugin: { id: string; version: string }
  view: { id: string }
  connection: { name: string; driver: string; product?: string; serverVersion?: string; database?: string; readOnly: boolean; environment?: string; connected: boolean }
  /** scope 'table' and actions: what the view was opened on. */
  target?: { table?: { schema?: string; name: string }; row?: Record<string, CellValue> }
  /** scope 'connection': the tables that made `when` hold. */
  matches: { schema?: string; name: string }[]
  payload?: unknown
  state?: unknown
  language: string
  theme: 'light' | 'dark'
  highContrast: boolean
  platform: 'mac' | 'windows' | 'linux'
  timeZone: string
}

interface DbmResult { columns: { name: string; type: string }[]; rows: CellValue[][]; truncated: boolean; durationMs: number }
interface DbmStore { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void>; remove(key: string): Promise<void>; keys(): Promise<string[]> }
interface DbmFile { write(text: string): Promise<void>; close(): Promise<void>; abort(): Promise<void> }
```

Rules main enforces:

- **query**: `runScript(connection, sql, { readOnly: true, parameterValues, maxRows, signal, timeoutMs })`, so
  everything in the read-only guard applies (one statement that starts as a read, refused calls, the read-only
  transaction); a text the splitter reads as more than one statement is refused before it gets there.
  `maxRows` (a whole number ≥ 1) defaults to 1,000 and is capped at 50,000 (`truncated` says when more existed).
  `timeoutMs` (whole, ≥ 100) defaults to 30,000 and is capped at 300,000 (a larger value is lowered, not refused); the app aborts the statement at the deadline (the guard's own 60 s limit is
  raised to the deadline for that call, never removed). At most 3 plugin statements run on one connection at a
  time; the rest wait in order (the PostgreSQL pool has six clients and the grid needs some). A closed tab cancels
  its statements. Values are `CellValue`s. Plugin reads are not written to the history (like the grid's own reads).
  The connection is connected on demand (`ensureConnected`) only where the app itself would connect, i.e. from the
  tab in front: a connection the user disconnected answers `DISCONNECTED` ("Disconnected by you: connect it again in
  the app"), a call from a background tab answers `DISCONNECTED` without connecting, and a call never opens the
  password prompt (a connection without a usable password answers `DISCONNECTED`; the app's own tab handling asks).
  Waiting for a connect attempt stops at the call's deadline (the attempt goes on for whoever else waits). A
  statement that finishes after the deadline or a cancel answers `TIMEOUT` / `CANCELLED`, never rows. At most 20
  statements of one tab wait or run at a time (`LIMIT`). The guarded path enforces the caller's `timeoutMs` with
  its own timer on every engine; a shorter limit of the session (`statement_timeout`, `max_execution_time`, a
  request timeout) still applies first.
- **Errors** are `{ code, message, position? }` with `code` one of `CANCELLED`, `TIMEOUT`, `REFUSED` (the guard),
  `SQL` (the database's own error), `DISCONNECTED`, `PERMISSION`, `LIMIT`, `INVALID` (a bad argument), `UNKNOWN`.
  Only the app's own sentences and the database's own SQL errors reach a plugin as written. A failure to reach or
  sign in to the server is one fixed sentence by kind (`connectionFailure` in core/plugins/api.ts: needs a password,
  refused the sign-in, TLS or SSH, the connection was lost, can't be reached, connecting failed), never the driver's
  text, which names the host, port, user or a file; a file or storage failure is a sentence too, and anything
  unexpected is `UNKNOWN` with one fixed line (the real error goes to the app's log). The same holds for the errors
  an AI tool's `ctx.db` calls throw. The user sees the real reason in the app.
- **schema**: the cached snapshot, trimmed to `{ tables: [{ schema, name, kind: 'table' | 'view', comment?,
  rowEstimate?, columns: [{ name, type, nullable, primaryKey, comment? }], indexes: [{ name, columns, unique }],
  foreignKeys: [{ columns, references: { schema?, table, columns } }] }] }`.
- **The tab in front**: `copyText`, `askAssistant`, `openQuery`, `openTable`, `openView` and `createFile` only
  from the tab that is shown and active in a window that has the focus (the page reports each plugin tab's state;
  main keeps it in its own table); otherwise `PERMISSION`. A hidden tab can't replace the clipboard or open tabs.
- **Rates**: `openQuery` / `openTable` / `openView` at most 10 per 10 s per tab (`LIMIT`); `toast` at most 5 per
  10 s per tab (the rest are dropped without an error) and at most 300 characters; `setTitle` at most 80
  characters; both without control characters or bidi overrides. One save dialog at a time.
- **openQuery / openTable / openView**: only on the tab's own connection; `openView` only views of the same
  plugin; `payload` at most 256 KB of JSON. `openView` always opens a new tab with the title given (or the view's),
  never the asking tab or another open one (the menus' "show the open tab again" is for the user's clicks only), and
  `beside: true` splits it next to the tab that asked.
- **Values** (`params`, storage values, `payload`, `state`): JSON data only, walked with their depth (64) and size
  counted before anything is serialized; keys like `__proto__` and `constructor` stay plain data, and a parameter
  is found only among the values given (`Object.hasOwn`).
- **copyText**: at most 16 MB.
- **createFile**: the app's save dialog decides the path (the plugin only suggests a name, cleaned of path
  separators); the plugin never learns it (it gets an opaque handle). Writes append UTF-8 text, at most 16 MB per
  write and 4 GB per file (`LIMIT`); a write that fails (disk full, file gone) closes the file and answers with
  a sentence; the plugin's `close()` or `abort()` that follows still answers OK (the handle is remembered, 16 per
  tab), and `abort()` deletes what was written. A file is closed when its tab closes. At most 2 open files per tab.
- **askAssistant**: refused with `PERMISSION` when AI is off for the connection (`aiAccess`), and when the
  connection shares only its schema with AI (text from a plugin is row data as far as anyone can tell). Otherwise
  it opens the AI panel with the text in the input; nothing is sent until the user sends it.
- **storage**: keys are `[A-Za-z0-9][A-Za-z0-9._-]{0,63}`; a value is JSON of at most 1 MB; a plugin's local data
  at most 32 MB. `local` lives in `<data>/plugin-data/<id>/connections/<hash of the connection id>.json` and
  `…/plugin.json` (atomic writes; a hash, so no connection id — whatever characters an import or a team folder gives
  it, or two ids that differ only by case — names another file). `shared` is the connection's knowledge base, `plugins/<id>/<key>.json`, written pretty-printed with a
  final newline and only when the text changes; contained on the real path and opened no-follow like every
  knowledge base file. A plugin must treat what it reads there as written by somebody else.
- **state**: JSON of at most 256 KB, saved with the tab.
- **The page itself**: the SDK answers the handshake (`{ type: 'ready' }`). A frame that loads and does not answer
  within 3 s is told apart by main (`pluginFrameOnOwnPage`: the frame, found by the `name` the page gives it, is
  still on `dbm-plugin://<id>/`): on its own page it never loaded the SDK (a static page, a script error before the
  import), and the tab shows "The plugin's page did not start: it has to load /@dbm/sdk.js."; anywhere else it left
  its page (the request wall stopped a navigation and Chromium shows its error page), and the tab shows "The plugin
  tried to leave its page and was stopped." Both with Reload. A view's page must load `@dbm/sdk.js`.
- **Events**: `theme` (`{ theme, highContrast }`), `language`, `visibility` (`{ visible }`: the tab is in front or
  not, so a plugin can stop refreshing), `connection` (`{ connected }`).

### Look and feel

`@dbm/theme.css` carries the app's design tokens as CSS variables (colors, fonts, radii, spacing; light, dark and
high contrast, switched by attributes the SDK keeps on `<html>`: `data-theme`, `data-contrast`) and a small set of
classes so a plain HTML plugin looks like the app without a framework: `dbm-button`, `dbm-input`, `dbm-select`,
`dbm-table`, `dbm-toolbar`, `dbm-badge`, `dbm-empty`, `dbm-mono`. The values are generated from the app's own
stylesheet at build time, so they can't drift.

### Keys

A focused frame swallows the app's shortcuts. The SDK forwards a `keydown` that carries Ctrl/⌘ (or is a function
key) and that the plugin didn't `preventDefault()`; the page runs it only when it is one of the app's own keymap
commands that make sense from a plugin tab (close tab, new tab, next/previous tab, command palette, settings,
toggle sidebar, AI panel). Copy, paste, cut, undo, select all and find are never forwarded.

## AI tools

`contributes.tools.entry` is one JavaScript file (a classic script; bundle it). It runs in **QuickJS compiled to
WebAssembly** (`quickjs-emscripten-core` with the single-file sync variant, exact versions pinned) inside core, so
the same tools work in the app's assistant, the app's MCP endpoint, the `--mcp` child and `dbmastermind-mcp
--plugin <dir or file>`. The sandbox has the language and nothing else: no `fetch`, timers, `require`, file or
process access.

```js
dbm.tools.register({
  name: 'search',
  description: 'Finds log records by text and time.',
  inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  async run(input, ctx) {
    const r = await ctx.db.query('select … where message ilike :q', { params: { q: `%${input.text}%` }, maxRows: 50 })
    return { rows: r.rows }
  },
})
```

- The tool's public name is `<prefix>_<name>` (`prefix`: `[a-z][a-z0-9_]{1,23}`); a name that collides with a
  built-in tool, a knowledge base tool or another plugin's tool is dropped with a warning in the Plugins section.
- `ctx`: `connection` (as in `DbmContext`), `matches`, `db.query` and `db.schema` (through `ToolContext.db`, the
  `AgentDatabase` view: "schema only" connections refuse `query` by themselves; `schema()` takes no options: a tool
  reads the snapshot the app has), `storage.shared.get(key)` (read only; `null` when the value or the knowledge base
  is missing), `language`. Every statement is reported to `onExecuted` (the audit log), as the built-in tools do.
- Tools are listed for a connection when the plugin is enabled, AI may use the connection, and `when` of
  `contributes.tools` (optional; defaults to the union of the views' `when`, deliberately: a plugin whose views need
  a migration table should not offer its tools on every database; a view without `when` makes it "everywhere") holds for what is known without
  connecting (drivers); the rest of `when` is checked when a tool is called and answered with a sentence the model
  can act on.
- At most 4 sandboxes run at once in a process; the others wait, and the wait counts toward their 180 s. A call
  that ends (an answer, a limit, its deadline, the caller giving up through `ToolContext.signal`) cancels its
  running statement.
- Limits per call: 128 MB of memory, 1 MB of stack, 60 s of running JavaScript (interrupt handler), 180 s in all,
  40 statements, 5,000 rows per statement (1,000 by default), a result of at most 100,000 characters (cut with a
  note saying how to ask for less; the note counts toward the 100,000). A fresh sandbox for every call: nothing is kept between calls or between connections.
- The list of tools (names, descriptions, schemas) is read by running the file once with no database behind it and
  cached by the hash of the plugin's id and the tools file's text (a development folder has no package hash).
- A value that is not a string is returned as JSON; `undefined` is "The tool returned nothing.".
- **Errors, as the model sees them.** A failed `ctx.db` call rejects with an `Error` the tool may catch: a database
  error is `modelError`'s text without its `ERROR: ` prefix (the message and code; on a "schema only" connection a
  message that may quote row values is replaced by its kind), a connection failure is `connectionFailure`'s fixed
  sentence, a refusal of the guard or a limit is its sentence, anything else "The query could not be run.". Whatever
  leaves `run` uncaught (that rejection, the tool's own `throw`, a limit that stopped the sandbox) reaches the model
  as the tool's answer `ERROR: <message>` (a plain `Error` by its message, another kind as `TypeError: …`); the call
  itself never fails, so the model can read the sentence and try again.
- Tools are read-only (`readOnly: true`).

## Exact limits and rules

Every number and grammar a plugin meets, and the code that holds it. The guide's Limits table is the short form
(`apps/desktop/test/plugins-docs.test.ts` compares it with these constants). Sizes in KB/MB/GB are powers of 1024.

| What | Value | Where enforced |
|---|---|---|
| **Manifest** | | |
| `plugin.json` | at most 256 KB, one JSON object (a BOM is skipped); unknown fields refused, `$schema` allowed and ignored | `manifest.ts` `MANIFEST_LIMIT`, `checkPluginManifest` |
| `id` | `[a-z0-9][a-z0-9.-]{2,63}` and a host name (labels `[a-z0-9]([a-z0-9-]*[a-z0-9])?`, no `xn--`, last label not digits or `0x…`) | `isPluginId` |
| `name`, view and action `title` | 1–100 characters once control characters and bidi overrides are removed | `cleanName` in `checkPluginManifest`, `requiredTitle` |
| `description` / `author` / `homepage` | 2,000 (lines kept) / 200 / 500 characters; `homepage` `http(s)://` | `checkPluginManifest` |
| `version`, `minAppVersion` | semver, each number at most 9 digits, 64 characters in all; numeric pre-release identifiers without leading zeros | `isSemver` |
| View and action ids | `[a-z0-9][a-z0-9_-]{0,63}`, unique per kind | `CONTRIBUTION_ID` |
| Contributions | 32 views, 64 actions, one `tools` | `LIMITS` in `manifest.ts` |
| Entries | view: `.html`; tools: `.js`, `.mjs` or `.cjs`; a package path (below) | `entryPath` |
| `when` | 16 drivers (known ids only), 16 products (100 characters each), 32 table shapes, 64 columns per shape; `name`/`schema` globs of 1–128 characters without control characters; a shape needs `columns` or `name` | `checkWhen` |
| `locales` | 32 languages (`[a-z]{2,3}(-[A-Za-z0-9]{2,8})*`), 256 keys each, only `name`, `description`, `views.<id>.title`, `actions.<id>.title` | `checkPluginManifest` |
| Package paths | relative, `/`-separated, at most 512 characters, each name at most 255; no `.`/`..`, colon, backslash, control character, `@dbm/` | `packagePathProblem` |
| Package | 32 MB packed, 128 MB unpacked (counted while inflating), 4,000 files, 32 MB per file | `FILE_LIMITS` (core/untrusted.ts), `package.ts` |
| **Queries from a view** | | |
| `maxRows` | whole number ≥ 1; default 1,000; above 50,000 taken as 50,000 | `boundedNumber`, `PLUGIN_QUERY_LIMITS` |
| `timeoutMs` | whole number ≥ 100; default 30,000; above 300,000 taken as 300,000 | `boundedNumber`, `PLUGIN_QUERY_LIMITS` |
| SQL text | 1,000,000 characters, one statement | `call-table.ts`, `calls.ts` (splitter) |
| `params` | at most 256; names `[A-Za-z_][A-Za-z0-9_]{0,62}` (not `__proto__`); values text, finite numbers, booleans, null; numbers and booleans bound as text (`String(n)`, `'true'`/`'false'`) | `pluginParams` |
| Statements | 3 per connection at a time (the rest wait in order); 20 per tab waiting or running (`LIMIT`) | `PLUGIN_QUERY_LIMITS.perConnection`, `PLUGIN_TAB_LIMITS.pendingStatements` |
| **Values and the UI** | | |
| Any JSON value | plain objects, arrays, text, finite numbers, booleans, null; nested at most 64 deep (the value itself is depth 0); at most 1,000,000 values walked | `jsonData`, `PLUGIN_VALUE_LIMITS` |
| `payload`, `state`, an action's target | 256 KB of JSON each | `PLUGIN_VALUE_LIMITS.payload` |
| `setTitle` | up to 1,000 characters accepted, cleaned and cut to 80; empty is `INVALID` | `call-table.ts` |
| `toast` | up to 10,000 characters accepted, shown cut to 300; `info`/`success`/`error`; 5 per 10 s per tab, the rest dropped | `call-table.ts`, `PLUGIN_TAB_LIMITS.toasts` |
| `openQuery` / `openTable` / `openView` | 10 per 10 s per tab together; `openQuery` SQL 1,000,000 characters and title 100; `openTable` name and schema 256; `openView` view id 64 and title 100 | `call-table.ts`, `PLUGIN_TAB_LIMITS.opens` |
| `copyText` | 16 MB of UTF-8 | `PLUGIN_VALUE_LIMITS.text` |
| `askAssistant` | 100,000 characters, trimmed; empty is `INVALID` | `call-table.ts` |
| `createFile` name | up to 1,000 characters accepted; its last path part, control characters removed, at most 200, `<>:"\|?*` become `_`, leading dots removed; empty becomes `export.txt` | `suggestedFileName` |
| Files | 2 open per tab; 16 MB per write; 4 GB per file; one save dialog at a time; `abort()` deletes what was written; a failed write closes the file and its handle is remembered (16 per tab), so `close()` answers OK and `abort()` deletes; a closed tab closes its files | `calls.ts` `PLUGIN_TAB_LIMITS` |
| `setTitle`, `toast`, `state.set` | return nothing; a refusal is a `console.warn` in the frame | `sdk.js` `fire` |
| A value the port can't carry | that call alone fails, `INVALID` | `sdk.js` `post` |
| `context` | frozen; `state` in it is the state when the page loaded | `sdk.js` |
| Handshake | the frame answers within 3 s or the tab tells why | `PluginView.tsx` `HANDSHAKE_MS` |
| **Storage** | | |
| Keys | `[A-Za-z0-9][A-Za-z0-9._-]{0,63}`, no `..` | `storageKey` |
| Values | 1 MB of compact JSON; `undefined` is `INVALID` (use `remove`) | `call-table.ts`, `storageValue` |
| `local`, `local.forPlugin` | 32 MB per plugin, every file together; 10,000 keys per store (`LIMIT`) | `local-store.ts`, `STORAGE_LIMITS` |
| `shared` | a file read back at most 4 MB (`LIMIT`); `keys()` lists at most 10,000; no knowledge base: `LIMIT` in a view, `null` in a tool; a missing key: `undefined` in a view, `null` in a tool | `shared-store.ts`, `sandbox.ts` |
| **AI tools** | | |
| Names | prefix `[a-z][a-z0-9_]{1,23}`, name `[a-z][a-z0-9_]{0,38}`; at most 64 tools per plugin (the rest ignored) | `TOOL_PREFIX`, `tools.ts` |
| Description, schema | description required, 2,000 characters; `inputSchema` `type: "object"`, at most 16 KB of JSON | `tools.ts` `inputSchemaOf` |
| A call | 128 MB memory, 1 MB stack, 60 s of JavaScript, 180 s in all (waiting included), 40 statements, rows 1,000 by default and at most 5,000 per statement | `TOOL_LIMITS` |
| At once | 4 sandboxes per process | `MAX_RUNNING_SANDBOXES` |
| Answer | at most 100,000 characters, a cut answer's notice included; `undefined` is "The tool returned nothing."; an uncaught error `ERROR: <message>` | `sandbox.ts`, `tools.ts` |
| **Management** | | |
| Registry | `<data>/plugins.json` read only up to 4 MB (a larger one reads as empty) | `registry.ts` `REGISTRY_LIMIT` |
| Team offers | 50 files; notices remembered for the latest 500 package hashes | `team-offers.ts` |
| Managed configuration | where [managed-config.md](../managed-config.md) says (`DBM_MANAGED_CONFIG`, `dbmastermind-managed.json` beside the app, the system's `managed.json`); listed plugins are installed or updated at start, a plugin no longer listed is removed then (its data stays) | `managed-config.ts`, `registry.ts` |
| Updates | keep the data and the enabled state (a development folder replaced by a file starts enabled) | `registry.ts` |
| Removal | a folder plugin's folder is left alone; an installed copy is deleted; the data only when the user says so | `registry.ts` |

## What is where

| Piece | Place |
|---|---|
| Manifest types, validation, `when` matching, package reading and limits | `packages/core/src/plugins/` (`manifest.ts`, `when.ts`, `package.ts`) |
| Tool sandbox, `pluginTools(plugins, …)` → `DbTool[]` | `packages/core/src/plugins/tools.ts`, `sandbox.ts` |
| `dbm plugin check` / `pack` | `packages/core/src/plugins/check.ts`, `packages/mcp/src/dbm.ts` |
| Registry, install/remove, managed and team plugins, storage, the protocol, request and navigation blocking, `pluginCall` | `apps/desktop/src/main/plugins/` |
| The API's types as plugins see them | `packages/plugin-sdk/dbm.d.ts` (served as `@dbm/dbm.d.ts`, copied into the template) |
| SDK and theme served to frames | `packages/plugin-sdk/sdk.js`, `theme.css` (generated) |
| Tab, frame, relay, menus, palette, Settings → Plugins | `apps/desktop/src/renderer/src/features/plugins/` |
| MCP | `createMcpServer({ plugins })`, `dbmastermind-mcp --plugin` |
| Examples | `examples/plugins/hello` (plain HTML, no build: every API member once, a table view, a row action and an AI tool) and `examples/plugins/migration-history` (TypeScript, esbuild; not a workspace: its own package.json and lock file with exact dev dependencies; a connection view, a table view, a row action and two AI tools over Flyway, EF Core, Rails/Active Record, Django, Liquibase, Alembic, Knex and Prisma tables, recognised by their columns; `npm run dev` serves it in a browser with a stand-in SDK in `mock/@dbm/`; `node --test` unit tests; `types/dbm.d.ts` is a copy the core tests keep equal to the SDK's) |
| Hostile test plugin | `e2e/plugins/hostile/` (flow122 only; never under `examples/`) |
| Guide | `docs/plugins.md` (authors), `docs/plugins.html` (the website, linked from the home page's MCP section and every footer), `docs/managed-config.md#plugins`, `docs/team-folder.md`, `docs/navod.md` (Czech), `SECURITY.md` ("What a plugin can do") |

## Tests

- **Unit** (`packages/core/test/plugins-*.test.ts`, `apps/desktop/test/plugins-*.test.ts`): manifest validation
  (every refusal has a case), `when` matching, hostile packages (zip slip, absolute paths, a symbolic link, case
  twins, a lying size header, too many files, a `@dbm/` path), storage keys and limits, the call table (every
  method × permission × bad argument; a method not in the table is refused — the test fails when a member is added
  without a row), tool sandbox (no globals beyond the language, memory and time limits hold, an endless loop is
  stopped, results are cut, names collide safely), `ui-coverage` for the new texts.
- **Integration** (`packages/core/test/plugins.integration.test.ts`): plugin reads and tool reads on PostgreSQL go
  through the guard (a write, `SELECT setval(…)`, two statements, a `COPY … TO PROGRAM` are refused); parameters
  bind (a value with a quote, `;` and `--` round-trips while the server receives `$1`, `$2`); the guard refuses
  `pg_sleep`, so the deadline is tested with a long `count(*)` over `generate_series`, which must be gone from
  `pg_stat_activity` afterwards; the per-connection limit queues; a session `statement_timeout` shorter than the
  caller's limit still wins and a longer one doesn't.
- **E2E** (`e2e/flow121.mjs`: the examples end to end — install from a file, the view appears only on a matching
  connection, queries, storage, the tab's state after a reload, open as query, a file written through a stubbed
  dialog, a value the port can't carry (`INVALID`, the next call works), `openView` twice (new tabs, their own
  state, beside the asking one), Cancel of a slow read (gone from `pg_stat_activity`), theme switch, removal; `e2e/flow122.mjs`: a hostile plugin (`e2e/plugins/hostile/`), 138 named checks —
  every way out of the frame (fetch, XHR, WebSocket, EventSource, sendBeacon, img/script/link of every `rel`, CSS
  `url()`/`@import`/`@font-face`, media, iframe/object/embed, `<a ping>`, forms with and without a target,
  `location`, meta refresh, `window.open`, `top`/`parent.location`, `pushState`, workers, a service worker,
  WebRTC with STUN/TURN, `import()`, `eval` as the page's own script, `file:`, another plugin's files, its own
  scheme with `..`, `%2e%2e`, `%2f`, backslashes, NUL, a long path, `@dbm/../`), reaching the app's page, forged
  messages, the port with unknown methods, smuggled ids, wrong types and every limit, writes and bypasses through
  `db.query` (DELETE, setval, two statements, COPY TO PROGRAM, pg_read_file, SET then pg_sleep, DO, CREATE TEMP
  TABLE, LISTEN/NOTIFY, pg_terminate_backend, large objects, dblink), 1,000 queries at once, the in-front rules
  from a background tab, toasts, and leaving the page, and its AI tools writing (DELETE, setval, two statements, COPY TO
  PROGRAM, pg_sleep) through the `--mcp` child an agent starts, a connection whose server is gone (`DISCONNECTED`
  without its host, user or port) and a page that never loads the SDK; a local HTTP server and a UDP socket count everything and
  must see nothing, and the database must be unchanged); `e2e/flow123.mjs`: the TypeScript example built, offered by
  a team folder (notice once: after a reload the uninstalled offer is listed and not announced again; nothing
  installed before the click), installed and opened on Flyway- and EF Core-shaped
  tables in PostgreSQL, the selected tab's own frame has the focus when its tab is in front, Tab moves into the page, ⌘K from inside
  opens the palette and Escape gives the focus back to the frame, `askAssistant` fills the assistant's input and
  sends nothing, the app's chat (a local OpenAI-compatible stand-in) calls `migrations_history` and answers from
  its result, a row action picks the migration, ⌘W from inside closes the tab).
- CI (`unit` job): `dbm plugin check` and `pack` on both examples, the TypeScript one installed with `npm ci`,
  type-checked, tested and built first.

## Not in version 0

Writes (even confirmed ones), network access, panels inside the app's own screens, plugins that add drivers or
change the editor or the grid, a marketplace, signatures (the organization's `sha256` pin is what there is).
