import { z } from 'zod'
import { CHAINS } from './constants'
import { WIRE_ERROR_CODES } from './errors'
import { CHECK_NONCE_BYTES } from './keys'
import { bytesText, idText } from './wire'

// What's inside sealed messages. Times are unix seconds. Readers ignore fields
// they don't know, so later versions can add some.

export const Address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, 'not an address')
export const Chain = z.int().refine((id) => CHAINS.has(id), 'not a chain Tryst covers')
const Seconds = z.int().min(0).max(1e12)
const chains = z.array(Chain).min(1).max(CHAINS.size)
const accounts = z.array(Address).min(1).max(32)

/** A site's origin, tidied: https, or http on this computer for someone building one. Null for anything else. */
export function siteOrigin(text: string): string | null {
  if (!URL.canParse(text)) return null
  const { protocol, hostname, origin } = new URL(text)
  return hostname && (protocol === 'https:' || (protocol === 'http:' && (hostname === 'localhost' || hostname === '127.0.0.1'))) ? origin : null
}

/**
 * Who the dapp says it is. Nothing here is proven (docs/origin.md): a site's
 * origin is what it claims, and a program outside a browser has none to claim.
 */
export const DappInfo = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('site'), name: z.string().min(1).max(64), origin: z.string().max(256).refine((text) => siteOrigin(text) !== null, 'not a site') }),
  z.object({ kind: z.literal('program'), name: z.string().min(1).max(64) }),
])
export type DappInfo = z.infer<typeof DappInfo>

/** In the proposal mailbox: the dapp asks to connect. `check` is the hash of the value that `ready` brings (checkCommitment). */
export const Proposal = z.object({ dapp: DappInfo, chains, check: bytesText(32) })
export type Proposal = z.infer<typeof Proposal>

/** In the answer mailbox: the wallet's one answer. `relay` moves the session to another relay. */
export const PairingAnswer = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), accounts, chains, expiresAt: Seconds, relay: z.string().max(256).optional() }),
  z.object({ ok: z.literal(false) }),
])
export type PairingAnswer = z.infer<typeof PairingAnswer>

/**
 * In the proposal mailbox, once the dapp has taken an answer: its id. A wallet
 * that sees another's id wasn't chosen. Anyone with the code can write one, so
 * it's never proof of being chosen: only `ready` is.
 */
export const Taken = z.object({ taken: idText })
export type Taken = z.infer<typeof Taken>

/** A code from a later version is taken as "may have been sent", which is the safe thing to believe. */
const WireError = z.object({ code: z.enum(WIRE_ERROR_CODES).catch('OUTCOME_UNKNOWN'), message: z.string().max(2000) })
export type WireError = z.infer<typeof WireError>

/** What a session message says, before its number and expiry. */
export const Content = z.discriminatedUnion('type', [
  /** Dapp to wallet, first: this wallet's answer is the one the dapp took. `check` is the value the proposal had the hash of: it gives the digits to show. */
  z.object({ type: z.literal('ready'), check: bytesText(CHECK_NONCE_BYTES) }),
  /** Dapp to wallet. Every request names its chain, so neither side tracks a "current" one for the other. */
  z.object({ type: z.literal('request'), chain: Chain, method: z.string().max(64), params: z.array(z.unknown()).max(8) }),
  z.object({ type: z.literal('cancel'), request: idText }),
  /** Wallet to dapp: a request's outcome. */
  z.object({ type: z.literal('result'), request: idText, result: z.union([z.string(), z.null()]) }),
  z.object({ type: z.literal('error'), request: idText, error: WireError }),
  /** Wallet to dapp: what it shares changed. */
  z.object({ type: z.literal('accounts'), accounts }),
  z.object({ type: z.literal('chain'), chain: Chain }),
  /** Either way: the session is over. */
  z.object({ type: z.literal('disconnect') }),
])
export type Content = z.infer<typeof Content>

export const SessionMessage = z.object({
  /** Counts up from 0 in each direction. Tells an old event from a new one. */
  n: z.int().min(0),
  /** After this, it's ignored. */
  expiresAt: Seconds,
  content: Content,
})
export type SessionMessage = z.infer<typeof SessionMessage>
