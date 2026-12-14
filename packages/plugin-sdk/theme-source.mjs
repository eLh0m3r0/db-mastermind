/**
 * theme.css for plugin frames, made from the app's stylesheet (apps/desktop/src/renderer/src/styles.css): the custom
 * properties of its light, dark and high-contrast blocks, renamed `--dbm-*` and switched by the attributes the SDK
 * keeps on <html> (`data-theme`, `data-contrast`), and a few classes so a plain HTML page looks like the app.
 */

const BLOCKS = [
  [':root', ':root'],
  [':root.dark', ':root[data-theme="dark"]'],
  [':root.high-contrast', ':root[data-contrast="high"]'],
  [':root.dark.high-contrast', ':root[data-theme="dark"][data-contrast="high"]'],
]

/** The custom properties of one top-level block of the stylesheet, in order. */
function propertiesOf(css, selector) {
  const start = css.indexOf(`\n${selector} {`)
  if (start < 0) throw new Error(`styles.css has no "${selector} {" block`)
  const body = css.slice(css.indexOf('{', start) + 1, css.indexOf('\n}', start))
  const props = []
  for (const m of body.matchAll(/^\s*--([a-z0-9-]+):\s*([^;]+);/gm)) props.push([m[1], m[2].trim()])
  const scheme = /^\s*color-scheme:\s*([a-z]+);/m.exec(body)
  return { props, scheme: scheme?.[1] }
}

/** var(--x) inside a value names the renamed property. */
const renamed = (value) => value.replace(/var\(--([a-z0-9-]+)\)/g, 'var(--dbm-$1)')

export function themeCss(styles) {
  const css = styles.replace(/\r\n/g, '\n')
  const out = [
    '/* DB Mastermind plugin theme: generated from the app\'s stylesheet by packages/plugin-sdk/scripts/theme.mjs. Do not edit. */',
    '/* The SDK sets data-theme="light|dark" and data-contrast="high" on <html>; use the --dbm-* variables. */',
  ]
  for (const [from, to] of BLOCKS) {
    const { props, scheme } = propertiesOf(css, from)
    const lines = props.map(([name, value]) => `  --dbm-${name}: ${renamed(value)};`)
    if (from === ':root') lines.push('  --dbm-radius: 6px;', '  --dbm-radius-small: 4px;', '  --dbm-space: 8px;', '  --dbm-font-size: 13px;', '  --dbm-font-size-small: 12px;')
    if (scheme) lines.push(`  color-scheme: ${scheme};`)
    out.push(`${to} {\n${lines.join('\n')}\n}`)
  }
  out.push(CLASSES)
  return `${out.join('\n\n')}\n`
}

const CLASSES = `html,
body {
  margin: 0;
  background: var(--dbm-bg);
  color: var(--dbm-text);
  font-family: var(--dbm-font-sans);
  font-size: var(--dbm-font-size);
  line-height: 1.45;
}

.dbm-mono {
  font-family: var(--dbm-font-mono);
  font-size: var(--dbm-font-size-small);
}

.dbm-toolbar {
  display: flex;
  align-items: center;
  gap: var(--dbm-space);
  padding: 6px 10px;
  border-bottom: 1px solid var(--dbm-border);
  background: var(--dbm-bg-subtle);
}

.dbm-button {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 10px;
  border: 1px solid var(--dbm-border-strong);
  border-radius: var(--dbm-radius);
  background: var(--dbm-bg-elevated);
  color: var(--dbm-text);
  font: inherit;
  cursor: pointer;
}
.dbm-button:hover {
  background: var(--dbm-bg-hover);
}
.dbm-button:disabled {
  opacity: 0.5;
  cursor: default;
}
.dbm-button.primary {
  border-color: var(--dbm-accent);
  background: var(--dbm-accent);
  color: var(--dbm-accent-fg);
}
.dbm-button.primary:hover {
  background: var(--dbm-accent-hover);
}
.dbm-button:focus-visible,
.dbm-input:focus-visible,
.dbm-select:focus-visible {
  outline: 2px solid var(--dbm-accent);
  outline-offset: 1px;
}

.dbm-input,
.dbm-select {
  height: 28px;
  padding: 0 8px;
  border: 1px solid var(--dbm-border-strong);
  border-radius: var(--dbm-radius);
  background: var(--dbm-bg);
  color: var(--dbm-text);
  font: inherit;
}

.dbm-table {
  border-collapse: collapse;
  width: 100%;
}
.dbm-table th,
.dbm-table td {
  padding: 4px 8px;
  border-bottom: 1px solid var(--dbm-border);
  text-align: left;
  white-space: nowrap;
}
.dbm-table th {
  position: sticky;
  top: 0;
  background: var(--dbm-grid-header);
  color: var(--dbm-text-muted);
  font-weight: 600;
}
.dbm-table tbody tr:nth-child(even) {
  background: var(--dbm-grid-row-alt);
}

.dbm-badge {
  display: inline-block;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--dbm-accent-soft);
  color: var(--dbm-accent);
  font-size: var(--dbm-font-size-small);
}

.dbm-empty {
  padding: 32px 16px;
  color: var(--dbm-text-faint);
  text-align: center;
}`
