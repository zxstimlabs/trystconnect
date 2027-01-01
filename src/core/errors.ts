/**
 * Every way Tryst fails, as codes that stay the same: programs branch on them.
 * The first group also travels, in a wallet's answer (WIRE_ERROR_CODES).
 */
export const WIRE_ERROR_CODES = [
  /** The person said no. */
  'USER_REJECTED',
  /** The request's time ran out before anyone approved it. */
  'REQUEST_EXPIRED',
  /** The dapp took the request back before anyone approved it. */
  'CANCELLED',
  /** The account isn't one this session shares. */
  'WRONG_ACCOUNT',
  /** The chain isn't one this session has, or the wallet supports. */
  'WRONG_CHAIN',
  /** A method Tryst doesn't have. */
  'UNSUPPORTED_METHOD',
  'INVALID_PARAMS',
  /** The person approved, then the wallet failed, and nothing was sent: its message says why. */
  'WALLET_ERROR',
  /** It may have been signed or sent, and nobody can say. Look at the account before trying again. */
  'OUTCOME_UNKNOWN',
] as const

export type WireErrorCode = (typeof WIRE_ERROR_CODES)[number]

export type TrystErrorCode =
  | WireErrorCode
  // Pairing
  | 'PAIRING_INVALID'
  | 'PAIRING_EXPIRED'
  | 'PAIRING_USED'
  | 'PAIRING_NOT_FOUND'
  // The session
  | 'NOT_CONNECTED'
  /** The person hasn't typed the wallet's digits yet, so this may be someone else's wallet. */
  | 'NOT_CONFIRMED'
  /** The digits don't match the wallet's. */
  | 'WRONG_CODE'
  /** We stopped waiting, as asked. The request is still open. */
  | 'STILL_WAITING'
  | 'NOT_FOUND'
  /** In a plan with several steps, what a step waits for failed: its transaction reverted, say. */
  | 'STEP_FAILED'
  // The relay
  | 'RELAY_UNREACHABLE'
  | 'RELAY_REFUSED'
  // Storage
  | 'STORAGE_ERROR'

/** The number EIP-1193 or JSON-RPC gives each failure, for dapps that use the provider. */
export const RPC_CODES: Readonly<Record<TrystErrorCode, number>> = {
  USER_REJECTED: 4001,
  CANCELLED: 4001,
  WRONG_ACCOUNT: 4100,
  UNSUPPORTED_METHOD: 4200,
  NOT_CONNECTED: 4900,
  NOT_CONFIRMED: 4100,
  WRONG_CODE: 4100,
  RELAY_UNREACHABLE: 4900,
  RELAY_REFUSED: 4900,
  WRONG_CHAIN: 4902,
  INVALID_PARAMS: -32602,
  REQUEST_EXPIRED: -32000,
  WALLET_ERROR: -32000,
  OUTCOME_UNKNOWN: -32000,
  STILL_WAITING: -32000,
  PAIRING_INVALID: -32000,
  PAIRING_EXPIRED: -32000,
  PAIRING_USED: -32000,
  PAIRING_NOT_FOUND: -32000,
  NOT_FOUND: -32000,
  STEP_FAILED: -32000,
  STORAGE_ERROR: -32603,
}

export type TrystErrorDetails = {
  /**
   * The request this is about, when its outcome isn't certain: the wallet may
   * have done it, or still do it. Ask `check(requestId)` before asking again.
   */
  requestId?: string | undefined
  /** Whether doing the same again could work. */
  retryable?: boolean | undefined
  cause?: unknown
}

/** An expected failure, with a code to branch on and a sentence for a person. */
export class TrystError extends Error {
  override name = 'TrystError'
  readonly code: TrystErrorCode
  readonly rpcCode: number
  readonly requestId: string | undefined
  readonly retryable: boolean

  constructor(code: TrystErrorCode, message: string, { requestId, retryable = false, cause }: TrystErrorDetails = {}) {
    super(message, cause === undefined ? undefined : { cause })
    this.code = code
    this.rpcCode = RPC_CODES[code]
    this.requestId = requestId
    this.retryable = retryable
  }
}
