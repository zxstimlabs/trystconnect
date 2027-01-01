import { randomBytes, toBase64Url } from '../core/bytes'
import type { RelayErrorCode } from '../core/wire'

export type Limits = {
  /** Messages one mailbox may hold, and their bytes. */
  mailboxMessages: number
  mailboxBytes: number
  /** Ids one mailbox remembers, of messages it holds and ones already deleted. */
  mailboxIds: number
  /** Bytes the whole relay may hold. */
  totalBytes: number
}

export type NewMessage = { id: string; body: Uint8Array; ttlSeconds: number }
export type Stored = { id: string; body: Uint8Array; cursor: string }

/**
 * The relay's mailboxes: per topic, an append-only log with a time limit.
 *
 * A cursor is the log's own random name and a number in it. If the relay
 * restarts and loses its mailboxes, the new log has another name, so an old
 * cursor reads it from the start rather than skipping what's new.
 */
export type Mailboxes = {
  /** Adds a message, unless its id has been here before. A deleted message's id still counts, until it would have expired. */
  add(topic: Uint8Array, message: NewMessage, now: number): { duplicate: boolean } | { refused: RelayErrorCode }
  /** What's in a mailbox after a cursor, oldest first, and no more than `room` bytes of it. */
  read(topic: Uint8Array, after: string | undefined, now: number, room: number): { messages: Stored[]; bytes: number; more: boolean }
  /** Deletes messages' bodies early. Their ids stay until they'd have expired, so a late repeat isn't delivered again. */
  ack(topic: Uint8Array, ids: readonly string[]): number
  /** Calls `wake` when a message arrives in one of the topics. Returns how to stop. */
  watch(topics: readonly Uint8Array[], wake: () => void): () => void
  expire(now: number): void
  close(): void
}

/** Who waits for a message in which topic. */
export class Arrivals {
  readonly #waiting = new Map<string, Set<() => void>>()

  tell(topic: Uint8Array): void {
    for (const wake of this.#waiting.get(toBase64Url(topic)) ?? []) wake()
  }

  watch(topics: readonly Uint8Array[], wake: () => void): () => void {
    const keys = topics.map(toBase64Url)
    for (const key of keys) this.#waiting.set(key, (this.#waiting.get(key) ?? new Set()).add(wake))
    return () => {
      for (const key of keys) {
        const set = this.#waiting.get(key)
        set?.delete(wake)
        if (!set?.size) this.#waiting.delete(key)
      }
    }
  }
}

type Message = { seq: number; body: Uint8Array | null; expires: number }
type Log = { name: string; next: number; /** By id, in the order they came. */ messages: Map<string, Message> }

/** How often adding a message looks through every mailbox for expired ones. */
const SWEEP = 1000

/** Mailboxes in memory only: stopping the relay loses them, and nothing is left of them. Plain JavaScript, so it runs on any host. */
export class MemoryMailboxes implements Mailboxes {
  readonly #limits: Limits
  readonly #arrivals = new Arrivals()
  readonly #logs = new Map<string, Log>()
  #bytes = 0
  #swept = 0

  constructor(limits: Limits) {
    this.#limits = limits
  }

  add(topic: Uint8Array, { id, body, ttlSeconds }: NewMessage, now: number): { duplicate: boolean } | { refused: RelayErrorCode } {
    if (now - this.#swept >= SWEEP) this.expire(now)
    const key = toBase64Url(topic)
    const log = this.#current(key, now) ?? { name: toBase64Url(randomBytes(9)), next: 1, messages: new Map<string, Message>() }
    if (log.messages.has(id)) return { duplicate: true }
    const held = [...log.messages.values()].flatMap((m) => m.body ?? [])
    const bytes = held.reduce((sum, b) => sum + b.length, 0)
    if (log.messages.size >= this.#limits.mailboxIds || held.length >= this.#limits.mailboxMessages || bytes + body.length > this.#limits.mailboxBytes) return { refused: 'MAILBOX_FULL' }
    if (this.#bytes + body.length > this.#limits.totalBytes) return { refused: 'RELAY_FULL' }
    log.messages.set(id, { seq: log.next++, body, expires: now + ttlSeconds * 1000 })
    this.#logs.set(key, log)
    this.#bytes += body.length
    this.#arrivals.tell(topic)
    return { duplicate: false }
  }

  read(topic: Uint8Array, after: string | undefined, now: number, room: number): { messages: Stored[]; bytes: number; more: boolean } {
    const log = this.#current(toBase64Url(topic), now)
    if (!log) return { messages: [], bytes: 0, more: false }
    const [name, seq] = (after ?? '').split('.')
    const from = name === log.name && seq && /^\d{1,15}$/.test(seq) ? Number(seq) : 0
    const messages: Stored[] = []
    let bytes = 0
    for (const [id, message] of log.messages) {
      if (message.seq <= from || !message.body) continue
      if (bytes + message.body.length > room) return { messages, bytes, more: true }
      bytes += message.body.length
      messages.push({ id, body: message.body, cursor: `${log.name}.${message.seq}` })
    }
    return { messages, bytes, more: false }
  }

  ack(topic: Uint8Array, ids: readonly string[]): number {
    const log = this.#logs.get(toBase64Url(topic))
    return ids.filter((id) => {
      const message = log?.messages.get(id)
      return message ? this.#empty(message) : false
    }).length
  }

  watch(topics: readonly Uint8Array[], wake: () => void): () => void {
    return this.#arrivals.watch(topics, wake)
  }

  expire(now: number): void {
    this.#swept = now
    for (const key of this.#logs.keys()) this.#current(key, now)
  }

  close(): void {
    this.#logs.clear()
    this.#bytes = 0
  }

  /** A topic's log without what has expired, or undefined when nothing is left of it. */
  #current(key: string, now: number): Log | undefined {
    const log = this.#logs.get(key)
    if (!log) return undefined
    for (const [id, message] of log.messages) {
      if (message.expires > now) continue
      this.#empty(message)
      log.messages.delete(id)
    }
    if (log.messages.size) return log
    this.#logs.delete(key)
    return undefined
  }

  /** Overwrites a message and lets go of it. False if it was gone already. */
  #empty(message: Message): boolean {
    if (!message.body) return false
    this.#bytes -= message.body.length
    message.body.fill(0)
    message.body = null
    return true
  }
}
