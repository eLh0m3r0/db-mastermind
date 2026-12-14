# Writing plugins for DB Mastermind

A plugin adds its own screens and AI tools on top of a database connection. It is a folder of HTML, CSS and
JavaScript with a `plugin.json`, packed into a `.dbmplugin` file when you share it. It reads the connection it is
opened on, through the same read-only guard the app uses for SQL nobody confirmed, and nothing else: no network, no
files, no other connection.

The plugin API is **version 0, experimental**: members are added when a real plugin needs them, and a member may still
change before version 1. Everything on this page is what DB Mastermind 1.6 does; the design and the exact rules are in
[docs/specs/plugins.md](specs/plugins.md).

- [What a plugin is good for](#what-a-plugin-is-good-for)
- [Your first plugin in ten minutes](#your-first-plugin-in-ten-minutes)
- [plugin.json](#pluginjson)
- [Views, actions and AI tools](#views-actions-and-ai-tools)
- [The API](#the-api)
- [Look and feel](#look-and-feel)
- [Storage and sharing with the team](#storage-and-sharing-with-the-team)
- [Limits](#limits)
- [What a plugin can't do](#what-a-plugin-cant-do)
- [Developing and debugging](#developing-and-debugging)
- [Packing and handing it out](#packing-and-handing-it-out)
- [Versions](#versions)
- [FAQ](#faq)

## What a plugin is good for

A plugin is worth writing when the same tables mean the same thing on many databases, or when a team keeps looking
at one system's tables the same way:

- a migration history (Flyway, EF Core, Rails, Django, Liquibase, Alembic, Knex, Prisma: see
  [examples/plugins/migration-history](../examples/plugins/migration-history));
- a viewer for one application's log or audit table, with its own filters and colors;
- a job monitor for a scheduler's tables (Quartz, Hangfire, Sidekiq, pg_cron): what ran, what failed, what is stuck;
- an inspector for an ERP's or a shop's orders: one order with its lines, payments and shipments on one screen;
- a feature-flag or configuration table shown as switches (read-only: changes open as SQL for you to run);
- a data-quality report for a warehouse's tables, with AI tools that answer "which loads failed last night?";
- an outbox or queue table: how many messages wait, the oldest, the poison ones.

What a plugin can't do on purpose: write data (it opens the SQL in a query tab, where you run it), reach the network,
or touch files except one you save through the app's dialog.

## Your first plugin in ten minutes

You need DB Mastermind 1.6 and a text editor. No build step.

**1. A folder with three files.** `plugin.json`:

```json
{
  "id": "my.table-sizes",
  "name": "Table sizes",
  "version": "0.1.0",
  "apiVersion": 0,
  "description": "The largest tables of a connection.",
  "permissions": ["read"],
  "contributes": {
    "views": [{ "id": "sizes", "title": "Table sizes", "entry": "index.html", "scope": "connection" }]
  }
}
```

`index.html`:

```html
<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <link rel="stylesheet" href="/@dbm/theme.css" />
    <script type="module" src="app.js"></script>
  </head>
  <body>
    <div class="dbm-toolbar"><strong>Table sizes</strong> <span class="dbm-badge" id="connection"></span></div>
    <table class="dbm-table">
      <thead><tr><th>Table</th><th>Rows (estimate)</th></tr></thead>
      <tbody id="rows"><tr><td colspan="2" class="dbm-empty">Loading…</td></tr></tbody>
    </table>
  </body>
</html>
```

`app.js`:

```js
import dbm from '/@dbm/sdk.js'

const context = await dbm.ready
document.getElementById('connection').textContent = context.connection.name

const { tables } = await dbm.db.schema()
const largest = tables
  .filter((t) => t.kind === 'table')
  .sort((a, b) => (b.rowEstimate ?? 0) - (a.rowEstimate ?? 0))
  .slice(0, 20)

const body = document.getElementById('rows')
body.replaceChildren(
  ...largest.map((t) => {
    const tr = document.createElement('tr')
    for (const text of [t.schema ? `${t.schema}.${t.name}` : t.name, String(t.rowEstimate ?? '?')]) {
      const td = document.createElement('td')
      td.textContent = text
      tr.append(td)
    }
    return tr
  }),
)
```

`/@dbm/sdk.js` and `/@dbm/theme.css` are served by the app to every plugin; you don't ship them.

**2. Load it.** *Settings → Plugins → Load from folder…*, pick the folder, confirm. A folder is used in place: the
plugin reloads when you save a file, and its row in Settings has **Reload** and **Pack…**.

**3. Open it.** Connect, open the connection's menu (right-click it, or the menu next to its name) and choose **Table
sizes**. It is also in the command palette (⌘K / Ctrl+K).

**4. A second view, on a table.** Add it to `contributes.views`:

```json
{ "id": "count", "title": "Row count", "entry": "count.html", "scope": "table" }
```

`count.html` is like `index.html` with `<strong id="title">Row count</strong>`, `<p class="dbm-mono"
id="result">Counting…</p>`, `<button class="dbm-button" id="open">Open as query</button>` and `count.js`:

```js
import dbm from '/@dbm/sdk.js'

const { connection, target } = await dbm.ready
const table = target.table
// Names go into SQL quoted for the engine; values always as :parameters.
const q = (name) => (['mysql', 'mariadb'].includes(connection.driver) ? `\`${name.replaceAll('`', '``')}\`` : `"${name.replaceAll('"', '""')}"`)
const sql = `SELECT count(*) AS n FROM ${table.schema ? `${q(table.schema)}.${q(table.name)}` : q(table.name)}`

dbm.ui.setTitle(`Rows of ${table.name}`)
document.getElementById('open').onclick = () => dbm.ui.openQuery({ sql, title: `Count ${table.name}` })
try {
  const result = await dbm.db.query(sql, { timeoutMs: 10_000 })
  document.getElementById('result').textContent = `${table.name}: ${result.rows[0][0]} rows`
} catch (err) {
  document.getElementById('result').textContent = `${err.code}: ${err.message}`
}
```

Right-click any table: **Row count** opens a tab that counts it.

**5. Check and pack it.** `dbm plugin check <folder>` lists what the app will read from it and every problem in plain
words; `dbm plugin pack <folder>` makes `my.table-sizes-0.1.0.dbmplugin` (or use **Pack…** in Settings). `dbm` comes
with the `dbmastermind-mcp` npm package: `npm install -g dbmastermind-mcp`.

## plugin.json

```json
{
  "id": "example.migration-history",
  "name": "Migration history",
  "version": "1.0.0",
  "apiVersion": 0,
  "description": "Shows the migration history that Flyway, EF Core, … keep in the database.",
  "author": "DB Mastermind examples",
  "homepage": "https://example.com/migration-history",
  "minAppVersion": "1.6.0",
  "permissions": ["read", "ai-tools"],
  "locales": { "cs": { "name": "Historie migrací", "views.migrations.title": "Migrace", "views.history.title": "Historie migrací" } },
  "contributes": {
    "views": [
      { "id": "migrations", "title": "Migrations", "entry": "index.html", "scope": "connection",
        "when": { "tables": [{ "columns": ["installed_rank", "version", "script", "checksum", "success"] }] } },
      { "id": "history", "title": "Migration history", "entry": "index.html", "scope": "table",
        "when": { "tables": [{ "columns": ["installed_rank", "version", "script", "checksum", "success"] }] } }
    ],
    "actions": [
      { "id": "row", "title": "Show in the migration history", "on": "row", "view": "history",
        "when": { "tables": [{ "columns": ["installed_rank", "version", "script", "checksum", "success"] }] } }
    ],
    "tools": { "entry": "tools.js", "prefix": "migrations" }
  }
}
```

(Here only Flyway's table; the example's own `plugin.json` lists the shapes of EF Core, Rails, Django and more.)

| Field | What it is |
|---|---|
| `id` | Lower case letters, digits, `.` and `-`, 3 to 64 characters, and a valid host name: every part between dots starts and ends with a letter or digit, no part starts with `xn--`, and the last part is not a number (`acme.tools2` is fine, `acme.2` is not). It names the plugin's folder, storage and frame, so never change it: a new id is a new plugin. Use a prefix of your own (`acme.order-inspector`). |
| `name`, `description`, `author`, `homepage` | Shown in Settings and in the install dialog. |
| `version` | Semver (`1.2.0`, `2.0.0-beta.1`; a number in a pre-release has no leading zero: `1.0.0-rc.01` is refused). Installing a higher version is an update, a lower one is said plainly as going back. |
| `apiVersion` | `0`. A plugin for a newer API is refused with "needs a newer DB Mastermind". |
| `minAppVersion` | Optional; an older app refuses the plugin the same way. |
| `permissions` | `read`: query the connection it is opened on. `ai-tools`: give the assistant and agents tools; listing it is optional, because `contributes.tools` implies it, and the install dialog names it either way. The install dialog says each in words. An unknown permission refuses the install. |
| `locales` | Per language (`cs`, `de`, …): `name`, `description`, `views.<id>.title`, `actions.<id>.title`. Your page's own text is yours: the page is told the app's language. |
| `contributes.views` | Screens; see below. |
| `contributes.actions` | Menu items that open a view with something in hand. |
| `contributes.tools` | `entry` (one JavaScript file), `prefix` (`[a-z][a-z0-9_]{1,23}`) and an optional `when`; without one the tools apply wherever one of your views applies (see [when](#when)). |
| `icon` (views, actions) | A lower-case name, kept for later: version 0 shows the plugin icon for every entry. |

Unknown fields are refused, so a typo in `when` can't make a view show everywhere (`$schema` is allowed, for your
editor). View and action ids are lower case letters, digits, `_` and `-` (up to 64). A view's `entry` is an `.html`
file; the tools' `entry` a `.js` file.

### when

Where a view, an action or the tools apply. Every part you give must hold; no `when` means everywhere — except for
`contributes.tools`: tools without their own `when` apply where any of your views applies (and everywhere if one of
your views has no `when`), so a plugin whose views need a migration table doesn't offer its tools on every database.

```json
"when": {
  "drivers": ["postgres", "mysql"],
  "products": ["CockroachDB"],
  "tables": [
    { "columns": ["MigrationId", "ProductVersion"] },
    { "name": "schema_migrations", "columns": ["version"] },
    { "schema": "audit", "name": "*_log", "columns": ["created_at", "message"] }
  ]
}
```

- `drivers`: `postgres`, `mysql`, `mariadb`, `mssql`, `oracle`, `sqlite`, `duckdb`, `clickhouse`, `bigquery`,
  `trino`. CockroachDB connects as `postgres`; tell it apart with `products: ["CockroachDB"]`.
- `products`: what the server reports as its product.
- `tables`: holds when at least one table or view fits one shape. A shape lists `columns` that must all exist (any
  case) and may add `name` and `schema`, patterns with `*` and `?` (any case). Use `name` when the columns alone are
  too plain: a table with just `version` is Rails' only when it is called `schema_migrations`. A shape may also be
  only a `name` (`{ "name": "flyway_schema_history" }`: that table, whatever its columns); it needs one of the two.

## Views, actions and AI tools

**A view** is a page in a tab, in a sandboxed frame.

- `scope: "connection"`: one entry in the connection's menu and the command palette. The page gets every table that
  made `when` hold as `context.matches`.
- `scope: "table"`: one entry in the menu of each table that fits `when` (in the tree and in the table's tab). The
  page gets that table as `context.target.table`.

**An action** (`on`: `connection`, `table` or `row`) is a menu item that opens one of your views with something in
hand. A row action is in the grid's row menu on tables that fit its `when`; the view gets the table and the row's
values as `context.target`:

```js
const { target } = await dbm.ready
if (target?.row) console.log(`opened on ${target.table.name}, version ${target.row.version}`)
```

Values come as the grid has them: text, numbers, booleans, `null`, JSON, binary as `{ $binary, length }`.

**AI tools** are functions the app's assistant and agents connected through MCP can call. The tools file is a classic
script (not a module: bundle it) that runs in a sandbox with the JavaScript language and nothing else: no `fetch`,
no timers, no `require`, no files.

```js
dbm.tools.register({
  name: 'vip_customers',
  description: 'Lists the VIP customers (name and email) of the customers table.',
  inputSchema: { type: 'object', properties: { limit: { type: 'number', description: 'At most this many (default 20).' } }, additionalProperties: false },
  async run(input, ctx) {
    const table = ctx.matches[0]
    if (!table) return 'There is no customers table on this connection.'
    const quote = (name) => '"' + name.replaceAll('"', '""') + '"'
    const from = table.schema ? quote(table.schema) + '.' + quote(table.name) : quote(table.name)
    const limit = Math.max(1, Math.min(Math.floor(Number(input.limit)) || 20, 100))
    const r = await ctx.db.query('SELECT name, email FROM ' + from + ' WHERE vip = :vip ORDER BY name', { params: { vip: true }, maxRows: limit })
    return { customers: r.rows.map(([name, email]) => ({ name, email })), more: r.truncated }
  },
})
```

- The public name is `<prefix>_<name>` (here `hello_vip_customers`; `name` is lower case letters, digits and `_`,
  starting with a letter, up to 39). A name the built-in tools, the team's SQL tools or another plugin already use is
  left out, with a warning in Settings → Plugins; `dbm plugin check` warns only about the built-in tools' names (it
  can't know your colleagues' team tools or their other plugins).
- `description` is required (up to 2,000 characters); `inputSchema` is a JSON schema of `type: "object"` of at most
  16 KB (none: no input). At most 64 tools per plugin.
- `ctx` has `connection`, `matches`, `language`, `db.query(sql, { params, maxRows })` (`maxRows` 1,000 by default,
  at most 5,000), `db.schema()` (what the app knows; no options) and `storage.shared.get(key)` (read only; `null`
  when the value is not there).
- Return a string, or anything else and it is sent as JSON; returning nothing sends "The tool returned nothing.". A
  failed query throws an `Error` whose message says why (for example "Only reads are allowed here (read-only): a
  statement starting with DELETE is not."). Catch it to answer something better; an error your tool doesn't catch
  reaches the model as `ERROR: <message>`.
- Write descriptions for the model: what the tool answers and when to use it.
- Each call gets a fresh sandbox: nothing is kept between calls. The tools run the same way in the app's assistant,
  in the app's MCP endpoint and in `dbmastermind-mcp --plugin <folder or file>`.

## The API

`import dbm from '/@dbm/sdk.js'` in a module script (it is also `window.dbm`). Types: `/@dbm/dbm.d.ts`, or the copy
in [examples/plugins/migration-history/types](../examples/plugins/migration-history/types/dbm.d.ts). Every method
that answers returns a promise; a failure is a `DbmError` with `code` and `message`. Your own code may throw one too
(`import dbm, { DbmError } from '/@dbm/sdk.js'`): `new DbmError('No history table')` has the code `UNKNOWN`, `new DbmError({ code: 'INVALID', message })` the code given.
A value the app can't receive (a function, a DOM node, a class instance with methods) fails that call alone with
`INVALID`: send plain data.

| Code | Meaning |
|---|---|
| `REFUSED` | The read-only guard said no (a write, two statements, a function that writes). |
| `SQL` | The database's own error. |
| `TIMEOUT` / `CANCELLED` | The deadline passed, or your `signal` aborted. |
| `DISCONNECTED` | Not connected, and the call didn't connect (see `db.query`). The message says what kind of failure it was (can't be reached, sign-in refused, TLS…) but never the host, user or port: the user sees the details in the app. |
| `PERMISSION` | Not allowed here (a permission the plugin lacks, a gesture from a tab in the background, AI off). |
| `LIMIT` | Over a limit (sizes, rates, open files; see [Limits](#limits)). `maxRows` and `timeoutMs` above their maximum are lowered to it, not refused. |
| `INVALID` | A bad argument. |
| `UNKNOWN` | Anything else (a fixed message; the details are in the app's log). |

### dbm.ready

```js
const context = await dbm.ready
// { apiVersion: 0, appVersion, plugin: { id, version }, view: { id }, connection: { name, driver, product?,
//   serverVersion?, database?, readOnly, environment?, connected }, target?, matches, payload?, state?, language,
//   theme, highContrast, platform, timeZone }
```

The connection's host, user and password are never given to a plugin.

### dbm.db.query(sql, options)

One statement that reads. `:name` parameters are bound by the database, never pasted into the text.

```js
const result = await dbm.db.query('SELECT name, email FROM shop.customers WHERE vip = :vip ORDER BY name', {
  params: { vip: true },
  maxRows: 100,
  timeoutMs: 10_000,
})
// result: { columns: [{ name, type }], rows: [[…], …], truncated, durationMs }
```

Cancel with an `AbortSignal`:

```js
const controller = new AbortController()
cancelButton.onclick = () => controller.abort()

async function load() {
  try {
    return await dbm.db.query(sql, { signal: controller.signal })
  } catch (err) {
    if (err.code === 'CANCELLED') return undefined
    throw err
  }
}
```

- `maxRows`: a whole number from 1; 1,000 by default; more than 50,000 is taken as 50,000. `truncated` says more
  existed.
- `timeoutMs`: whole milliseconds from 100; 30 s by default; more than 5 minutes is taken as 5 minutes. The statement
  is stopped on the server at the deadline.
- `params`: names are `[A-Za-z_][A-Za-z0-9_]*` (up to 63 characters), values text, numbers, `true`/`false` or
  `null`; numbers and booleans are bound as text (`'42'`, `'true'`), which every engine compares with its columns.
- At most 3 plugin statements run on one connection at a time; the rest wait their turn.
- A tab in front connects its connection when needed. A tab in the background doesn't (`DISCONNECTED`), and neither
  does any tab on a connection the user disconnected: "Disconnected by you: connect it again in the app".
- Names (tables, columns) can't be parameters: quote them for the engine yourself, as `count.js` above does.

### dbm.db.schema(options)

```js
const { tables } = await dbm.db.schema({ refresh: false })
const flyway = tables.find((t) => t.name === 'flyway_schema_history')
// { schema, name, kind: 'table' | 'view', comment?, rowEstimate?, columns: [{ name, type, nullable, primaryKey, comment? }],
//   indexes: [{ name, columns, unique }], foreignKeys: [{ columns, references: { schema?, table, columns } }] }
```

What the app's explorer knows; `refresh: true` reads it again. (In an AI tool, `ctx.db.schema()` takes no options.)

### dbm.ui

```js
dbm.ui.setTitle('Flyway: flyway_schema_history')          // the tab's title (at most 80 characters)
dbm.ui.toast('Copied 12 emails', { kind: 'success' })     // 'info' | 'success' | 'error'
await dbm.ui.openQuery({ sql: 'SELECT * FROM shop.orders', title: 'Orders' })  // a query tab; nothing runs
await dbm.ui.openTable({ schema: 'shop', name: 'orders' }) // the app's own table tab
await dbm.ui.openView('history', { payload: { version: '3' }, beside: true })    // another view of this plugin, always in a new tab
await dbm.ui.copyText('alice@example.com')
await dbm.ui.askAssistant('Which migrations failed last week?')  // fills the assistant's input; the user sends it
```

Write a file through the app's save dialog (you suggest the name; you never learn the path):

```js
const file = await dbm.ui.createFile({ suggestedName: 'vip.csv' })
if (file) {
  try {
    await file.write('name,email\n')
    for (const [name, email] of result.rows) await file.write(`${name},${email}\n`)
    await file.close()
  } catch (err) {
    await file.abort()
    dbm.ui.toast(`Not saved: ${err.message}`, { kind: 'error' })
  }
}
```

`abort()` closes the file and deletes what was written. A write that fails (the disk is full) closes the file
itself; `close()` and `abort()` after it still answer without an error, so the `catch` above works as written.

`setTitle`, `toast` and `state.set` return nothing: there is no promise to wait for, and a refusal (a title that is
empty, too many toasts) is written to the developer tools' console.

`copyText`, `askAssistant`, `openQuery`, `openTable`, `openView` and `createFile` work only from the tab in front of
a focused window (`PERMISSION` otherwise): a tab in the background can't change the clipboard or open tabs. Call them
from a click. `askAssistant` is `PERMISSION` when AI is off for the connection or it shares only its schema with AI.

### dbm.storage

```js
await dbm.storage.local.set('filters', { status: 'failed' })   // this computer, this connection
const filters = await dbm.storage.local.get('filters')          // undefined when not set
await dbm.storage.local.forPlugin.set('columns', ['version'])   // this computer, every connection
if (dbm.storage.shared.available) await dbm.storage.shared.set('notes', { text: 'Ask Jana before V42' })  // the team
const keys = await dbm.storage.local.keys()
await dbm.storage.local.remove('filters')
```

See [Storage and sharing with the team](#storage-and-sharing-with-the-team).

### dbm.state

```js
dbm.state.set({ table: 'mig.flyway_schema_history' })   // saved with the tab
const saved = (await dbm.ready).state                    // comes back when the app restores its tabs
```

`context.state` is the value saved when the page loaded; it doesn't change while the page runs, so keep your own
copy of what you set.

### dbm.on

```js
dbm.on('theme', ({ theme, highContrast }) => redrawChart(theme))
dbm.on('language', (language) => translate(language))
dbm.on('visibility', ({ visible }) => (visible ? startRefreshing() : stopRefreshing()))
dbm.on('connection', ({ connected }) => (connected ? reload() : showOffline()))
```

Each returns a function that stops listening. The SDK keeps `data-theme` and `data-contrast` on `<html>` itself.

## Look and feel

Link `/@dbm/theme.css` and use its classes and variables, and the plugin looks like the app in light, dark and high
contrast:

- classes: `dbm-toolbar`, `dbm-button` (add `primary`), `dbm-input`, `dbm-select`, `dbm-table`, `dbm-badge`,
  `dbm-empty`, `dbm-mono`;
- variables: `--dbm-bg`, `--dbm-bg-hover`, `--dbm-bg-active`, `--dbm-text`, `--dbm-text-muted`, `--dbm-border`,
  `--dbm-accent`, `--dbm-danger`, `--dbm-warning`, `--dbm-success`, `--dbm-font-sans`, `--dbm-font-mono`,
  `--dbm-radius`, `--dbm-space` and more (open `/@dbm/theme.css` for the full list, including chart colors
  `--dbm-series-1` … and the grid's colors).

```css
tr.failed td {
  color: var(--dbm-danger);
}
```

Keys: a focused plugin page gets every key. Shortcuts with Ctrl/⌘ and function keys you don't handle
(`preventDefault()`) go on to the app, which runs only its tab, palette, settings, sidebar and AI panel commands from
a plugin. Copy, paste, cut, undo, select all and find stay in your page.

## Storage and sharing with the team

| Store | Where | Who sees it |
|---|---|---|
| `storage.local` | This computer, this plugin, this connection | You |
| `storage.local.forPlugin` | This computer, this plugin, every connection | You |
| `storage.shared` | The connection's knowledge base, `plugins/<plugin id>/<key>.json` | Everybody who shares that knowledge base (a team folder, a Git repository) |
| `dbm.state` | With the tab | You, when the app restores its tabs |

Keys are letters, digits, `.`, `_` and `-` (up to 64, starting with a letter or digit, no two dots in a row); values
are JSON up to 1 MB. Each store on this computer holds at most 10,000 keys. `storage.shared.available` is false when
the connection has no knowledge base (then its calls answer `LIMIT`).

**Validate everything you read back.** `context.state` and stored values may come from an older version of your
plugin or from a colleague (a shared value is a file anyone with access to the knowledge base can edit). Check the
shape before you use it:

```js
const saved = (await dbm.ready).state
const table = typeof saved?.table === 'string' ? saved.table : undefined
```

## Limits

| What | Limit |
|---|---|
| A query | one statement that reads; 1,000 rows by default, at most 50,000; 30 s by default, at most 5 min |
| Statements at once | 3 per connection (the rest wait); 20 per tab waiting or running |
| SQL text / parameters | 1,000,000 characters / 256 parameters |
| A stored value / a plugin's local data | 1 MB of JSON / 32 MB |
| Keys | 10,000 per store on this computer |
| `payload` and `state` | 256 KB of JSON each |
| Values in general | JSON data, nested at most 64 deep |
| `copyText` | 16 MB |
| Files | 2 open per tab; 16 MB per write; 4 GB per file; one save dialog at a time |
| `openQuery` / `openTable` / `openView` | 10 per 10 s per tab |
| `toast` | 5 per 10 s per tab (more are dropped); 300 characters |
| `setTitle` | 80 characters |
| An AI tool call | 40 statements, 5,000 rows each, 128 MB of memory, 60 s of JavaScript, 180 s in all, an answer of at most 100,000 characters (a longer one is cut, the notice included); at most 4 tool calls run at once |
| A package | 32 MB packed, 128 MB unpacked, 4,000 files, 32 MB per file, `plugin.json` 256 KB |

## What a plugin can't do

The app treats a plugin as code from somebody else. What protects you, and what your plugin has to live with:

- **Only reads.** Every query goes through the read-only guard (one statement that starts as a read, an allowlist,
  a read-only transaction that is always rolled back). `DELETE`, `SELECT setval(…)`, `COPY … TO PROGRAM`, `DO`
  blocks, `pg_sleep` and two statements in one text are refused. To change data, `openQuery` the SQL and let the user
  run it.
- **Only its connection.** No API member takes a connection; the plugin never learns the host, the user or the
  password.
- **No network.** The page's Content-Security-Policy allows only the plugin's own files; the app also refuses any
  other request from the frame, and the windows have no network at all (WebRTC included). `fetch`, images, fonts and
  scripts from the internet don't load: ship what you need in the package.
- **No app, no Node, no files.** The page is a sandboxed frame with an opaque origin: no `window.parent`, no
  cookies, `localStorage` or IndexedDB (use `dbm.storage`), no pop-ups, `alert` or `confirm`. A form's `submit` event
  fires; a submission itself is never sent. A page that tries to navigate away (a submitted form included) is
  stopped, and its tab says so with Reload.
- **No surprises from the background.** The clipboard, new tabs, the save dialog and the assistant only from the tab
  in front.
- **Installed by a person.** Nothing installs itself: not from a team folder (it is offered, you click Install), not
  from an agent. An organization can install plugins for everybody, pin them by hash, allow a list or turn plugins
  off ([managed-config.md](managed-config.md)).

[SECURITY.md](../SECURITY.md) says what is tested; `e2e/flow122.mjs` is a hostile plugin that tries all of the above
and more.

## Developing and debugging

- **Load from folder** and keep the folder open in your editor: the plugin reloads when a file changes.
- **`dbm plugin check <folder or .dbmplugin>`** reads it exactly as an install would and prints the views, actions and
  AI tools it registers (by running your tools file in the same sandbox), or every problem in plain words:

  ```
  $ dbm plugin check examples/plugins/hello
  Hello customers 1.0.0 (example.hello), API version 0
  Permissions: read, ai-tools
  5 files, 10 KB
  View customers: "VIP customers" (connection) → index.html when a table (customers)
  View table: "Hello from the table" (table) → index.html when a table (customers)
  Action row: "Say hello to this customer" on row → view table when a table (customers)
  AI tool hello_vip_customers: Lists the VIP customers (name and email) of the customers table. (tool of the plugin Hello customers)
  OK
  ```

- **In a browser.** The page is plain HTML: serve it with a stand-in for `/@dbm/sdk.js` that answers from sample
  data, and work on the screen with the browser's tools. The TypeScript example does this with `npm run dev`
  ([mock/@dbm/sdk.js](../examples/plugins/migration-history/mock/@dbm/sdk.js)).
- **Errors** from the API are `DbmError`s with a `code`: show `err.message` to the user, it is written for people.
- **AI tools** can be tried without the app: `dbmastermind-mcp --url '<connection URL>' --plugin <folder>` serves
  them, next to the built-in tools, to any MCP client.

### TypeScript and a bundler

[examples/plugins/migration-history](../examples/plugins/migration-history) is a complete setup with two dev
dependencies (esbuild and TypeScript):

```
npm ci
npm run dev        # http://127.0.0.1:5180 with the stand-in SDK
npm test           # node --test
npm run typecheck
npm run pack       # dist/ → migration-history.dbmplugin
```

Its `build.mjs` bundles the view as a module with `/@dbm/sdk.js` left external, and the tools as one classic script
(IIFE). `tsconfig.json` maps `/@dbm/sdk.js` to the copy of the types.

## Packing and handing it out

- **Pack:** `dbm plugin pack <folder> [--out file]` or **Pack…** in Settings. The same folder gives the same bytes
  on any computer; the command prints the file's SHA-256. A plugin whose `minAppVersion` is newer than your `dbm`
  is packed with a note (you may be building for the next release); an older app won't load it.
- **To a person:** send the `.dbmplugin`. They install it with *Settings → Plugins → Install plugin…*, by dropping it
  on the window or by opening it with the app; the dialog names what it may do.
- **To a team:** put it in the team folder's `plugins/` folder ([team-folder.md](team-folder.md)). Everybody sees it
  under *From your team* with Install (or Update when yours is newer), and a notice once per package file (a changed
  file is announced again); nothing is installed until each person clicks.
- **To an organization:** list it in `managed.json` with its SHA-256; it is installed for everybody, can't be
  removed, and a file that doesn't match the hash is refused ([managed-config.md](managed-config.md)).
- **Updates:** raise `version` and hand out the new file. Installing it keeps the plugin's data, and a plugin you
  turned off stays off.
- **Removing** a plugin loaded from a folder leaves the folder alone (only the app's record of it goes).

## Versions

- `apiVersion` is `0` and the API is experimental: read the release notes when you update the app.
- `version` is yours. Keep `id` forever.
- Data you stored and `context.state` survive updates: read them defensively (see above).

## FAQ

**Can my script be a plain `<script>`?** The SDK is an ES module: load your code with `<script type="module">` and
`import dbm from '/@dbm/sdk.js'`. Inline scripts don't run (the policy allows only your package's files).

**Can I use React, Vue, a chart library?** Yes, bundled into your package. Nothing loads from a CDN.

**How do I store settings?** `dbm.storage.local` (or `.forPlugin`), not `localStorage`, which a sandboxed page
doesn't have.

**How do I ask the user to confirm something?** Draw it in your page: `alert`, `confirm` and pop-ups are blocked.

**Can I use a `<form>`?** Yes, for its Enter key and validation: handle its `submit` event and call
`event.preventDefault()`. A form that really submits leaves the page, which the app stops: the tab then shows "The
plugin tried to leave its page and was stopped." with Reload.

**My tab says "The plugin's page did not start".** The page loaded but never loaded the SDK: check that a module script of
the page has `import dbm from '/@dbm/sdk.js'` and that no script error happens before that import runs. The console of the developer tools shows the error.

**Can a plugin write to the database?** Not in version 0. `dbm.ui.openQuery({ sql })` puts the statement in a query
tab, where the user reads it and runs it.

**Why is my view not in the menu?** Its `when` doesn't hold for that connection or table. `dbm plugin check` prints
it; compare the column names with the table's.

**Why did my AI tool disappear?** Its name is taken (a built-in tool, a team SQL tool or another plugin's); Settings
→ Plugins says so, and `dbm plugin check` warns about the built-in tools' names. Choose another `prefix` or `name`.

**Does a plugin work in the MCP server?** Its AI tools do: in the app's endpoint, in the `--mcp` child agents start
and in `dbmastermind-mcp --plugin`. Views need the app.
