import { type Chain, createPublicClient, http, type PublicClient } from 'viem'
import { mnemonicToAccount } from 'viem/accounts'
import { arbitrum, arbitrumSepolia, base, baseSepolia, mainnet, sepolia } from 'viem/chains'
import { TrystError } from '../core/errors'

/** Anvil's published test phrase. Anyone can spend what its accounts hold, so they must never hold anything. */
const TEST_PHRASE = 'test test test test test test test test test test test junk'

export const testAccount = (index: number) => mnemonicToAccount(TEST_PHRASE, { addressIndex: index })

const CHAINS: readonly Chain[] = [mainnet, arbitrum, base, sepolia, arbitrumSepolia, baseSepolia]

/** Checks that an RPC is on this computer: the test wallet never talks to another. */
export function localRpc(url: string): string {
  const host = URL.canParse(url) ? new URL(url).hostname : ''
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(host)) throw new Error(`The test wallet only uses an RPC on this computer, not ${url}`)
  return url
}

/** The Anvil behind the RPC, on one of Tryst's chains. Refuses anything that isn't Anvil, such as a tunnel to a real node. */
export async function connectAnvil(rpc: string, chainId: number): Promise<{ client: PublicClient; chain: Chain }> {
  const chain = CHAINS.find((c) => c.id === chainId)
  if (!chain) throw new TrystError('WRONG_CHAIN', `The test wallet doesn't know chain ${chainId}`)
  const client: PublicClient = createPublicClient({ transport: http(rpc, { retryCount: 0 }) })
  const [version, actual] = await Promise.all([client.request({ method: 'web3_clientVersion' }), client.getChainId()]).catch(() => {
    throw new TrystError('WALLET_ERROR', "The test wallet can't reach its Anvil")
  })
  if (!version.startsWith('anvil/')) throw new TrystError('WALLET_ERROR', 'The test wallet only sends to Anvil')
  if (actual !== chainId) throw new TrystError('WRONG_CHAIN', `The test wallet's Anvil runs chain ${actual}, not ${chainId}`)
  return { client, chain }
}
