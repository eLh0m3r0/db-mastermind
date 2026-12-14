import variant from '@jitl/quickjs-singlefile-mjs-release-sync'
import { newQuickJSWASMModuleFromVariant, type QuickJSContext, type QuickJSHandle, type QuickJSRuntime } from 'quickjs-emscripten-core'

/**
 * A plugin's AI tools run in QuickJS compiled to WebAssembly (docs/specs/plugins.md, "AI tools"): the language and
 * nothing else — no fetch, timers, require, file or process access. Every call gets a WebAssembly instance of its own
 * (a couple of milliseconds), so nothing survives a call and a call that is stopped half way is simply dropped.
 *
 * Values cross the wall as JSON text only: the host never walks an object the tool made. The host functions are
 * picked up by a prelude that removes them from the global object before the plugin's code runs, so the plugin's code
 * reaches them only through the frozen `ctx` it is given.
 *
 * No asyncify: a host call returns a QuickJS promise the host settles later, then runs the pending jobs.
 */

export const TOOL_LIMITS = {
  memoryBytes: 128 * 1024 * 1024,
  stackBytes: 1024 * 1024,
  /** Running JavaScript (the interrupt handler counts it). */
  cpuMs: 60_000,
  /** The whole call, waiting for the database included. */
  totalMs: 180_000,
  statements: 40,
  rowsPerStatement: 5000,
  resultChars: 100_000,
}

export type SandboxLimits = typeof TOOL_LIMITS

/** Tool calls running at once in this process; the others wait, and the wait counts toward their deadline. */
export const MAX_RUNNING_SANDBOXES = 4
let running = 0
const waiting: (() => void)[] = []

/** A place among the running sandboxes, or a SandboxError once `ms` passed or `signal` was aborted while waiting. */
function sandboxSlot(ms: number, signal?: AbortSignal): Promise<() => void> {
  const release = () => {
    const next = waiting.shift()
    if (next) next()
    else running--
  }
  if (running < MAX_RUNNING_SANDBOXES) {
    running++
    return Promise.resolve(once(release))
  }
  return new Promise((resolve, reject) => {
    const go = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      resolve(once(release))
    }
    const leave = (message: string) => {
      const i = waiting.indexOf(go)
      if (i >= 0) waiting.splice(i, 1)
      signal?.removeEventListener('abort', stop)
      reject(new SandboxError(message))
    }
    const stop = () => {
      clearTimeout(timer)
      leave('Stopped.')
    }
    const timer = setTimeout(() => leave(`Stopped: the tool waited more than ${Math.round(ms / 1000)} s for other tools to finish.`), ms)
    signal?.addEventListener('abort', stop, { once: true })
    waiting.push(go)
    if (signal?.aborted) stop()
  })
}

function once(fn: () => void): () => void {
  let done = false
  return () => {
    if (!done) (done = true), fn()
  }
}

/** How many sandboxes run now (tests). */
export const runningSandboxes = () => running

export class SandboxError extends Error {
  override name = 'SandboxError'
}

/** What a tool's code may ask the host for; each answer is JSON text, each failure an Error whose message it sees. */
export interface SandboxHost {
  query(sql: string, options: unknown): Promise<unknown>
  schema(options: unknown): Promise<unknown>
  sharedGet(key: string): Promise<unknown>
}

const NO_HOST: SandboxHost = {
  query: () => Promise.reject(new Error('No database while the tools are listed.')),
  schema: () => Promise.reject(new Error('No database while the tools are listed.')),
  sharedGet: () => Promise.reject(new Error('No storage while the tools are listed.')),
}

