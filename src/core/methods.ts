import { z } from 'zod'
import { CHAINS } from './constants'
import { TrystError } from './errors'
import { Address } from './messages'

// The Tier 1 methods that reach the wallet (docs/overview.md#methods). Both
// sides check a request with these: the dapp's library before it's sent, and
// the wallet's before anyone sees it.

const Hex = z.string().regex(/^0x(?:[0-9a-fA-F]{2})*$/, 'not hex bytes')
const Quantity = z.string().regex(/^0x[0-9a-fA-F]{1,64}$/, 'not a hex number')

/** Strict: a field this version doesn't know could change what's signed, so it's refused, not dropped. */
const Transaction = z.strictObject({
  from: Address,
  /** Left out to create a contract. */
  to: Address.optional(),
  value: Quantity.optional(),
  data: Hex.optional(),
  /** Hints: the wallet decides the gas, the fees and the nonce. */
  gas: Quantity.optional(),
  maxFeePerGas: Quantity.optional(),
  maxPriorityFeePerGas: Quantity.optional(),
  nonce: Quantity.optional(),
  chainId: Quantity.optional(),
})
export type TransactionParams = z.infer<typeof Transaction>

/** Only the id counts: the wallet has its own names and RPCs. */
const ChainParams = z.object({ chainId: Quantity })

const WalletRequest = z.discriminatedUnion('method', [
  z.object({ method: z.literal('personal_sign'), params: z.tuple([Hex, Address]) }),
  z.object({ method: z.literal('eth_signTypedData_v4'), params: z.tuple([Address, z.string()]) }),
  z.object({ method: z.literal('eth_sendTransaction'), params: z.tuple([Transaction]) }),
  z.object({ method: z.literal('wallet_switchEthereumChain'), params: z.tuple([ChainParams]) }),
  z.object({ method: z.literal('wallet_addEthereumChain'), params: z.tuple([ChainParams]) }),
])
export type WalletRequest = z.infer<typeof WalletRequest>

const WALLET_METHODS: ReadonlySet<string> = new Set(WalletRequest.options.map((o) => o.shape.method.value))

const HexText = z.templateLiteral(['0x', z.string().regex(/^[0-9a-fA-F]+$/)])

/** Typed data's shape, as far as Tryst reads it. */
export const TypedData = z.looseObject({
  types: z.record(z.string(), z.array(z.object({ name: z.string(), type: z.string() }))),
  primaryType: z.string(),
  domain: z.looseObject({
    name: z.string().optional(),
    version: z.string().optional(),
    chainId: z.union([z.int(), z.string().regex(/^(?:\d+|0x[0-9a-fA-F]+)$/)]).optional(),
    verifyingContract: HexText.optional(),
    salt: HexText.optional(),
  }),
  message: z.record(z.string(), z.unknown()),
})
export type TypedData = z.infer<typeof TypedData>

/** How deep typed data may nest: more than any real one, and little enough for a wallet to walk through safely. */
const DEEPEST = 32

function within(value: unknown, depth: number): boolean {
  if (typeof value !== 'object' || value === null) return true
  return depth > 0 && Object.values(value).every((v) => within(v, depth - 1))
}

export function parseTypedData(text: string): TypedData | null {
  try {
    const value: unknown = JSON.parse(text)
    return within(value, DEEPEST) ? (TypedData.safeParse(value).data ?? null) : null
  } catch {
    return null
  }
}

/** The account a request would use, or null for one that uses none. */
export function accountOf(request: WalletRequest): string | null {
  if (request.method === 'personal_sign') return request.params[1]
  if (request.method === 'eth_signTypedData_v4') return request.params[0]
  if (request.method === 'eth_sendTransaction') return request.params[0].from
  return null
}

/** Whether two addresses are the same, whatever their capital letters. */
export const sameAddress = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

/**
 * Checks a request against what the session shares: a method Tryst has, with
 * the right parameters, for an account and a chain in the session. Returns it
 * typed, or throws the coded error that the other side should get.
 */
export function checkRequest(session: { accounts: readonly string[]; chains: readonly number[] }, chain: number, method: string, params: readonly unknown[]): WalletRequest {
  if (!WALLET_METHODS.has(method)) throw new TrystError('UNSUPPORTED_METHOD', `Tryst wallets don't take ${method}`)
  const parsed = WalletRequest.safeParse({ method, params })
  if (!parsed.success) {
    const [issue] = parsed.error.issues
    throw new TrystError('INVALID_PARAMS', `${method} has wrong parameters: ${issue ? `${issue.path.slice(1).join('.')}: ${issue.message}` : 'unreadable'}`)
  }
  const request = parsed.data
  if (request.method === 'wallet_switchEthereumChain' || request.method === 'wallet_addEthereumChain') {
    const wanted = Number(request.params[0].chainId)
    if (!CHAINS.has(wanted)) throw new TrystError('WRONG_CHAIN', `Chain ${wanted} isn't one Tryst covers`)
    return request
  }
  if (!session.chains.includes(chain)) throw new TrystError('WRONG_CHAIN', `This connection doesn't cover ${CHAINS.get(chain) ?? `chain ${chain}`}`)
  const account = accountOf(request)
  if (account !== null && !session.accounts.some((a) => sameAddress(a, account))) {
    throw new TrystError('WRONG_ACCOUNT', `This connection doesn't share the account ${account}`)
  }
  if (request.method === 'eth_sendTransaction') {
    const { chainId, to, data } = request.params[0]
    if (chainId !== undefined && Number(chainId) !== chain) throw new TrystError('WRONG_CHAIN', `The transaction says chain ${Number(chainId)}, but the request is for chain ${chain}`)
    if (to === undefined && (data === undefined || data === '0x')) throw new TrystError('INVALID_PARAMS', 'The transaction has no recipient and creates no contract')
  }
  if (request.method === 'eth_signTypedData_v4') {
    const typed = parseTypedData(request.params[1])
    if (!typed) throw new TrystError('INVALID_PARAMS', "The typed data can't be read")
    const { chainId } = typed.domain
    if (chainId !== undefined && Number(chainId) !== chain) throw new TrystError('WRONG_CHAIN', `The typed data is for chain ${chainId}, but the request is for chain ${chain}`)
  }
  return request
}
