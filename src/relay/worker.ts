import { createHandler, DEFAULTS, TIDY, withoutMailboxes } from './handler'
import { MemoryMailboxes } from './mailboxes'

// The relay on Cloudflare. A Worker alone won't do: two clients can reach two
// copies of it, which don't share anything. So every request goes on to one
// Durable Object, and that holds the mailboxes.
//
// It holds them in memory, and never in the object's storage: Cloudflare can
// restore what was stored there for 30 days, deleted or not. The object sleeps
// when nobody has used it for a while, and then they're lost, as when any
// relay restarts. Nothing here may leave a timer running, or it never sleeps.

/** What's used of Cloudflare's own types. */
type Env = { RELAY: { idFromName: (name: string) => unknown; get: (id: unknown) => { fetch: (request: Request) => Promise<Response> } } }

// An object has 128 MB of memory, for everything.
const LIMITS = { ...DEFAULTS, totalBytes: 48 * 1024 * 1024 }

export class Relay {
  readonly #handler = createHandler({ mailboxes: new MemoryMailboxes(LIMITS), limits: LIMITS })
  #tidied = 0

  async fetch(request: Request): Promise<Response> {
    if (Date.now() - this.#tidied >= TIDY) {
      this.#tidied = Date.now()
      this.#handler.tidy()
    }
    // Cloudflare writes this header itself, whatever the client sent.
    return this.#handler.fetch(request, request.headers.get('cf-connecting-ip') ?? '')
  }
}

export default {
  async fetch(request: Request, { RELAY }: Env): Promise<Response> {
    // What needs no mailbox doesn't wake the object.
    return withoutMailboxes(request) ?? RELAY.get(RELAY.idFromName('relay')).fetch(request)
  },
}
