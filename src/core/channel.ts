import { z } from 'zod'
import { knownBase64Url, toBase64Url } from './bytes'
import { ANSWER_LIFETIME, MAX_MESSAGE_LIFETIME } from './constants'
import { TrystError } from './errors'
import type { Direction, SessionKeys } from './keys'
import { mailbox, periodAt, periodsToRead, signSend } from './mailbox'
import { Address, Chain, type Content, SessionMessage } from './messages'
import type { RelayClient } from './relay-client'
import { open, type Sealed, seal } from './seal'
import { bytesText, Cursor, type Delivered, idText, type ReadBox, type SendRequest } from './wire'

// What both sides do with a session: seal and send, read and open, and throw
// out what's been seen before, is too old, or doesn't open.

const DirectionState = z.object({ message: bytesText(32), mailbox: bytesText(32) })

/** How many messages' ids a session remembers. Past that, new messages are ignored until some expire: only a flood gets there. */
const MAX_SEEN = 4096

/** A session as it's stored. Times are milliseconds. */
export const SessionState = z.object({
  id: z.string(),
  relay: z.string(),
  accounts: z.array(Address),
  chains: z.array(Chain),
  createdAt: z.number(),
  expiresAt: z.number(),
  outgoing: DirectionState,
  incoming: DirectionState,
  /** The next outgoing message's number. */
  next: z.int(),
  /** The number of the last event taken, so an older one that comes late is ignored. */
  lastEvent: z.int(),
  /** Where reading got to in each period's mailbox. */
  cursors: z.record(z.string(), Cursor),
  /** Ids of messages already taken, and when each expires and can be forgotten. */
  seen: z.record(z.string(), z.number()),
})
export type SessionState = z.infer<typeof SessionState>

const directionState = (d: Direction) => ({ message: toBase64Url(d.message), mailbox: toBase64Url(d.mailbox) })

export function newSession(
  side: 'dapp' | 'wallet',
  keys: SessionKeys,
  input: { relay: string; accounts: string[]; chains: number[]; createdAt: number; expiresAt: number },
): SessionState {
  return {
    ...input,
    id: toBase64Url(keys.id),
    outgoing: directionState(side === 'dapp' ? keys.toWallet : keys.toDapp),
    incoming: directionState(side === 'dapp' ? keys.toDapp : keys.toWallet),
    next: 0,
    lastEvent: -1,
    cursors: {},
    seen: {},
  }
}

/** A sealed message ready to send, and to send again: the same bytes each time. */
export const Envelope = z.object({ id: idText, body: z.string(), period: z.int(), expiresAt: z.number() })
export type Envelope = z.infer<typeof Envelope>

export function envelope(sealed: Sealed, period: number, expiresAt: number): Envelope {
  return { id: toBase64Url(sealed.id), body: toBase64Url(sealed.body), period, expiresAt }
}

export const bodySize = (e: Envelope): number => knownBase64Url(e.body).length

/** Seals a message for the other side. Takes the session's next number, so store the session with it. */
export function write(session: SessionState, content: Content, { now, lifetime = ANSWER_LIFETIME, size }: { now: number; lifetime?: number; size?: number | undefined }): Envelope {
  const expiresAt = now + Math.min(lifetime, MAX_MESSAGE_LIFETIME)
  const message: SessionMessage = { n: session.next, expiresAt: Math.floor(expiresAt / 1000), content }
  const sealed = seal(knownBase64Url(session.outgoing.message), message, size === undefined ? {} : { size })
  if (!sealed) throw new TrystError('INVALID_PARAMS', 'This request is too large to send: 256 KB at most')
  session.next++
  return envelope(sealed, periodAt(now), expiresAt)
}

/** An envelope as the relay takes it, signed for its mailbox. Null once it has expired. */
export function sendRequest(mailboxSecret: string, e: Envelope, now: number): SendRequest | null {
  const ttl = Math.floor((e.expiresAt - now) / 1000)
  if (ttl < 1) return null
  const { write: access } = mailbox(knownBase64Url(mailboxSecret), e.period)
  const signature = signSend(access, knownBase64Url(e.id), ttl, knownBase64Url(e.body))
  return { readHash: toBase64Url(access.readHash), writeKey: toBase64Url(access.writePublic), id: e.id, ttl, body: e.body, signature: toBase64Url(signature) }
}

/** Posts a session's envelope. Expired ones are dropped: nobody would take them. */
export async function post(relay: RelayClient, session: SessionState, e: Envelope, now: number, signal?: AbortSignal): Promise<void> {
  const request = sendRequest(session.outgoing.mailbox, e, now)
  if (request) await relay.send(request, signal)
}

export function readBox(mailboxSecret: string, period: number, after?: string): ReadBox {
  const { read } = mailbox(knownBase64Url(mailboxSecret), period)
  return { readKey: toBase64Url(read.readKey), writeKey: toBase64Url(read.writePublic), ...(after === undefined ? {} : { after }) }
}

/** The mailboxes to read for a session now, with the period each is for. */
export function readBoxes(session: SessionState, now: number): { period: number; box: ReadBox }[] {
  return periodsToRead(now, session.createdAt).map((period) => ({ period, box: readBox(session.incoming.mailbox, period, session.cursors[period]) }))
}

export type Incoming = { id: string; size: number; message: SessionMessage }

/**
 * Takes delivered messages into a session: moves its cursors, and returns the
 * messages that open and haven't expired. `fresh` ones haven't been taken
 * before, and come in the order they were written. `repeated` are the ids of
 * ones that have: the other side may be asking again because our answer got
 * lost. `periodOf` says which mailbox each came from. Changes the session, so
 * store it with whatever the messages did.
 */
export function take(session: SessionState, delivered: readonly Delivered[], periodOf: (box: number) => number, now: number): { fresh: Incoming[]; repeated: Set<string> } {
  const key = knownBase64Url(session.incoming.message)
  const fresh: Incoming[] = []
  const repeated = new Set<string>()
  let remembered = Object.keys(session.seen).length
  for (const { box, id, body, cursor } of delivered) {
    session.cursors[periodOf(box)] = cursor
    const bytes = knownBase64Url(body)
    const message = SessionMessage.safeParse(open(key, { id: knownBase64Url(id), body: bytes })).data
    if (!message) continue
    if (id in session.seen) {
      repeated.add(id)
      continue
    }
    const expiresAt = message.expiresAt * 1000
    // Too far ahead: it would have to be remembered for longer than anything may live.
    if (expiresAt <= now || expiresAt > now + MAX_MESSAGE_LIFETIME * 2 || remembered >= MAX_SEEN) continue
    remembered++
    session.seen[id] = expiresAt
    fresh.push({ id, size: bytes.length, message })
  }
  for (const [id, expiresAt] of Object.entries(session.seen)) if (expiresAt <= now) delete session.seen[id]
  const oldest = periodAt(now) - 2
  for (const period of Object.keys(session.cursors)) if (Number(period) < oldest) delete session.cursors[period]
  return { fresh: fresh.toSorted((a, b) => a.message.n - b.message.n), repeated }
}
