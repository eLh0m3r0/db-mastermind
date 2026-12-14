// npm run build: dist/ is the plugin (plugin.json, the page, view.js, tools.js). npm run dev: the same into dev/ with
// a stand-in for the app's SDK (mock/@dbm), served at http://localhost:5180 and rebuilt on every change.
import { context, build } from 'esbuild'
import { cpSync, mkdirSync, rmSync } from 'node:fs'

const serve = process.argv.includes('--serve')
const out = serve ? 'dev' : 'dist'
rmSync(out, { recursive: true, force: true })
mkdirSync(out)
for (const file of ['plugin.json', 'index.html', 'style.css']) cpSync(file, `${out}/${file}`)
if (serve) cpSync('mock', out, { recursive: true })

const common = { bundle: true, target: 'es2022', legalComments: 'none', logLevel: 'info' }
// The app serves /@dbm/sdk.js to the page; the tools run as a classic script with `dbm` given by the sandbox.
const view = { ...common, entryPoints: ['src/view.ts'], outfile: `${out}/view.js`, format: 'esm', external: ['/@dbm/sdk.js'] }
const tools = { ...common, entryPoints: ['src/tools.ts'], outfile: `${out}/tools.js`, format: 'iife' }

if (serve) {
  const ctx = await context(view)
  await (await context(tools)).watch()
  await ctx.watch()
  const { port } = await ctx.serve({ servedir: out, port: 5180, host: '127.0.0.1' })
  console.log(`Open http://127.0.0.1:${port}/index.html (a stand-in for the app: mock/@dbm/sdk.js)`)
} else {
  await Promise.all([build(view), build(tools)])
}
