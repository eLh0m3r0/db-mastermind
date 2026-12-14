import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { FILE_LIMITS, MAX_RUNNING_SANDBOXES, PLUGIN_QUERY_LIMITS, STORAGE_LIMITS, TOOL_LIMITS } from '@dbmastermind/core'
import { PLUGIN_VALUE_LIMITS } from '../src/main/plugins/call-table'
import { PLUGIN_TAB_LIMITS } from '../src/main/plugins/calls'

// The guide's Limits table (docs/plugins.md) is what plugin authors read: every number in it must be the code's.
const guide = readFileSync(fileURLToPath(new URL('../../../docs/plugins.md', import.meta.url)), 'utf8')

function limitsTable(): Map<string, string> {
  const section = guide.split('\n## Limits\n')[1]?.split('\n## ')[0] ?? ''
  const rows = new Map<string, string>()
  for (const line of section.split('\n')) {
    const cells = line.split('|').map((c) => c.trim())
    if (cells.length !== 4 || cells[1] === 'What' || /^-+$/.test(cells[1]!)) continue
    rows.set(cells[1]!, cells[2]!)
  }
  return rows
}

const n = (x: number) => x.toLocaleString('en-US')
const KB = 1024
const MB = 1024 * 1024
const GB = 1024 * MB

/** What each row must say, made from the constants. */
const expected: Record<string, string[]> = {
  'A query': [
    `${n(PLUGIN_QUERY_LIMITS.defaultRows)} rows by default`,
    `at most ${n(PLUGIN_QUERY_LIMITS.maxRows)}`,
    `${PLUGIN_QUERY_LIMITS.defaultTimeoutMs / 1000} s by default`,
    `at most ${PLUGIN_QUERY_LIMITS.maxTimeoutMs / 60_000} min`,
  ],
  'Statements at once': [`${PLUGIN_QUERY_LIMITS.perConnection} per connection`, `${PLUGIN_TAB_LIMITS.pendingStatements} per tab`],
  'SQL text / parameters': [`${n(PLUGIN_QUERY_LIMITS.maxSqlChars)} characters / ${PLUGIN_QUERY_LIMITS.maxParams} parameters`],
  "A stored value / a plugin's local data": [`${STORAGE_LIMITS.value / MB} MB of JSON / ${STORAGE_LIMITS.pluginLocal / MB} MB`],
  Keys: [`${n(STORAGE_LIMITS.keys)} per store`],
  '`payload` and `state`': [`${PLUGIN_VALUE_LIMITS.payload / KB} KB of JSON each`],
  'Values in general': [`nested at most ${PLUGIN_VALUE_LIMITS.depth} deep`],
  '`copyText`': [`${PLUGIN_VALUE_LIMITS.text / MB} MB`],
  Files: [`${PLUGIN_TAB_LIMITS.openFiles} open per tab`, `${PLUGIN_VALUE_LIMITS.text / MB} MB per write`, `${PLUGIN_TAB_LIMITS.fileBytes / GB} GB per file`, 'one save dialog at a time'],
  '`openQuery` / `openTable` / `openView`': [`${PLUGIN_TAB_LIMITS.opens.count} per ${PLUGIN_TAB_LIMITS.opens.ms / 1000} s per tab`],
  '`toast`': [`${PLUGIN_TAB_LIMITS.toasts.count} per ${PLUGIN_TAB_LIMITS.toasts.ms / 1000} s per tab`, `${PLUGIN_VALUE_LIMITS.toast} characters`],
  '`setTitle`': [`${PLUGIN_VALUE_LIMITS.title} characters`],
  'An AI tool call': [
    `${TOOL_LIMITS.statements} statements`,
    `${n(TOOL_LIMITS.rowsPerStatement)} rows each`,
    `${TOOL_LIMITS.memoryBytes / MB} MB of memory`,
    `${TOOL_LIMITS.cpuMs / 1000} s of JavaScript`,
    `${TOOL_LIMITS.totalMs / 1000} s in all`,
    `at most ${n(TOOL_LIMITS.resultChars)} characters`,
    `at most ${MAX_RUNNING_SANDBOXES} tool calls run at once`,
  ],
  'A package': [
    `${FILE_LIMITS.pluginPackage / MB} MB packed`,
    `${FILE_LIMITS.pluginUnpacked / MB} MB unpacked`,
    `${n(FILE_LIMITS.pluginFiles)} files`,
    `${FILE_LIMITS.pluginFile / MB} MB per file`,
    `\`plugin.json\` ${FILE_LIMITS.pluginManifest / KB} KB`,
  ],
}

describe("the guide's Limits table", () => {
  const rows = limitsTable()

  it('has every row the code knows, and no row it does not', () => {
    expect(rows.size).toBeGreaterThan(10)
    expect([...rows.keys()].sort()).toEqual(Object.keys(expected).sort())
  })

  for (const [what, parts] of Object.entries(expected)) {
    it(`${what}: the numbers are the code's`, () => {
      const said = rows.get(what) ?? ''
      for (const part of parts) expect(said, `${what}: "${said}" should say "${part}"`).toContain(part)
    })
  }

  it('every number in the table is one the test checks', () => {
    // A number added to a row without a constant behind it fails here (ordinals and "one" are words, not digits).
    const checked = Object.values(expected).flat().join(' ')
    for (const [what, said] of rows) {
      for (const number of said.match(/\d[\d,]*/g) ?? []) {
        expect(checked, `${what}: ${number} is not checked against the code`).toMatch(new RegExp(`(^|[^\\d,])${number.replace(/,/g, ',')}([^\\d,]|$)`))
      }
    }
  })
})
