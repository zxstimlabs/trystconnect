import { afterEach } from 'bun:test'
import { knownBase64Url, toBase64Url } from '../src/core/bytes'
import { TrystError } from '../src/core/errors'
import { mailbox, type Mailbox, signSend } from '../src/core/mailbox'
import type { Fetch } from '../src/core/relay-client'
import type { ReadBox, SendRequest } from '../src/core/wire'
import { type Relay, type RelayOptions, startRelay } from '../src/relay'

/**
 * How long a slow test may run: one with Anvil, several processes or a relay
 * that goes down. Pass it as test()'s third argument, or to setDefaultTimeout().
 */
export const SLOW_TEST_MS = 60_000

/** Starts relays that stop after each test. Every one is on this computer: no test uses the network. */
export function useRelays(): (options?: RelayOptions) => Relay {
  const running: Relay[] = []
  afterEach(async () => {
    for (const relay of running.splice(0)) await relay.stop()
  })
  return (options = {}) => {
    const relay = startRelay(options)
    running.push(relay)
    return relay
  }
}

/** The code a promise rejects with, 'no error' when it resolves, or the error as text when it has no code. */
export async function errorCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    return error instanceof TrystError ? error.code : String(error)
  }
  return 'no error'
}

/** The TrystError a promise rejects with. */
export async function trystError(promise: Promise<unknown>): Promise<TrystError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof TrystError) return error
    throw error
  }
  throw new Error('expected a TrystError, but the promise resolved')
}

/** The code a function throws with. */
export function thrownCode(run: () => unknown): string {
  try {
    run()
  } catch (error) {
    return error instanceof TrystError ? error.code : String(error)
  }
  return 'no error'
}

/** A clock a test can move. It runs along with the real one. */
export function testClock(start = Date.now()) {
  let offset = start - Date.now()
  return { now: () => Date.now() + offset, add: (ms: number) => void (offset += ms) }
}

export const bytes = (length: number, fill: number) => new Uint8Array(length).fill(fill)

/** A mailbox made from a repeated byte. */
export const testMailbox = (fill: number, period = 0): Mailbox => mailbox(bytes(32, fill), period)

export const readBoxOf = (m: Mailbox, after?: string): ReadBox => ({ readKey: toBase64Url(m.read.readKey), writeKey: toBase64Url(m.read.writePublic), ...(after === undefined ? {} : { after }) })

/** A signed message for a mailbox, as a client would send it. */
export function signedSend(m: Mailbox, id: Uint8Array, body: Uint8Array, ttl = 60): SendRequest {
  return { readHash: toBase64Url(m.write.readHash), writeKey: toBase64Url(m.write.writePublic), id: toBase64Url(id), ttl, body: toBase64Url(body), signature: toBase64Url(signSend(m.write, id, ttl, body)) }
}

/** A fetch that writes down every request it passes on. */
export function recordingFetch() {
  const requests: { url: string; headers: Headers; body: string }[] = []
  const recorder: Fetch = (url, init) => {
    requests.push({ url, headers: new Headers(init.headers), body: typeof init.body === 'string' ? init.body : '' })
    return fetch(url, init)
  }
  return { requests, fetch: recorder }
}

/** Changes one bit. */
export function flipped(text: string, at = 0): string {
  const changed = knownBase64Url(text).slice()
  changed[at] = (changed[at] ?? 0) ^ 1
  return toBase64Url(changed)
}

/** A request's body as text: the client always sends text. */
export function bodyOf(init: RequestInit): string {
  if (typeof init.body !== 'string') throw new Error('expected a text body')
  return init.body
}