/** Defines `dbm`, takes the host functions off the global object, and evaluates to the two functions the host calls. */
const PRELUDE = `(() => {
  'use strict';
  const g = globalThis;
  const hostQuery = g.__dbm_query, hostSchema = g.__dbm_schema, hostShared = g.__dbm_shared;
  delete g.__dbm_query; delete g.__dbm_schema; delete g.__dbm_shared;
  const parse = JSON.parse, stringify = JSON.stringify, freeze = Object.freeze, PromiseCtor = Promise;
  const tools = [];
  const register = (def) => {
    if (typeof def !== 'object' || def === null) throw new TypeError('dbm.tools.register needs an object');
    if (typeof def.run !== 'function') throw new TypeError('A tool needs run(input, ctx)');
    tools.push({ name: def.name, description: def.description, inputSchema: def.inputSchema, run: def.run });
  };
  Object.defineProperty(g, 'dbm', { value: freeze({ apiVersion: 0, tools: freeze({ register }) }), enumerable: false, writable: false, configurable: false });
  const json = (v) => stringify(v === undefined ? {} : v);
  const list = () => stringify(tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })));
  const call = (name, inputJson, ctxJson) => {
    const tool = tools.find((t) => t.name === name);
    if (!tool) return PromiseCtor.reject(new Error('This plugin has no tool ' + name + ' any more.'));
    const info = parse(ctxJson);
    const ctx = freeze({
      connection: freeze(info.connection),
      matches: freeze(info.matches.map(freeze)),
      language: info.language,
      db: freeze({
        query: (sql, options) => hostQuery(String(sql), json(options)).then(parse),
        schema: (options) => hostSchema(json(options)).then(parse),
      }),
      storage: freeze({ shared: freeze({ get: (key) => hostShared(String(key)).then(parse) }) }),
    });
    return PromiseCtor.resolve()
      .then(() => tool.run(parse(inputJson), ctx))
      .then((v) => (typeof v === 'string' ? v : v === undefined ? 'The tool returned nothing.' : stringify(v)));
  };
  return { list, call };
})()`

class Sandbox {
  private cpuUsed = 0
  private sliceStart: number | undefined
  private readonly endAt: number
  dead = false
  pending = 0
  failure: string | undefined

  private constructor(
    readonly runtime: QuickJSRuntime,
    readonly vm: QuickJSContext,
    private readonly limits: SandboxLimits,
  ) {
    this.endAt = Date.now() + limits.totalMs
    runtime.setMemoryLimit(limits.memoryBytes)
    runtime.setMaxStackSize(limits.stackBytes)
    runtime.setInterruptHandler(() => {
      const now = Date.now()
      return this.dead || now > this.endAt || (this.sliceStart !== undefined && this.cpuUsed + (now - this.sliceStart) > this.limits.cpuMs)
    })
  }

  static async open(limits: SandboxLimits): Promise<Sandbox> {
    const module = await newQuickJSWASMModuleFromVariant(variant)
    const runtime = module.newRuntime()
    return new Sandbox(runtime, runtime.newContext(), limits)
  }

  /** Runs `fn` in the VM, counting the time it takes as running JavaScript. */
  enter<T>(fn: () => T): T {
    this.sliceStart = Date.now()
    try {
      return fn()
    } finally {
      this.cpuUsed += Date.now() - this.sliceStart
      this.sliceStart = undefined
    }
  }

  timeLeft(): number {
    return this.endAt - Date.now()
  }

  cpuExceeded(): boolean {
    return this.cpuUsed > this.limits.cpuMs
  }

  pump(): void {
    if (this.dead) return
    const r = this.enter(() => this.runtime.executePendingJobs())
    if (r.error) {
      this.failure ??= this.errorText(r.error)
      r.error.dispose()
    }
  }

  errorText(handle: QuickJSHandle): string {
    if (this.cpuExceeded()) return `Stopped: the tool ran JavaScript for more than ${Math.round(this.limits.cpuMs / 1000)} s.`
    if (this.timeLeft() <= 0) return `Stopped: the tool took more than ${Math.round(this.limits.totalMs / 1000)} s.`
    let e: unknown
    try {
      e = this.vm.dump(handle)
    } catch {
      return 'The tool failed.'
    }
    if (e && typeof e === 'object') {
      const o = e as { name?: unknown; message?: unknown }
      // A plain Error is its message; another kind keeps its name (a TypeError tells the model what went wrong).
      const message = typeof o.message === 'string' ? o.message : ''
      const text = typeof o.name === 'string' && o.name !== 'Error' ? `${o.name}: ${message}` : message || 'Error'
      if (/out of memory/i.test(text)) return `Stopped: the tool used more than ${Math.round(this.limits.memoryBytes / 1024 / 1024)} MB of memory.`
      if (/interrupted/i.test(text)) return 'Stopped: the tool ran too long.'
      return text.slice(0, 2000)
    }
    return String(e).slice(0, 2000)
  }

