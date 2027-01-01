import { x25519 } from '@noble/curves/ed25519'
import { expand, extract } from '@noble/hashes/hkdf'
import { sha256 } from '@noble/hashes/sha2'
import { concatBytes, u32, utf8ToBytes } from './bytes'
import { VERSION } from './constants'

// Every key in Tryst, and what it's for. docs/spec.md has the same list.
//
// Two rules hold throughout. A key does one job: each is derived under its own
// label. And each direction has its own keys, so a message sent back to its
// sender doesn't open.

const label = (name: string) => utf8ToBytes(`tryst/${VERSION} ${name}`)

/** HKDF-SHA256's second step: a 32-byte key for one job, from a root key. */
export function derive(root: Uint8Array, name: string, context: Uint8Array = new Uint8Array()): Uint8Array {
  return expand(sha256, root, concatBytes(label(name), context), 32)
}

/** One direction's keys: what seals its messages, and what its mailboxes' keys come from. */
export type Direction = {
  /** Seals this direction's messages; each message gets its own key from it (seal.ts). */
  message: Uint8Array
  /** Gives each of this direction's mailboxes its read and write keys (mailbox.ts). */
  mailbox: Uint8Array
}

export type KeyPair = { secret: Uint8Array; public: Uint8Array }

/** A new X25519 key pair. Each side makes one per pairing and deletes its secret once the session has keys. */
export function newKeyPair(): KeyPair {
  return keyPairFrom(x25519.utils.randomPrivateKey())
}

export function keyPairFrom(secret: Uint8Array): KeyPair {
  return { secret, public: x25519.getPublicKey(secret) }
}

/**
 * The pairing's keys, from the dapp's public key in the QR code. Whoever saw
 * the code has them, so they protect nothing that matters: the proposal, and
 * the mailbox the wallet's answer goes in. The answer itself is sealed with a
 * key from the exchange.
 */
export type PairingKeys = {
  /** The dapp's proposal, for whoever has the code. */
  proposal: Direction
  /** The mailbox for the wallet's answer. */
  answerMailbox: Uint8Array
}

export function pairingKeys(dappPublic: Uint8Array): PairingKeys {
  const root = extract(sha256, dappPublic, label('pairing'))
  return {
    proposal: { message: derive(root, 'proposal message'), mailbox: derive(root, 'proposal mailbox') },
    answerMailbox: derive(root, 'answer mailbox'),
  }
}

/** The session's keys, which only the two devices have. */
export type SessionKeys = {
  /** Seals the wallet's one answer to the proposal. */
  answer: Uint8Array
  toWallet: Direction
  toDapp: Direction
  /** Names the session on both sides. Not a secret, and never sent. */
  id: Uint8Array
  /** Gives the digits that show a person both ends are the same pair (checkCode). */
  check: Uint8Array
}

/**
 * What the two sides must agree on before their keys match: the code as it was
 * shown, the proposal as the relay delivered it, and the wallet's key. If
 * anyone changed one of them, the wallet's answer doesn't open.
 */
export function transcript(input: { code: string; proposalId: Uint8Array; proposalBody: Uint8Array; walletPublic: Uint8Array }): Uint8Array {
  const parts = [utf8ToBytes(input.code), input.proposalId, input.proposalBody, input.walletPublic]
  return sha256(concatBytes(label('transcript'), ...parts.flatMap((part) => [u32(part.length), part])))
}

/**
 * The exchange: X25519 between one side's secret and the other's public key,
 * bound to the transcript. Throws on a public key that would make the shared
 * secret all zeros.
 */
export function sessionKeys(secret: Uint8Array, peerPublic: Uint8Array, transcriptHash: Uint8Array): SessionKeys {
  const root = extract(sha256, x25519.getSharedSecret(secret, peerPublic), transcriptHash)
  return {
    answer: derive(root, 'answer message'),
    toWallet: { message: derive(root, 'to wallet message'), mailbox: derive(root, 'to wallet mailbox') },
    toDapp: { message: derive(root, 'to dapp message'), mailbox: derive(root, 'to dapp mailbox') },
    id: derive(root, 'session id').slice(0, 16),
    check: derive(root, 'check key'),
  }
}

export const CHECK_NONCE_BYTES = 16
export const CHECK_DIGITS = 4

/**
 * What the dapp's proposal says about the random value behind the digits: its
 * hash. The dapp is bound to the value before it sees any wallet's key, and
 * the wallet answers before it sees the value. So neither side, nor anyone
 * between them, can try keys or values until the digits come out right.
 */
export const checkCommitment = (nonce: Uint8Array): Uint8Array => sha256(concatBytes(label('check commitment'), nonce))

/** The digits the wallet shows and the person types into the dapp: the same only when both have the same session keys. */
export function checkCode(checkKey: Uint8Array, nonce: Uint8Array): string {
  const bytes = derive(checkKey, 'check digits', nonce)
  const number = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0) % 10 ** CHECK_DIGITS
  return String(number).padStart(CHECK_DIGITS, '0')
}
