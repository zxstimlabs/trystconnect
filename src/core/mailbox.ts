import { ed25519 } from '@noble/curves/ed25519'
import { sha256 } from '@noble/hashes/sha2'
import { concatBytes, u32, u64, utf8ToBytes } from './bytes'
import { CLOCK_SKEW, TOPIC_PERIOD, VERSION } from './constants'
import { derive } from './keys'

// Who may use a mailbox, without accounts. A mailbox's name (its topic) is a
// hash of two things: the hash of its read key, and its write key's public
// half. A reader shows the read key, a sender signs each message, and the
// relay hashes what it was shown to see which mailbox it belongs to. Knowing a
// topic lets nobody read or write it.

/** What a sender needs: it can't read the mailbox with this. */
export type WriteAccess = { readHash: Uint8Array; writeSecret: Uint8Array; writePublic: Uint8Array }
/** What a reader shows the relay. */
export type ReadAccess = { readKey: Uint8Array; writePublic: Uint8Array }

export type Mailbox = { topic: Uint8Array; read: ReadAccess; write: WriteAccess }

const TOPIC_LABEL = utf8ToBytes(`tryst/${VERSION} topic`)
const SEND_LABEL = utf8ToBytes(`tryst/${VERSION} send`)

export function topicOf(readHash: Uint8Array, writePublic: Uint8Array): Uint8Array {
  return sha256(concatBytes(TOPIC_LABEL, readHash, writePublic))
}

export const hashReadKey = (readKey: Uint8Array): Uint8Array => sha256(readKey)

/** A direction's mailbox for one period. Pairing mailboxes live for minutes and don't rotate: their period is 0. */
export function mailbox(secret: Uint8Array, period: number): Mailbox {
  const readKey = derive(secret, 'read key', u64(period))
  const writeSecret = derive(secret, 'write key', u64(period))
  const readHash = hashReadKey(readKey)
  const writePublic = ed25519.getPublicKey(writeSecret)
  return { topic: topicOf(readHash, writePublic), read: { readKey, writePublic }, write: { readHash, writeSecret, writePublic } }
}

/** What a sender signs: the mailbox, the message's id and lifetime, and its body. */
function sendStatement(topic: Uint8Array, id: Uint8Array, ttlSeconds: number, body: Uint8Array): Uint8Array {
  return concatBytes(SEND_LABEL, topic, id, u32(ttlSeconds), sha256(body))
}

export function signSend(access: WriteAccess, id: Uint8Array, ttlSeconds: number, body: Uint8Array): Uint8Array {
  return ed25519.sign(sendStatement(topicOf(access.readHash, access.writePublic), id, ttlSeconds, body), access.writeSecret)
}

/** The relay's check on a message: the topic it may go in, or null when the signature is wrong. */
export function checkSend(sent: { readHash: Uint8Array; writePublic: Uint8Array; id: Uint8Array; ttlSeconds: number; body: Uint8Array; signature: Uint8Array }): Uint8Array | null {
  const topic = topicOf(sent.readHash, sent.writePublic)
  try {
    return ed25519.verify(sent.signature, sendStatement(topic, sent.id, sent.ttlSeconds, sent.body), sent.writePublic) ? topic : null
  } catch {
    return null
  }
}

/** The topic period a moment is in (`now` in milliseconds). */
export const periodAt = (now: number): number => Math.floor(now / TOPIC_PERIOD)

/**
 * The periods whose mailboxes may hold a message for a session that began at
 * `since`: today's, yesterday's (messages live up to a day), and tomorrow's
 * when midnight is so near that the other device may already be there.
 */
export function periodsToRead(now: number, since: number): number[] {
  const first = Math.max(periodAt(now) - 1, periodAt(since - CLOCK_SKEW))
  const last = periodAt(now + CLOCK_SKEW)
  return Array.from({ length: last - first + 1 }, (_, i) => first + i)
}