  /** A host function the prelude picks up: string arguments only, a promise of JSON text back. */
  hostFunction(name: string, work: (...args: string[]) => Promise<unknown>): void {
    const fn = this.vm.newFunction(name, (...handles) => {
      const args = handles.map((h) => (this.vm.typeof(h) === 'string' ? this.vm.getString(h) : undefined))
      const deferred = this.vm.newPromise()
      this.pending++
      const settle = (ok: boolean, value: string) => {
        this.pending--
        if (this.dead) return
        const h = ok ? this.vm.newString(value) : this.vm.newError(value)
        if (ok) deferred.resolve(h)
        else deferred.reject(h)
        h.dispose()
        this.pump()
        this.afterJobs()
      }
      const run = args.every((a) => a !== undefined) ? Promise.resolve().then(() => work(...(args as string[]))) : Promise.reject(new Error(`${name}: wrong arguments`))
      run.then(
        (v) => {
          let text: string
          try {
            text = JSON.stringify(v ?? null)
          } catch {
            return settle(false, 'The answer could not be passed to the tool.')
          }
          settle(true, text)
        },
        (err: unknown) => settle(false, err instanceof Error ? err.message : String(err)),
      )
      return deferred.handle
    })
    this.vm.setProp(this.vm.global, name, fn)
    fn.dispose()
  }

  /** Called after the VM ran: lets the caller find a promise that can never settle (nothing pending anywhere). */
  afterJobs: () => void = () => {}

  kill(): void {
    // The instance is dropped, not disposed: a call stopped half way leaves handles QuickJS would assert on.
    this.dead = true
  }
}

function evaluate(s: Sandbox, code: string, filename: string): QuickJSHandle {
  const r = s.enter(() => s.vm.evalCode(code, filename, { type: 'global', strict: false }))
  if (r.error) {
    const text = s.errorText(r.error)
    r.error.dispose()
    throw new SandboxError(`${filename}: ${text}`)
  }
  return r.value
}

async function prepared(code: string, filename: string, host: SandboxHost, limits: SandboxLimits) {
  const s = await Sandbox.open(limits)
  s.hostFunction('__dbm_query', (sql, options) => host.query(sql!, JSON.parse(options!)))
  s.hostFunction('__dbm_schema', (options) => host.schema(JSON.parse(options!)))
  s.hostFunction('__dbm_shared', (key) => host.sharedGet(key!))
  const internal = evaluate(s, PRELUDE, 'dbm-prelude.js')
  const user = evaluate(s, code, filename)
  user.dispose()
  s.pump()
  return { s, internal }
}

export interface SandboxToolDefinition {
  name: string
  description: string
  inputSchema: unknown
}

/** Runs a tools file once with no database behind it and returns what it registered (raw: tools.ts checks it). */
export async function listSandboxTools(code: string, filename: string, limits: Partial<SandboxLimits> = {}): Promise<SandboxToolDefinition[]> {
  const all = { ...TOOL_LIMITS, ...limits, totalMs: Math.min(limits.totalMs ?? 10_000, TOOL_LIMITS.totalMs), cpuMs: Math.min(limits.cpuMs ?? 5000, TOOL_LIMITS.cpuMs) }
  const { s, internal } = await prepared(code, filename, NO_HOST, all)
  try {
    const list = s.vm.getProp(internal, 'list')
    const r = s.enter(() => s.vm.callFunction(list, s.vm.undefined))
    if (r.error) throw new SandboxError(`${filename}: ${s.errorText(r.error)}`)
    if (s.vm.typeof(r.value) !== 'string') throw new SandboxError(`${filename}: the tools could not be listed.`)
    const text = s.vm.getString(r.value)
    if (text.length > 1_000_000) throw new SandboxError(`${filename}: the tool list is larger than 1 MB.`)
    const parsed = JSON.parse(text) as unknown
    if (!Array.isArray(parsed)) throw new SandboxError(`${filename}: the tools could not be listed.`)
    return parsed as SandboxToolDefinition[]
  } finally {
    s.kill()
  }
}

