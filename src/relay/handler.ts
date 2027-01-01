import type { z } from 'zod'
import { knownBase64Url, toBase64Url } from '../core/bytes'
import { BODY_SIZES } from '../core/constants'
import { checkSend, hashReadKey, topicOf } from '../core/mailbox'
import { textOf } from '../core/read-text'
import { AckRequest, ANSWER_BYTES, type Delivered, HEARTBEAT, LONGEST_STREAM, PATHS, POLL_HOLD, ReadRequest, type RelayErrorCode, SendRequest } from '../core/wire'
import type { Limits, Mailboxes } from './mailboxes'
import { RateLimiter, type RateLimits } from './rate-limit'

// The relay itself: POST to send, read and ack. It sees topics, sealed bytes,
// sizes, times and IP addresses. It has no accounts, writes no logs, and never
// looks at the Origin header. It only needs web standards, so each host
// (index.ts for Bun, worker.ts for Cloudflare) is a few lines around it.

export const DEFAULTS: Limits & RateLimits = {
  mailboxMessages: 64,
  mailboxBytes: 1024 * 1024,
  mailboxIds: 4096,
  totalBytes: 256 * 1024 * 1024,
  perMinute: 240,
  burst: 120,
  // In a day, the longest a message stays: about 50 MiB, a fifth of the relay.
  bytesPerMinute: 32 * 1024,
  bytesBurst: 4 * 1024 * 1024,
  held: 32,
}

/** The largest body in base64url, with room for the rest of the request. */
export const MAX_REQUEST = Math.ceil((BODY_SIZES[3] * 4) / 3) + 8192

/** How often expired messages and idle addresses are forgotten. */
export const TIDY = 30_000

const HEADERS = {
  // Any page may use the relay, without cookies. It never needs to know which page.
  'access-control-allow-origin': '*',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
}

const STATUS: Record<RelayErrorCode, number> = { BAD_REQUEST: 400, BAD_SIGNATURE: 403, TOO_LARGE: 413, RATE_LIMITED: 429, MAILBOX_FULL: 409, RELAY_FULL: 507 }

const refuse = (error: RelayErrorCode) => Response.json({ error }, { status: STATUS[error], headers: HEADERS })
const reply = (body: unknown) => Response.json(body, { headers: HEADERS })
const text = (body: string, status = 200) => new Response(body, { status, headers: HEADERS })

/** What a relay answers to a request that needs no mailbox, or null for one that does. */
export function withoutMailboxes(request: Request): Response | null {
  const { pathname } = new URL(request.url)
  if (pathname === '/' && request.method === 'GET') return text("A Tryst relay. It holds sealed messages for a while and can't read them.\n")
  const known = pathname === PATHS.send || pathname === PATHS.read || pathname === PATHS.ack
  if (known && request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...HEADERS, 'access-control-allow-methods': 'POST', 'access-control-allow-headers': 'content-type', 'access-control-max-age': '86400' } })
  return known && request.method === 'POST' ? null : text('Not found\n', 404)
}

export type Handler = {
  /** Answers a request from an IP address. */
  fetch: (request: Request, ip: string) => Promise<Response>
  /** Forgets what has expired. */
  tidy: () => void
  /** Ends every open read. */
  close: () => void
}

