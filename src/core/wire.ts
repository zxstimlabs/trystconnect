import { z } from 'zod'
import { fromBase64Url } from './bytes'
import { BODY_SIZES, MAX_MESSAGE_LIFETIME, VERSION } from './constants'
import { ID_BYTES } from './seal'

// What travels between a client and a relay. Every request is a POST whose
// body carries everything, keys included, so nothing shows up in a URL or a
// header, where proxies log it, and any request can go through OHTTP later.
// A relay ignores fields it doesn't know. `wake` (send) and /wake are reserved
// for push.

export const PATHS = { send: `/v${VERSION}/send`, read: `/v${VERSION}/read`, ack: `/v${VERSION}/ack` } as const

const text = (bytes: number) => Math.ceil((bytes * 4) / 3)

/** `bytes` bytes, as base64url. */
export const bytesText = (bytes: number) =>
  z
    .string()
    .length(text(bytes))
    .refine((value) => fromBase64Url(value) !== null, 'not base64url')

export const idText = bytesText(ID_BYTES)

const bodyText = z
  .string()
  .max(text(BODY_SIZES.at(-1) ?? 0))
  .refine((value) => {
    const length = fromBase64Url(value)?.length
    return BODY_SIZES.some((size) => size === length)
  }, 'not a standard size')

export const SendRequest = z.object({
  /** SHA-256 of the mailbox's read key, and its write key's public half: together, the topic. */
  readHash: bytesText(32),
  writeKey: bytesText(32),
  id: idText,
  /** How many seconds the relay may keep the message. */
  ttl: z.int().min(1).max(MAX_MESSAGE_LIFETIME / 1000),
  body: bodyText,
  /** Ed25519, over the topic, the id, the ttl and the body's hash. */
  signature: bytesText(64),
})
export type SendRequest = z.infer<typeof SendRequest>
/** `duplicate`: the relay has had this id before, so it kept the first. */
export const SendResponse = z.object({ duplicate: z.boolean() })

export const MAX_BOXES = 64

/** Where a reader got to in a mailbox. The relay's own text: clients only hand it back. */
export const Cursor = z.string().max(64)

export const ReadBox = z.object({ readKey: bytesText(32), writeKey: bytesText(32), after: Cursor.optional() })
export type ReadBox = z.infer<typeof ReadBox>
export const ReadRequest = z.object({
  boxes: z
    .array(ReadBox)
    .min(1)
    .max(MAX_BOXES)
    .refine((boxes) => new Set(boxes.map((b) => `${b.readKey} ${b.writeKey}`)).size === boxes.length, 'the same mailbox twice'),
  /** now: what's there. poll: hold the request until something is, about 25 s. stream: server-sent events. */
  wait: z.enum(['now', 'poll', 'stream']),
})

/** A message, and which of the request's boxes it was in. */
export const Delivered = z.object({ box: z.int().min(0).max(MAX_BOXES - 1), id: idText, body: bodyText, cursor: Cursor })
export type Delivered = z.infer<typeof Delivered>
/** `more`: there was more than one answer may carry (ANSWER_BYTES), so read again with the new cursors. */
export const ReadResponse = z.object({ messages: z.array(Delivered), more: z.boolean().optional() })

/** Deletes messages early. The relay remembers their ids until they'd have expired. */
export const AckRequest = z.object({ readKey: bytesText(32), writeKey: bytesText(32), ids: z.array(idText).min(1).max(256) })
export const AckResponse = z.object({ deleted: z.int() })

export const RELAY_ERRORS = ['BAD_REQUEST', 'BAD_SIGNATURE', 'TOO_LARGE', 'RATE_LIMITED', 'MAILBOX_FULL', 'RELAY_FULL'] as const
export type RelayErrorCode = (typeof RELAY_ERRORS)[number]
export const RelayFailure = z.object({ error: z.enum(RELAY_ERRORS) })

/** The most bodies one answer carries, in bytes. */
export const ANSWER_BYTES = 1024 * 1024
/** The longest answer a client reads: ANSWER_BYTES as base64url, with room for the rest. */
export const LONGEST_ANSWER = 2 * 1024 * 1024
/** The relay ends a stream after this long. Clients open a new one sooner. */
export const LONGEST_STREAM = 10 * 60_000
/** The relay holds a long poll this long, and writes to a quiet stream this often. */
export const POLL_HOLD = 25_000
export const HEARTBEAT = 15_000
