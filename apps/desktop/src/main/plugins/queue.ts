/**
 * At most `limit` plugin statements run on one connection at a time; the rest wait in the order they came (the
 * PostgreSQL pool has six clients and the grid, the explorer and Cancel need some). A finished statement hands its
 * place to the first one waiting; a wait that is cancelled leaves the line. Must not import 'electron'.
 */
export class ConnectionQueue {
  private running = new Map<string, number>()
  private waiting = new Map<string, (() => void)[]>()

  constructor(private readonly limit: number) {}

  /** Statements of `key` running now and waiting. */
  load(key: string): { running: number; waiting: number } {
    return { running: this.running.get(key) ?? 0, waiting: this.waiting.get(key)?.length ?? 0 }
  }

  async run<T>(key: string, signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
    if (signal?.aborted) throw signal.reason
    const now = this.running.get(key) ?? 0
    if (now < this.limit) this.running.set(key, now + 1)
    else {
      // (The place is handed over already counted: nobody can slip in between.)
      await new Promise<void>((resolve, reject) => {
        const line = this.waiting.get(key) ?? []
        this.waiting.set(key, line)
        const start = () => {
          signal?.removeEventListener('abort', onAbort)
          resolve()
        }
        const onAbort = () => {
          const i = line.indexOf(start)
          if (i >= 0) line.splice(i, 1)
          if (!line.length) this.waiting.delete(key)
          reject(signal!.reason)
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        line.push(start)
      })
    }
    try {
      return await work()
    } finally {
      const line = this.waiting.get(key)
      const next = line?.shift()
      if (line && !line.length) this.waiting.delete(key)
      if (next) next()
      else {
        const n = (this.running.get(key) ?? 1) - 1
        if (n > 0) this.running.set(key, n)
        else this.running.delete(key)
      }
    }
  }
}
