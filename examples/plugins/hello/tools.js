// The plugin's AI tools: a classic script run in a sandbox with the language and nothing else.
dbm.tools.register({
  name: 'vip_customers',
  description: 'Lists the VIP customers (name and email) of the customers table.',
  inputSchema: { type: 'object', properties: { limit: { type: 'number', description: 'At most this many (default 20).' } }, additionalProperties: false },
  async run(input, ctx) {
    const table = ctx.matches[0]
    if (!table) return 'There is no customers table on this connection.'
    const mysql = ctx.connection.driver === 'mysql' || ctx.connection.driver === 'mariadb'
    const quote = (name) => (mysql ? '`' + name.replaceAll('`', '``') + '`' : '"' + name.replaceAll('"', '""') + '"')
    const from = table.schema ? quote(table.schema) + '.' + quote(table.name) : quote(table.name)
    const limit = Math.max(1, Math.min(Math.floor(Number(input.limit)) || 20, 100))
    const r = await ctx.db.query('SELECT name, email FROM ' + from + ' WHERE vip = :vip ORDER BY name', { params: { vip: true }, maxRows: limit })
    return { customers: r.rows.map(([name, email]) => ({ name, email })), more: r.truncated }
  },
})
