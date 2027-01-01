import { createHandler, DEFAULTS, MAX_REQUEST, TIDY } from './handler'
import { type Limits, MemoryMailboxes } from './mailboxes'
import type { RateLimits } from './rate-limit'
import { SqliteMailboxes } from './sqlite-mailboxes'

// The relay as a Bun server.

export type RelayOptions = {
  port?: number
  /** Where to listen: this computer only, unless told otherwise. */
  hostname?: string
  /** A database file. Without one, messages are only in memory. */
  path?: string
  limits?: Partial<Limits & RateLimits>
  /** For tests: the clock, in milliseconds. */
  now?: () => number
}

export type Relay = { url: string; port: number; stop: () => Promise<void> }

export function startRelay({ port = 0, hostname = '127.0.0.1', path, limits = {}, now = Date.now }: RelayOptions = {}): Relay {
  const all = { ...DEFAULTS, ...limits }
  const mailboxes = path === undefined ? new MemoryMailboxes(all) : new SqliteMailboxes(path, all)
  const handler = createHandler({ mailboxes, limits: all, now })
  const tidy = setInterval(() => handler.tidy(), TIDY)
  const server = Bun.serve({
    port,
    hostname,
    // Longer than a quiet stream's heartbeat and a held poll; Bun's default would cut both.
    idleTimeout: 60,
    // Bun cuts off what's longer without a word, so the handler gets to refuse most of them with a code.
    maxRequestBodySize: MAX_REQUEST * 2,
    fetch: (request, bun) => handler.fetch(request, bun.requestIP(request)?.address ?? ''),
  })
  return {
    url: `http://${hostname}:${server.port}`,
    port: server.port ?? port,
    async stop() {
      clearInterval(tidy)
      handler.close()
      await server.stop(true)
      mailboxes.close()
    },
  }
}
