import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPublicClient, createWalletClient, encodeFunctionData, erc20Abi, http, isHex, parseEther, type PublicClient, verifyMessage, verifyTypedData } from 'viem'
import { sqliteStore } from '../src/core/sqlite-store'
import { ProviderRpcError, type Session, TrystProvider } from '../src/dapp'
import { type Relay, startRelay } from '../src/relay'
import { errorCode, SLOW_TEST_MS, trystError } from './helpers'
import { ACCOUNT, CHAIN, OTHER, testDapp, until } from './peers'

// The whole path with real programs: a dapp's process here, the relay, the
// test wallet as its own process with a scripted person typing, and Anvil.

setDefaultTimeout(SLOW_TEST_MS)

const anvil = Bun.which('anvil')
if (!anvil && process.env.CI) throw new Error("CI has to install Foundry: this is the test of the whole path, and it mustn't be skipped there")

/** Starts a program and keeps what it prints. */
function run(command: string[]) {
  const child = Bun.spawn(command, { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit', cwd: join(import.meta.dir, '..') })
  let output = ''
  let read = 0
  const reading = (async () => {
    for await (const chunk of child.stdout) output += new TextDecoder().decode(chunk)
  })()
  return {
    output: () => output,
    type(line: string) {
      void child.stdin.write(`${line}\n`)
      void child.stdin.flush()
    },
    /** Waits for text to be printed after what was matched before. */
    async see(pattern: RegExp): Promise<RegExpExecArray> {
      for (let tries = 0; tries < 400; tries++) {
        const match = pattern.exec(output.slice(read))
        if (match) {
          read += match.index + match[0].length
          return match
        }
        await Bun.sleep(20)
      }
      throw new Error(`never printed ${pattern}. It printed: ${output.slice(read)}`)
    },
    async stop() {
      child.kill()
      await child.exited
      await reading
    },
  }
}
type Program = ReturnType<typeof run>

/** One step of the path. They build on each other, so once one fails the rest fail at once. */
let failed = ''
const step = (name: string, body: () => Promise<void>) =>
  test.skipIf(!anvil)(name, async () => {
    if (failed) throw new Error(`not tried: "${failed}" failed before it`)
    failed = name
    await body()
    failed = ''
  })
let dir = ''
let relay: Relay
let node: Program
let wallet: Program
let rpc = ''
let client: PublicClient
let session: Session
const stores: { close: () => void }[] = []

/** Each call is a new dapp on the same file, like a new command. */
const dapp = () => {
  const store = sqliteStore(join(dir, 'dapp.db'))
  stores.push(store)
  return testDapp(relay.url, { store })
}
const startWallet = () => run([process.execPath, 'src/test-wallet/main.ts', '--rpc', rpc, '--store', join(dir, 'wallet.db')])
const hex = (value: string | null) => (isHex(value) ? value : '0x')
const answer = async (what: RegExp, yes: boolean) => {
  await wallet.see(what)
  const [, number] = await wallet.see(/Type "yes (\d+)"/)
  wallet.type(`${yes ? 'yes' : 'no'} ${number}`)
}

beforeAll(async () => {
  if (!anvil) return
  dir = mkdtempSync(join(tmpdir(), 'tryst-anvil-'))
  relay = startRelay()
  node = run([anvil, '--port', '0', '--chain-id', String(CHAIN)])
  const [, port] = await node.see(/Listening on 127\.0\.0\.1:(\d+)/)
  rpc = `http://127.0.0.1:${port}`
  client = createPublicClient({ transport: http(rpc) })
  wallet = startWallet()
  await wallet.see(/Paste a tryst: code/)
})

afterAll(async () => {
  if (!anvil) return
  await wallet.stop()
  await node.stop()
  await relay.stop()
  for (const store of stores) store.close()
  rmSync(dir, { recursive: true, force: true })
})

step('pair: the person sees who asks, and says yes', async () => {
  const pairing = await dapp().pair({ chains: [CHAIN] })
  wallet.type(pairing.uri)
  await answer(/A program calling itself "Test CLI"[^]*Not verified/, true)
  session = await dapp().waitForWallet(pairing.id)
  expect(session.accounts).toEqual([ACCOUNT])
  await wallet.see(/Waiting for the dapp to confirm/)
  const [, digits = ''] = await wallet.see(/Type these digits in "Test CLI": {2}(\d{4})/)
  expect(await errorCode(dapp().request(session.id, { chain: CHAIN, method: 'personal_sign', params: ['0x00', ACCOUNT] }))).toBe('NOT_CONFIRMED')
  expect((await dapp().confirm(session.id, digits)).confirmed).toBe(true)
})

step('sign a message', async () => {
  const signing = dapp().request(session.id, { chain: CHAIN, method: 'personal_sign', params: ['0x68656c6c6f', ACCOUNT] })
  await answer(/Sign a message[^]*hello/, true)
  expect(await verifyMessage({ address: ACCOUNT, message: 'hello', signature: hex(await signing) })).toBe(true)
})

step('sign typed data', async () => {
  const types = { Order: [{ name: 'maker', type: 'address' }, { name: 'amount', type: 'uint256' }] } as const
  const domain = { name: 'Test', version: '1', chainId: CHAIN, verifyingContract: OTHER } as const
  const message = { maker: ACCOUNT, amount: '5' } as const
  const text = JSON.stringify({ types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }], ...types }, primaryType: 'Order', domain, message })
  const signing = dapp().request(session.id, { chain: CHAIN, method: 'eth_signTypedData_v4', params: [ACCOUNT, text] })
  await answer(/Sign typed data: Order[^]*"amount": "5"/, true)
  expect(await verifyTypedData({ address: ACCOUNT, types, domain, primaryType: 'Order', message: { ...message, amount: 5n }, signature: hex(await signing) })).toBe(true)
})