/**
 * Calls one tool in a fresh sandbox: the file runs again, registers its tools, and `name` runs with `input` and a
 * `ctx` made of `context` (JSON data) and the host's functions. Resolves to the tool's answer as text (cut at the
 * result limit), rejects with a SandboxError when the tool threw or a limit stopped it.
 */
export async function callSandboxTool(options: {
  code: string
  filename: string
  name: string
  input: unknown
  context: { connection: unknown; matches: unknown[]; language: string }
  host: SandboxHost
  limits?: Partial<SandboxLimits>
  signal?: AbortSignal
}): Promise<string> {
  const limits = { ...TOOL_LIMITS, ...options.limits }
  const started = Date.now()
  const release = await sandboxSlot(limits.totalMs, options.signal)
  try {
    return await runSandboxTool(options, { ...limits, totalMs: Math.max(1, limits.totalMs - (Date.now() - started)) })
  } finally {
    release()
  }
}

async function runSandboxTool(options: Parameters<typeof callSandboxTool>[0], limits: SandboxLimits): Promise<string> {
  const { s, internal } = await prepared(options.code, options.filename, options.host, limits)
  try {
    const call = s.vm.getProp(internal, 'call')
    const args = [s.vm.newString(options.name), s.vm.newString(JSON.stringify(options.input ?? {})), s.vm.newString(JSON.stringify(options.context))]
    const r = s.enter(() => s.vm.callFunction(call, s.vm.undefined, ...args))
    if (r.error) throw new SandboxError(s.errorText(r.error))
    const settled = s.vm.resolvePromise(r.value)
    let finish: (v: { ok: true; text: string } | { ok: false; message: string }) => void = () => {}
    const outcome = new Promise<{ ok: true; text: string } | { ok: false; message: string }>((resolve) => (finish = resolve))
    let done = false
    void settled.then((result) => {
      done = true
      if (result.error) finish({ ok: false, message: s.errorText(result.error) })
      else if (s.vm.typeof(result.value) !== 'string') finish({ ok: false, message: 'The tool returned no text.' })
      else finish({ ok: true, text: s.vm.getString(result.value) })
    })
    // A run that waits for nothing the host is doing and no job is left: it can never end.
    s.afterJobs = () =>
      setImmediate(() => {
        if (done) return
        if (s.failure) finish({ ok: false, message: s.failure })
        else if (s.pending === 0) finish({ ok: false, message: 'The tool waits for something that never happens (a promise nobody settles).' })
      })
    const timer = setTimeout(() => finish({ ok: false, message: `Stopped: the tool took more than ${Math.round(limits.totalMs / 1000)} s.` }), Math.max(0, s.timeLeft()))
    const onAbort = () => finish({ ok: false, message: 'Stopped.' })
    options.signal?.addEventListener('abort', onAbort, { once: true })
    if (options.signal?.aborted) onAbort()
    s.pump()
    s.afterJobs()
    try {
      const result = await outcome
      if (!result.ok) throw new SandboxError(result.message)
      const text = result.text
      if (text.length <= limits.resultChars) return text
      // The notice counts too: what reaches the model is never longer than resultChars.
      const notice = `\n… (cut at ${limits.resultChars} characters: ask the tool for fewer rows or columns, or a narrower filter)`
      return text.slice(0, Math.max(0, limits.resultChars - notice.length)) + notice
    } finally {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
    }
  } finally {
    s.kill()
  }
}
