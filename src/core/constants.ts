/**
 * The prototype's version. The real protocol starts at 1, so nothing made here
 * can be mistaken for it. It's in the URI, in every key's label and in the
 * relay's paths.
 */
export const VERSION = 0

/** The chains Tryst covers (docs/overview.md#scope). */
export const CHAINS: ReadonlyMap<number, string> = new Map([
  [1, 'Ethereum'],
  [42161, 'Arbitrum One'],
  [8453, 'Base'],
  [11155111, 'Sepolia'],
  [421614, 'Arbitrum Sepolia'],
  [84532, 'Base Sepolia'],
])

/**
 * The sizes a sealed body can have, in bytes. A message takes the smallest
 * that fits, and an answer takes its request's, so the relay can't tell a
 * signature from a send or a yes from a no. The relay refuses other sizes.
 */
export const BODY_SIZES = [4096, 16384, 65536, 262144] as const

const MINUTE = 60_000
const HOUR = 60 * MINUTE
export const DAY = 24 * HOUR

/** How long a pairing code works. */
export const PAIRING_LIFETIME = 5 * MINUTE
/** How long a request waits for the person, unless the dapp says otherwise. */
export const REQUEST_LIFETIME = 5 * MINUTE
/** How long an answer waits for the dapp to fetch it: a day, in case its command was stopped. */
export const ANSWER_LIFETIME = DAY
/** The longest any message may live, on a relay or by its own expiry. */
export const MAX_MESSAGE_LIFETIME = DAY
/** How long a session lasts. */
export const SESSION_LIFETIME = 7 * DAY
/** The longest session a wallet may give. */
export const MAX_SESSION_LIFETIME = 30 * DAY

/** Topics change once a day, at midnight UTC. */
export const TOPIC_PERIOD = DAY
/** How far apart two devices' clocks may be around midnight before they look in different mailboxes. */
export const CLOCK_SKEW = 5 * MINUTE
