/**
 * A small dapp for trying Tryst by hand: pairs with the test wallet, then asks
 * it for a signature and to send a little ETH on Anvil. README.md says how to
 * start the other three programs.
 *
 *   bun scripts/try.ts [--relay http://127.0.0.1:8787] [--chain 8453]
 */
import { createInterface } from 'node:readline/promises'
import { parseArgs } from 'node:util'
import { memoryStore, type Session, TrystDapp, TrystError } from '../src/dapp'
import { qrForTerminal } from '../src/dapp/terminal'

const { values } = parseArgs({ options: { relay: { type: 'string', default: 'http://127.0.0.1:8787' }, chain: { type: 'string', default: '8453' } } })
const chain = Number(values.chain)
/** Anvil's second test account. */
const FRIEND = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'

const dapp = new TrystDapp({ store: memoryStore(), relay: values.relay, dapp: { kind: 'program', name: 'Tryst demo' } })
const stop = new AbortController()
const terminal = createInterface({ input: process.stdin, output: process.stdout })
terminal.once('SIGINT', () => stop.abort())
process.once('SIGINT', () => stop.abort())
const options = { signal: stop.signal, onStatus: (s: { type: string }) => s.type !== 'waiting' && console.log(s.type === 'relay-lost' ? 'The relay is gone. Trying again…' : 'The relay is back.') }

/** Has the person check that it's their own wallet: someone else may have seen the code and answered first. */
async function confirm(session: Session): Promise<void> {
  console.log(`A wallet answered, with this account:\n\n  ${session.accounts.join('\n  ')}\n\nIf it's yours, your wallet now shows 4 digits. If it shows none, or says it isn't connected, type "no".`)
  for (;;) {
    const digits = await terminal.question('Digits: ', { signal: stop.signal })
    if (/^no?$/i.test(digits.trim())) throw new TrystError('USER_REJECTED', "Not your wallet, so it's disconnected")
    try {
      await dapp.confirm(session.id, digits)
      return
    } catch (error) {
      if (!(error instanceof TrystError) || !error.retryable) throw error
      console.log(`${error.message}. Try again.`)
    }
  }
}

try {
  const pairing = await dapp.pair({ chains: [chain] })
  console.log(`${qrForTerminal(pairing.uri)}\n\nPaste this in the wallet:\n${pairing.uri}\n`)
  const session = await dapp.waitForWallet(pairing.id, options)
  await confirm(session)
  const [account] = session.accounts
  console.log('Connected. Asking for a signature…')
  console.log(await dapp.request(session.id, { chain, method: 'personal_sign', params: [`0x${Buffer.from('Hello from Tryst').toString('hex')}`, account] }, options))
  console.log('Asking to send 0.01 ETH…')
  console.log(await dapp.request(session.id, { chain, method: 'eth_sendTransaction', params: [{ from: account, to: FRIEND, value: `0x${(10n ** 16n).toString(16)}` }] }, options))
} catch (error) {
  if (!stop.signal.aborted && !(error instanceof TrystError)) throw error
  console.error(error instanceof TrystError ? `${error.code}: ${error.message}` : 'Stopped.')
  process.exitCode = 1
} finally {
  // However it ended, the wallet mustn't be left with a connection nobody uses.
  for (const { id } of await dapp.sessions()) {
    const { walletTold } = await dapp.disconnect(id)
    console.log(walletTold ? 'Disconnected.' : "Disconnected here. The relay doesn't answer, so the wallet doesn't know.")
  }
  terminal.close()
}