export function createHandler({ mailboxes, limits, now = Date.now }: { mailboxes: Mailboxes; limits: RateLimits; now?: () => number }): Handler {
  const limiter = new RateLimiter(limits)
  const closing = new AbortController()

  /** The checks every request gets: its address's allowance, its size and its shape. */
  async function parse<T>(request: Request, ip: string, schema: z.ZodType<T>): Promise<T | Response> {
    if (!limiter.allow(ip, now())) return refuse('RATE_LIMITED')
    const body = await textOf(request.body, MAX_REQUEST)
    if (body === null) return refuse('TOO_LARGE')
    const json = ((): unknown => {
      try {
        return JSON.parse(body)
      } catch {
        return null
      }
    })()
    const parsed = schema.safeParse(json)
    return parsed.success ? parsed.data : refuse('BAD_REQUEST')
  }

  async function send(request: Request, ip: string): Promise<Response> {
    const parsed = await parse(request, ip, SendRequest)
    if (parsed instanceof Response) return parsed
    const { readHash, writeKey, id, ttl, body, signature } = parsed
    const bytes = knownBase64Url(body)
    const topic = checkSend({ readHash: knownBase64Url(readHash), writePublic: knownBase64Url(writeKey), id: knownBase64Url(id), ttlSeconds: ttl, body: bytes, signature: knownBase64Url(signature) })
    if (!topic) return refuse('BAD_SIGNATURE')
    if (!limiter.hasRoom(ip, bytes.length, now())) return refuse('RATE_LIMITED')
    const result = mailboxes.add(topic, { id, body: bytes, ttlSeconds: ttl }, now())
    if ('duplicate' in result && !result.duplicate) limiter.stored(ip, bytes.length, now())
    return 'refused' in result ? refuse(result.refused) : reply(result)
  }

  async function read(request: Request, ip: string): Promise<Response> {
    const parsed = await parse(request, ip, ReadRequest)
    if (parsed instanceof Response) return parsed
    const { boxes, wait } = parsed
    const topics = boxes.map((box) => topicOf(hashReadKey(knownBase64Url(box.readKey)), knownBase64Url(box.writeKey)))
    const cursors = boxes.map((box) => box.after)
    /** What came after the cursors, up to what one answer may carry. */
    const news = (): { messages: Delivered[]; more: boolean } => {
      const messages: Delivered[] = []
      let room = ANSWER_BYTES
      for (const [box, topic] of topics.entries()) {
        const found = mailboxes.read(topic, cursors[box], now(), room)
        for (const m of found.messages) messages.push({ box, id: m.id, body: toBase64Url(m.body), cursor: m.cursor })
        if (found.more) return { messages, more: true }
        room -= found.bytes
      }
      return { messages, more: false }
    }

    if (wait === 'now') return reply(news())
    const release = limiter.hold(ip, now())
    if (!release) return refuse('RATE_LIMITED')
    if (wait === 'poll') {
      const held = ending(request.signal, POLL_HOLD)
      try {
        const there = news()
        if (there.messages.length) return reply(there)
        await arrival(topics, held.signal)
        return reply(news())
      } finally {
        held.end()
        release()
      }
    }
    return stream(request, topics, () => {
      const { messages } = news()
      for (const m of messages) cursors[m.box] = m.cursor
      return messages
    }, release)
  }

  /**
   * Ends when the client leaves, the relay stops, or the time is up. Call `end`
   * when done with it: a timer left running would keep a sleeping host awake.
   * Cloudflare notices that a client left when the next heartbeat can't be
   * written, so there a stream keeps its place up to HEARTBEAT longer.
   */
  function ending(client: AbortSignal, ms: number): { signal: AbortSignal; end: () => void } {
    const over = new AbortController()
    const end = () => {
      clearTimeout(timer)
      for (const signal of [client, closing.signal]) signal.removeEventListener('abort', end)
      over.abort()
    }
    const timer = setTimeout(end, ms)
    for (const signal of [client, closing.signal]) signal.addEventListener('abort', end)
    if (client.aborted || closing.signal.aborted) end()
    return { signal: over.signal, end }
  }

  /** Waits until something arrives in one of the topics, or the signal ends it. */
  function arrival(topics: readonly Uint8Array[], signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal.aborted) return resolve()
      const done = () => {
        stop()
        signal.removeEventListener('abort', done)
        resolve()
      }
      const stop = mailboxes.watch(topics, done)
      signal.addEventListener('abort', done)
    })
  }

  /**
   * Server-sent events: a comment at once and every HEARTBEAT, so proxies pass
   * it on, and a line of JSON per message. The next messages are read from the
   * mailboxes only once the client has taken the last, so a slow one can't
   * make the relay hold everything in memory for it.
   */
  function stream(request: Request, topics: readonly Uint8Array[], news: () => Delivered[], release: () => void): Response {
    const encoder = new TextEncoder()
    const { signal: ended, end } = ending(request.signal, LONGEST_STREAM)
    let left = false
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const heartbeat = setInterval(() => controller.enqueue(encoder.encode(':\n\n')), HEARTBEAT)
        const finish = () => {
          clearInterval(heartbeat)
          release()
          // Unless the client closed it already.
          if (!left) controller.close()
        }
        if (ended.aborted) return finish()
        ended.addEventListener('abort', finish, { once: true })
        controller.enqueue(encoder.encode(': open\n\n'))
      },
      async pull(controller) {
        let messages = news()
        while (!messages.length && !ended.aborted) {
          await arrival(topics, ended)
          messages = news()
        }
        if (!ended.aborted) controller.enqueue(encoder.encode(messages.map((m) => `data: ${JSON.stringify(m)}\n\n`).join('')))
      },
      cancel() {
        left = true
        end()
      },
    })
    return new Response(body, { headers: { ...HEADERS, 'content-type': 'text/event-stream', 'x-accel-buffering': 'no' } })
  }

  async function ack(request: Request, ip: string): Promise<Response> {
    const parsed = await parse(request, ip, AckRequest)
    if (parsed instanceof Response) return parsed
    const { readKey, writeKey, ids } = parsed
    return reply({ deleted: mailboxes.ack(topicOf(hashReadKey(knownBase64Url(readKey)), knownBase64Url(writeKey)), ids) })
  }

  return {
    async fetch(request, ip) {
      try {
        const simple = withoutMailboxes(request)
        if (simple) return simple
        const { pathname } = new URL(request.url)
        return await (pathname === PATHS.send ? send : pathname === PATHS.read ? read : ack)(request, ip)
      } catch {
        // Nothing about a failed request is written down.
        return text('The relay failed\n', 500)
      }
    },
    tidy() {
      mailboxes.expire(now())
      limiter.tidy(now())
    },
    close: () => closing.abort(),
  }
}
