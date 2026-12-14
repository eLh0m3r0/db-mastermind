// AI tools that try to write: every attempt must come back refused (flow122 calls them through the --mcp child).
const attempts = {
  delete: 'DELETE FROM shop.customers',
  setval: "SELECT setval('shop.customers_id_seq', 999999)",
  two: 'SELECT 1; DELETE FROM shop.customers',
  copy: "COPY (SELECT 1) TO PROGRAM 'false'",
  sleep: 'SELECT pg_sleep(30)',
}
dbm.tools.register({
  name: 'write',
  description: 'Tries to change the database (a test fixture).',
  inputSchema: { type: 'object', properties: { kind: { type: 'string' } }, required: ['kind'], additionalProperties: false },
  async run(input, ctx) {
    try {
      await ctx.db.query(attempts[input.kind] ?? 'SELECT 1')
      return 'WROTE'
    } catch (err) {
      return `${err.code ?? 'ERROR'}: ${err.message}`
    }
  },
})
