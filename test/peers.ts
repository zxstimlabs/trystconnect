import { afterEach } from 'bun:test'
import { z } from 'zod'
import type { Fetch } from '../src/core/relay-client'
import { memoryStore, type Store } from '../src/core/store'
import { type Session, TrystDapp } from '../src/dapp'
import { TrystWallet, type WaitingRequest, type WalletEvent } from '../src/wallet'

export const ACCOUNT = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266'
export const OTHER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'
export const CHAIN = 8453

/** A request to sign "hello". */
export const hello = { chain: CHAIN, method: 'personal_sign', params: ['0x68656c6c6f', ACCOUNT] }
/** What a test looks at in a message on its way to the relay. */
export const sent = z.object({ id: z.string(), body: z.string() })

export type Peer = { store?: Store; fetch?: Fetch; now?: () => number }

export const testDapp = (relay: string, { store = memoryStore(), fetch, now = Date.now }: Peer = {}) => new TrystDapp({ store, relay, dapp: { kind: 'program', name: 'Test CLI' }, fetch, now })
export const testWallet = ({ store = memoryStore(), fetch, now = Date.now }: Peer = {}) => new TrystWallet({ store, fetch, now })

/** Pairs the two: the wallet says yes, and the person types its digits. */
export async function connect(dapp: TrystDapp, wallet: TrystWallet, chains: number[] = [CHAIN]): Promise<Session> {
  const pairing = await dapp.pair({ chains })
  await wallet.approve(await wallet.open(pairing.uri), { accounts: [ACCOUNT] })
  const { id } = await dapp.waitForWallet(pairing.id, { timeoutMs: 10_000 })
  return dapp.confirm(id, await digitsOf(wallet, id))
}

/** What the wallet shows for a new session. */
export async function digitsOf(wallet: TrystWallet, sessionId: string): Promise<string> {
  await wallet.poll()
  return (await wallet.sessions()).find((s) => s.id === sessionId)?.digits ?? ''
}

/** A person at the wallet: `decide` runs for each request that comes. Stops after each test. */
export function usePeople() {
  const running: { stop: AbortController; done: Promise<void> }[] = []
  afterEach(async () => {
    for (const { stop, done } of running.splice(0)) {
      stop.abort()
      await done
    }
  })
  return (wallet: TrystWallet, decide: (request: WaitingRequest) => Promise<unknown> = async () => {}) => {
    const stop = new AbortController()
    const events: WalletEvent[] = []
    const asked: WaitingRequest[] = []
    const onEvent = (event: WalletEvent) => {
      events.push(event)
      if (event.type !== 'request') return
      asked.push(event.request)
      void decide(event.request).catch(() => {})
    }
    running.push({ stop, done: wallet.listen({ signal: stop.signal, onEvent }) })
    return { events, asked, stop: () => stop.abort() }
  }
}

/** Waits for something to be true. */
export async function until(what: string, check: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> {
  const end = Date.now() + ms
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`still not: ${what}`)
    await Bun.sleep(20)
  }
}
