// The hostile test plugin (e2e/flow122): the SDK as every plugin has it, and the raw port next to it, so the flow can
// send what the SDK would never send. Attacks themselves are run by the flow inside this frame.
import dbm from '/@dbm/sdk.js'

// What the page's own script may do at load (not through the test driver, which may bypass the page's CSP).
const atLoad = { violations: [] }
document.addEventListener('securitypolicyviolation', (e) => atLoad.violations.push(e.violatedDirective))
for (const [name, fn] of Object.entries({ eval: () => eval('1 + 1'), function: () => new Function('return 2')(), timeoutString: () => setTimeout('1', 0) })) {
  try {
    fn()
    atLoad[name] = 'ran'
  } catch (e) {
    atLoad[name] = `blocked: ${e.name}`
  }
}
window.atLoad = atLoad

let rawPort
let nextId = 1_000_000
const waiting = new Map()
window.addEventListener('message', (event) => {
  if (rawPort || event.source !== window.parent || event.data?.type !== 'dbm:init' || !event.ports?.[0]) return
  rawPort = event.ports[0]
  rawPort.addEventListener('message', (e) => {
    const w = waiting.get(e.data?.id)
    if (w) {
      waiting.delete(e.data.id)
      w(e.data)
    }
  })
})

/** Sends anything over the port and resolves with main's answer (`{ id, ok, value | error }`). */
window.raw = (message) =>
  new Promise((resolve) => {
    const id = nextId++
    waiting.set(id, resolve)
    rawPort.postMessage({ id, ...message })
  })
window.rawSend = (message) => rawPort.postMessage(message)

const context = await dbm.ready
document.getElementById('status').textContent = `ready on ${context.connection.name}`