step('send, and get the hash of a transaction that moved the money', async () => {
  const before = await client.getBalance({ address: OTHER })
  const value = parseEther('0.25')
  const sending = dapp().request(session.id, { chain: CHAIN, method: 'eth_sendTransaction', params: [{ from: ACCOUNT, to: OTHER, value: `0x${value.toString(16)}` }] })
  await answer(/Send a transaction[^]*0\.25 ETH[^]*works, using 21000 gas/, true)
  const hash = await sending
  const receipt = await client.waitForTransactionReceipt({ hash: hex(hash) })
  expect(receipt.status).toBe('success')
  expect(receipt.from.toLowerCase()).toBe(ACCOUNT.toLowerCase())
  expect((await client.getBalance({ address: OTHER })) - before).toBe(value)
})

step('reject: nothing is sent', async () => {
  const before = await client.getTransactionCount({ address: ACCOUNT })
  const sending = errorCode(dapp().request(session.id, { chain: CHAIN, method: 'eth_sendTransaction', params: [{ from: ACCOUNT, to: OTHER, value: '0x1' }] }))
  await answer(/Send a transaction/, false)
  expect(await sending).toBe('USER_REJECTED')
  expect(await client.getTransactionCount({ address: ACCOUNT })).toBe(before)
})

step('approved, but there is not enough money: the reason comes back', async () => {
  const sending = trystError(dapp().request(session.id, { chain: CHAIN, method: 'eth_sendTransaction', params: [{ from: ACCOUNT, to: OTHER, value: `0x${parseEther('999999').toString(16)}` }] }))
  await answer(/FAILS/, true)
  const error = await sending
  expect(error.code).toBe('WALLET_ERROR')
  expect(error.message).not.toContain('127.0.0.1')
})

step('two steps, where the second only works once the first is mined', async () => {
  // A token whose transferFrom needs an approval: the second step fails its test run until the first is mined.
  const token = await deployToken()
  const approve = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [ACCOUNT, 7n] })
  const move = encodeFunctionData({ abi: erc20Abi, functionName: 'transferFrom', args: [ACCOUNT, OTHER, 7n] })
  const steps = [approve, move].map((data) => ({ transaction: { from: ACCOUNT, to: token, data } }))
  const progress: string[] = []
  const sending = dapp().sendSteps(session.id, {
    chain: CHAIN,
    steps,
    onStep: (p) => progress.push(`${p.step} ${p.state}`),
    mined: async (hash) => {
      const { status } = await client.waitForTransactionReceipt({ hash: hex(hash) })
      if (status !== 'success') throw new Error('reverted')
    },
  })
  await answer(/Lets 0x\w+ spend[^]*Test run\s+works/, true)
  await answer(/Moves [^]*Test run\s+works/, true)
  expect(await sending).toHaveLength(2)
  expect(progress).toEqual(['1 asking', '1 sent', '1 mined', '2 asking', '2 sent', '2 mined'])
})

