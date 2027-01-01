import { BaseError, decodeFunctionData, erc20Abi, erc721Abi, formatEther, formatUnits, type Hex, hexToBytes, isAddress, isHex, maxUint256, type PublicClient } from 'viem'
import { CHAINS } from '../core/constants'
import { describeDapp, parseTypedData, type PairingRequest, plainLines, plainText, type TransactionParams, type WaitingRequest } from '../wallet'

// What a test wallet tells a person: everything, in full. Text from the dapp
// goes through plainText, so it can't move a cursor or hide. The terminal
// wallet (show.ts) and the wallet's page (deploy/pages/wallet) lay it out in their own ways.

/** Without a name, a value is a block of lines on its own. */
export type Row = { name: string; value: string }
export type Shown = { title: string; rows: Row[] }
/** The wallet's own node for a chain. Throws when it has none. */
export type Connect = (chain: number) => Promise<{ client: PublicClient }>

const row = (name: string, value: string): Row => ({ name, value })
export const chainName = (id: number) => `${CHAINS.get(id) ?? 'unknown'} (${id})`

export function describePairing(request: PairingRequest, account: string): Shown {
  const { title, claim, status, warning } = describeDapp(request.dapp)
  return {
    title,
    rows: [row('Identity', `${status}\n${claim}\n${warning}`), row('Relay', request.relay), row('Chains', request.chains.map(chainName).join(', ')), row('Shares', account)],
  }
}

export async function describeRequest({ session, chain, request }: WaitingRequest, connect: Connect): Promise<Shown> {
  const { title, status } = describeDapp(session.dapp)
  const about = [row('From', `${title} (${status})`), row('Chain', chainName(chain))]
  if (request.method === 'personal_sign') {
    const [message, account] = request.params
    return { title: 'Sign a message', rows: [...about, row('Account', account), row('Message', ''), row('', messageText(message)), row('As bytes', message)] }
  }
  if (request.method === 'eth_signTypedData_v4') {
    const [account, text] = request.params
    const typed = parseTypedData(text)
    const shown = JSON.stringify({ domain: typed?.domain, message: typed?.message, types: typed?.types }, null, 2)
    return { title: `Sign typed data: ${plainText(typed?.primaryType ?? '')}`, rows: [...about, row('Account', account), row('', plainLines(shown))] }
  }
  if (request.method === 'eth_sendTransaction') {
    const [tx] = request.params
    return {
      title: tx.to === undefined ? 'Create a contract' : 'Send a transaction',
      rows: [
        ...about,
        row('Account', tx.from),
        row('To', tx.to ?? 'nobody: this creates a contract'),
        row('Value', `${formatEther(BigInt(tx.value ?? '0x0'))} ETH`),
        ...(await meaning(tx, chain, connect)).map((line) => row('Does', line)),
        row('Data', tx.data ?? '0x'),
        row('Test run', await simulate(tx, chain, connect)),
      ],
    }
  }
  return { title: `Use another chain with this connection: ${chainName(Number(request.params[0].chainId))}`, rows: about }
}

/** A message as text when it is text, with anything a terminal would obey made visible. */
function messageText(message: string): string {
  try {
    return plainLines(new TextDecoder('utf-8', { fatal: true }).decode(hexToBytes(isHex(message) ? message : '0x')))
  } catch {
    return '(not text)'
  }
}

/** What the call does, in words, for the calls ETHmetal makes. */
async function meaning({ to, data }: TransactionParams, chain: number, connect: Connect): Promise<string[]> {
  if (!to || !isAddress(to, { strict: false }) || !data || data === '0x') return []
  const known = decode(data)
  if (!known) return ["Calls a contract in a way this wallet can't read"]
  const token = { address: to, abi: erc20Abi } as const
  const { client } = await connect(chain).catch(() => ({ client: null }))
  const [decimals, symbol] = client ? await Promise.all([client.readContract({ ...token, functionName: 'decimals' }), client.readContract({ ...token, functionName: 'symbol' })]).catch(() => [null, null] as const) : [null, null]
  const amount = (raw: bigint) => (decimals === null ? `${raw} units` : `${formatUnits(raw, decimals)} ${plainText(symbol)}`)
  const name = symbol === null ? 'tokens' : plainText(symbol)
  if (known.functionName === 'approve') {
    const [spender, raw] = known.args
    if (raw === 0n) return [`Stops ${spender} from spending your ${name}`]
    return [`Lets ${spender} spend ${raw === maxUint256 ? `ALL of your ${name}, now and later` : `up to ${amount(raw)}`}`]
  }
  if (known.functionName === 'transfer') return [`Sends ${amount(known.args[1])} to ${known.args[0]}`]
  // ERC-20 and ERC-721 encode this the same way: the last number is an amount or an NFT's id.
  if (known.functionName === 'transferFrom') return [`Moves ${decimals === null ? `NFT #${known.args[2]}, or that many units,` : amount(known.args[2])} from ${known.args[0]} to ${known.args[1]}`]
  if (known.functionName === 'setApprovalForAll') return [known.args[1] ? `Lets ${known.args[0]} move ALL of your NFTs in this collection` : `Stops ${known.args[0]} from moving your NFTs in this collection`]
  if (known.functionName === 'safeTransferFrom') return [`Sends NFT #${known.args[2]} from ${known.args[0]} to ${known.args[1]}`]
  return [`Calls ${known.functionName}`]
}

function decode(data: string) {
  if (!isHex(data)) return null
  try {
    return decodeFunctionData({ abi: erc20Abi, data })
  } catch {
    try {
      return decodeFunctionData({ abi: erc721Abi, data })
    } catch {
      return null
    }
  }
}

const hex = (value: string | undefined): Hex | undefined => (isHex(value) ? value : undefined)

/** Runs it on the wallet's own RPC first. */
async function simulate(tx: TransactionParams, chain: number, connect: Connect): Promise<string> {
  try {
    const { client } = await connect(chain)
    const to = hex(tx.to)
    const data = hex(tx.data)
    const account = hex(tx.from) ?? '0x'
    const value = BigInt(tx.value ?? '0x0')
    const [gas, gasPrice, balance] = await Promise.all([client.estimateGas({ account, value, ...(to && { to }), ...(data && { data }) }), client.getGasPrice(), client.getBalance({ address: account })])
    // Anvil's estimate for a plain transfer doesn't look at the balance.
    if (balance < value + gas * gasPrice) return `FAILS: the account has only ${formatEther(balance)} ETH`
    return `works, using ${gas} gas`
  } catch (error) {
    return `FAILS: ${error instanceof BaseError ? plainText(error.shortMessage) : error instanceof Error ? error.message : String(error)}`
  }
}
