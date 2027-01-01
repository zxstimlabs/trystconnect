import { hmac } from '@noble/hashes/hmac'
import { sha256 } from '@noble/hashes/sha2'
import { randomBytes, toBase64Url, utf8ToBytes } from '../core/bytes'
import { DAY } from '../core/constants'

export type RateLimits = {
  /** Requests one address may make in a minute, on average, and at once. */
  perMinute: number
  burst: number
  /** The same for the bytes it leaves here, so that one address can't fill the relay. */
  bytesPerMinute: number
  bytesBurst: number
  /** Long polls and streams one address may hold open. */
  held: number
}

type Client = { tokens: number; bytes: number; at: number; held: number }

/** An address's network, for IPv6: one home or phone has a whole /64 to pick from. */
function networkOf(ip: string): string {
  const plain = ip.replace(/^::ffff:(?=\d+\.)/i, '')
  if (!plain.includes(':')) return plain
  const [head = '', tail] = plain.split('::')
  const start = head ? head.split(':') : []
  const end = tail ? tail.split(':') : []
  const groups = tail === undefined ? start : [...start, ...Array<string>(Math.max(0, 8 - start.length - end.length)).fill('0'), ...end]
  return groups.slice(0, 4).join(':')
}

/**
 * Limits what one address can ask for. It never keeps an address: only a hash
 * with a salt that lives in memory and changes every day.
 */
export class RateLimiter {
  readonly #limits: RateLimits
  #salt = randomBytes(32)
  #day = 0
  #clients = new Map<string, Client>()

  constructor(limits: RateLimits) {
    this.#limits = limits
  }

  #client(ip: string, now: number): Client {
    const day = Math.floor(now / DAY)
    if (day !== this.#day) {
      this.#day = day
      this.#salt = randomBytes(32)
      this.#clients = new Map()
    }
    const key = toBase64Url(hmac(sha256, this.#salt, utf8ToBytes(networkOf(ip))))
    const known = this.#clients.get(key)
    if (known) return known
    const fresh = { tokens: this.#limits.burst, bytes: this.#limits.bytesBurst, at: now, held: 0 }
    this.#clients.set(key, fresh)
    return fresh
  }

  /** What an address may use now, with what it got back since it was last here. */
  #refilled(client: Client, now: number): { tokens: number; bytes: number } {
    const minutes = (now - client.at) / 60_000
    return { tokens: Math.min(this.#limits.burst, client.tokens + minutes * this.#limits.perMinute), bytes: Math.min(this.#limits.bytesBurst, client.bytes + minutes * this.#limits.bytesPerMinute) }
  }

  /** Counts a request. False when the address has made too many. */
  allow(ip: string, now: number): boolean {
    const client = this.#client(ip, now)
    Object.assign(client, this.#refilled(client, now), { at: now })
    if (client.tokens < 1) return false
    client.tokens--
    return true
  }

  /** Whether the address may leave this many bytes more. Call `stored` once they're there. */
  hasRoom(ip: string, bytes: number, now: number): boolean {
    return this.#refilled(this.#client(ip, now), now).bytes >= bytes
  }
  stored(ip: string, bytes: number, now: number): void {
    this.#client(ip, now).bytes -= bytes
  }

  /** Counts a request that stays open. Returns how to end it, or null when the address holds too many. */
  hold(ip: string, now: number): (() => void) | null {
    const client = this.#client(ip, now)
    if (client.held >= this.#limits.held) return null
    client.held++
    let ended = false
    return () => {
      if (!ended) client.held--
      ended = true
    }
  }

  /** Forgets addresses that are back at their full allowance. */
  tidy(now: number): void {
    for (const [key, client] of this.#clients) {
      const { tokens, bytes } = this.#refilled(client, now)
      if (!client.held && tokens >= this.#limits.burst && bytes >= this.#limits.bytesBurst) this.#clients.delete(key)
    }
  }
}