step('the wallet restarts with a request open, and still has it', async () => {
  const { id } = await dapp().start(session.id, { chain: CHAIN, method: 'personal_sign', params: ['0x01', ACCOUNT] })
  await wallet.see(/Sign a message/)
  await wallet.stop()
  wallet = startWallet()
  await answer(/Sign a message/, true)
  expect(await dapp().wait(id)).toMatch(/^0x[0-9a-f]{130}$/)
})

step('the relay goes down with a request open, and comes back', async () => {
  const { port } = relay
  const statuses: string[] = []
  const signing = dapp().request(session.id, { chain: CHAIN, method: 'personal_sign', params: ['0x02', ACCOUNT] }, { onStatus: (s) => statuses.push(s.type) })
  await wallet.see(/Sign a message/)
  await relay.stop()
  await wallet.see(/Trying again/)
  await until('the dapp notices', () => statuses.includes('relay-lost'))
  relay = startRelay({ port })
  const [, number] = await wallet.see(/The relay is back/).then(() => /Type "yes (\d+)"(?![^]*Type "yes)/.exec(wallet.output()) ?? [])
  wallet.type(`yes ${number}`)
  expect(await signing).toMatch(/^0x/)
  expect(statuses).toEqual(['waiting', 'relay-lost', 'relay-back'])
})

step('the EIP-1193 provider does the same for a dapp that knows nothing about Tryst', async () => {
  const provider = new TrystProvider({ dapp: dapp(), askDigits: async () => null, chains: [CHAIN], rpc: { [CHAIN]: rpc } })
  expect(await provider.restore()).toBe(true)
  expect(await provider.request({ method: 'eth_accounts' })).toEqual([ACCOUNT])
  // Reads go to the dapp's own RPC, not to the wallet.
  expect(await provider.request({ method: 'eth_getTransactionCount', params: [OTHER, 'latest'] })).toBe('0x0')
  const signing = provider.request({ method: 'personal_sign', params: ['hello', ACCOUNT] })
  await answer(/Sign a message[^]*hello/, false)
  const error = await signing.catch((e: unknown) => e)
  expect(error).toBeInstanceOf(ProviderRpcError)
  expect(error).toMatchObject({ code: 4001 })
  // wagmi looks for these words.
  expect(String(error)).toMatch(/user rejected/i)
})

step('disconnect: the wallet hears, and the session is gone', async () => {
  expect(await dapp().disconnect(session.id)).toEqual({ walletTold: true })
  await wallet.see(/"Test CLI" disconnected/)
  expect(await dapp().sessions()).toEqual([])
})

/**
 * A token as small as it can be, in bytecode, so the test needs no compiler:
 * approve() stores the amount, and transferFrom() fails while it's zero, then
 * clears it.
 */
const TOKEN = [
  '6041600c60003960416000f3', // deploy the 65 bytes below
  '60003560e01c', // the function's selector
  '8063095ea7b314601f57', // approve: go to 0x1f
  '6323b872dd14602957', // transferFrom: go to 0x29
  '5b60006000fd', // 0x19: fail
  '5b602435600055603656', // 0x1f: store the amount, go to 0x36
  '5b600054156019576000600055', // 0x29: fail if it's zero, else clear it
  '5b600160005260206000f3', // 0x36: return true
].join('')

async function deployToken(): Promise<`0x${string}`> {
  const funder = createWalletClient({ account: ACCOUNT, transport: http(rpc) })
  const hash = await funder.sendTransaction({ chain: null, data: `0x${TOKEN}` })
  const { contractAddress } = await client.waitForTransactionReceipt({ hash })
  if (!contractAddress) throw new Error("the token wasn't deployed")
  return contractAddress
}
