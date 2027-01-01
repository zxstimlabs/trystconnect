import { chacha20poly1305 } from '@noble/ciphers/chacha'
import { concatBytes, randomBytes, u32, utf8ToBytes } from './bytes'
import { BODY_SIZES } from './constants'
import { derive } from './keys'

export const ID_BYTES = 16
const TAG_BYTES = 16
const LENGTH_BYTES = 4

/**
 * A sealed message, as the relay sees it: a random id and a body in one of the
 * standard sizes.
 */
export type Sealed = { id: Uint8Array; body: Uint8Array }

/**
 * Each message has its own key, derived from its direction's key and its
 * random id, so ChaCha20-Poly1305's nonce can be fixed at zero: no key ever
 * seals two messages. A sender that crashes and restarts has no counter to
 * lose. It also means a body moved to another id, session or direction
 * doesn't open.
 */
const cipher = (messageKey: Uint8Array, id: Uint8Array) => chacha20poly1305(derive(messageKey, 'one message', id), new Uint8Array(12))

export type SealOptions = {
  /** The smallest body to make: an answer passes its request's size. */
  size?: number
  /** Bytes to put in front of the sealed part, in the clear: the wallet's public key, in its answer. */
  prefix?: Uint8Array
  /** For test vectors only. Reusing an id with one key breaks the encryption. */
  id?: Uint8Array
}

/** Seals a JSON value: its length, its text, and zeros up to a standard size. Null when it's too big for any. */
export function seal(messageKey: Uint8Array, value: unknown, { size = 0, prefix = new Uint8Array(), id = randomBytes(ID_BYTES) }: SealOptions = {}): Sealed | null {
  const text = utf8ToBytes(JSON.stringify(value))
  const needed = prefix.length + LENGTH_BYTES + text.length + TAG_BYTES
  const total = BODY_SIZES.find((s) => s >= Math.max(needed, size))
  if (total === undefined) return null
  const padded = new Uint8Array(total - prefix.length - TAG_BYTES)
  padded.set(u32(text.length))
  padded.set(text, LENGTH_BYTES)
  return { id, body: concatBytes(prefix, cipher(messageKey, id).encrypt(padded)) }
}

/**
 * Opens a sealed message, or returns null: it was changed, moved, sealed for
 * someone else, or never a message. The value inside is still unchecked.
 */
export function open(messageKey: Uint8Array, { id, body }: Sealed, prefixBytes = 0): unknown {
  if (id.length !== ID_BYTES || !BODY_SIZES.some((s) => s === body.length)) return null
  try {
    const padded = cipher(messageKey, id).decrypt(body.subarray(prefixBytes))
    const length = new DataView(padded.buffer, padded.byteOffset).getUint32(0)
    const end = LENGTH_BYTES + length
    if (end > padded.length || padded.subarray(end).some((byte) => byte !== 0)) return null
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(padded.subarray(LENGTH_BYTES, end)))
  } catch {
    return null
  }
}
