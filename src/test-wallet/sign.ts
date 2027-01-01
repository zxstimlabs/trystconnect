import { BaseError, type Chain, createWalletClient, type Hex, http, isHex, type LocalAccount, type PublicClient, RpcRequestError } from 'viem'
import { TrystError } from '../core/errors'
import { parseTypedData, plainText, type TransactionParams, type WaitingRequest } from '../wallet'

// Signing for the test wallets, once the person has said yes.

/** The wallet's node for a chain. Throws a TrystError when it has none. */
type Connect = (chain: number) => Promise<{ client: PublicClient; chain: Chain }>

/** What the dapp asked for, done: a signature, a transaction's hash, or null for a change of chain. */
export async function signRequest({ request, chain }: WaitingRequest, account: LocalAccount, rpc: string, connect: Connect): Promise<string | null> {
  if (request.method === 'eth_sendTransaction') return send(rpc, account, await connect(chain), request.params[0])
  try {
    if (request.method === 'personal_sign') return await account.signMessage({ message: { raw: isHex(request.params[0]) ? request.params[0] : '0x' } })
    if (request.method === 'eth_signTypedData_v4') return await signTyped(account, request.params[1])
    await connect(Number(request.params[0].chainId))
    return null
  } catch (error) {
    throw notSent(error)
  }
}

async function signTyped(account: LocalAccount, text: string): Promise<string> {
  const typed = parseTypedData(text)
  if (!typed) throw new TrystError('WALLET_ERROR', "The typed data can't be read")
  // Left open, so viem checks the types itself when it encodes them.
  const types: Record<string, unknown> = typed.types
  const { chainId, ...domain } = typed.domain
  return account.signTypedData({ domain: { ...domain, ...(chainId === undefined ? {} : { chainId: BigInt(chainId) }) }, types, primaryType: typed.primaryType, message: typed.message })
}

/**
 * Signs and sends. The nonce and the fees are the wallet's to decide, whatever
 * the dapp suggested. Throws a TrystError only when the transaction certainly
 * wasn't sent: when it couldn't be prepared, or the node refused it. A
 * broadcast that got no answer throws viem's error.
 */
async function send(rpc: string, account: LocalAccount, { client, chain }: Awaited<ReturnType<Connect>>, tx: TransactionParams): Promise<Hex> {
  const wallet = createWalletClient({ account, chain, transport: http(rpc, { retryCount: 0 }) })
  const call = { to: isHex(tx.to) ? tx.to : null, value: BigInt(tx.value ?? '0x0'), data: isHex(tx.data) ? tx.data : '0x' } as const
  const signed = await (async () => {
    const gas = await client.estimateGas({ account, ...call })
    return wallet.signTransaction(await wallet.prepareTransactionRequest({ ...call, gas }))
  })().catch((error: unknown) => {
    throw notSent(error)
  })
  return client.sendRawTransaction({ serializedTransaction: signed }).catch((error: unknown) => {
    throw error instanceof BaseError && error.walk((e) => e instanceof RpcRequestError) ? notSent(error) : error
  })
}

/** The short reason only: viem's full message has the RPC's address. */
const notSent = (error: unknown): TrystError =>
  error instanceof TrystError ? error : new TrystError('WALLET_ERROR', error instanceof BaseError ? plainText(error.shortMessage) : 'The wallet failed', { cause: error })
