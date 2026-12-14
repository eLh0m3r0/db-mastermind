// Writes theme.css from the app's own stylesheet: `node packages/plugin-sdk/scripts/theme.mjs`.
// apps/desktop/test/plugins-sdk.test.ts fails when theme.css differs from what this makes.
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { themeCss } from '../theme-source.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const styles = readFileSync(join(root, 'apps/desktop/src/renderer/src/styles.css'), 'utf8')
writeFileSync(join(root, 'packages/plugin-sdk/theme.css'), themeCss(styles))
console.log('packages/plugin-sdk/theme.css written')
