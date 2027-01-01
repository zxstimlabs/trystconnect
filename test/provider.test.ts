import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { type ProviderOptions, TrystProvider } from '../src/dapp/provider'
import type { Fetch } from '../src/core/relay-client'
import type { TrystWallet } from '../src/wallet'
import { SLOW_TEST_MS, useRelays } from './helpers'
import { ACCOUNT, CHAIN, testDapp, testWallet, until, usePeople } from './peers'

setDefaultTimeout(SLOW_TEST_MS)
const start = useRelays()
const person = usePeople()

const rejection = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => error)

/** A dapp that knows only EIP-1193, with a wallet that scans whatever code it shows. `ask` is the dapp's window for the digits. */
function page(ask: (wallet: TrystWallet, tries: number) => Promise<string | null>) {
  const dapp = testDapp(start().url)
  const wallet = testWallet()
  const shown: (readonly string[])[] = []
  const askDigits: ProviderOptions['askDigits'] = async (accounts) => {
    shown.push(accounts)
    await wallet.poll()
    return ask(wallet, shown.length)
  }
  const provider = new TrystProvider({ dapp, askDigits, chains: [CHAIN] })
  provider.on('display_uri', (uri) => void wallet.open(uri).then((request) => wallet.approve(request, { accounts: [ACCOUNT] })))
  const events: string[] = []
  provider.on('connect', () => events.push('connect')).on('accountsChanged', (accounts) => events.push(`accounts ${accounts.length}`))
  return { dapp, wallet, provider, shown, events }
}
const digits = async (wallet: TrystWallet) => (await wallet.sessions())[0]?.digits ?? null

describe('connecting through the provider', () => {
  test('shows the account in full, asks again after a wrong try, then connects', async () => {
    const { provider, wallet, shown, events } = page(async (w, tries) => (tries === 1 ? '' : digits(w)))
    // Two calls at once show one code.
    const both = await Promise.all([provider.request({ method: 'eth_requestAccounts' }), provider.request({ method: 'eth_requestAccounts' })])
    expect(both).toEqual([[ACCOUNT], [ACCOUNT]])
    expect(shown).toEqual([[ACCOUNT], [ACCOUNT]])
    expect(events).toEqual(['connect', 'accounts 1'])
    person(wallet, (r) => wallet.approveRequest(r.id, async () => '0xsigned'))
    expect(await provider.request({ method: 'personal_sign', params: ['hello', ACCOUNT] })).toBe('0xsigned')
  })
  test('the page never sees the account of a wallet that was not confirmed', async () => {
    const { dapp, provider, wallet, events } = page(async () => null)
    expect(await rejection(provider.request({ method: 'eth_requestAccounts' }))).toMatchObject({ name: 'ProviderRpcError', code: 4001 })
    expect(await provider.request({ method: 'eth_accounts' })).toEqual([])
    expect(events).toEqual([])
    expect(await dapp.sessions()).toEqual([])
    expect(await wallet.poll()).toMatchObject([{ type: 'disconnected' }])
  })
  test('a wallet whose digits were lost gets them again while the page asks', async () => {
    const { url } = start()
    let lose = false
    const losing: Fetch = (to, init) => {
      if (!lose || !to.endsWith('/send')) return fetch(to, init)
      lose = false
      return Promise.resolve(Response.json({ duplicate: false }))
    }
    const dapp = testDapp(url, { fetch: losing })
    const wallet = testWallet()
    person(wallet)
    const askDigits = async () => {
      await until('the digits come', async () => (await digits(wallet)) !== null)
      return digits(wallet)
    }
    const provider = new TrystProvider({ dapp, askDigits, chains: [CHAIN] })
    provider.on('display_uri', (uri) => {
      void wallet.open(uri).then((request) => {
        lose = true
        return wallet.approve(request, { accounts: [ACCOUNT] })
      })
    })
    expect(await provider.connect()).toEqual([ACCOUNT])
  })
  test('a window that fails leaves no connection behind', async () => {
    const { dapp, provider } = page(() => Promise.reject(new Error('the window was closed')))
    expect(await rejection(provider.connect())).toMatchObject({ message: 'the window was closed' })
    expect(await dapp.sessions()).toEqual([])
  })
  test('a session that was never confirmed is not restored', async () => {
    const { dapp, provider, wallet } = page(async () => null)
    const pairing = await dapp.pair({ chains: [CHAIN] })
    await wallet.approve(await wallet.open(pairing.uri), { accounts: [ACCOUNT] })
    await dapp.waitForWallet(pairing.id)
    expect(await provider.restore()).toBe(false)
    expect(provider.accounts).toEqual([])
  })
})

test('a transaction whose data and input differ is refused before anyone sees it', async () => {
  const { provider, wallet } = page((w) => digits(w))
  await provider.connect()
  const error = await rejection(provider.request({ method: 'eth_sendTransaction', params: [{ from: ACCOUNT, to: ACCOUNT, data: '0x01', input: '0x02' }] }))
  expect(error).toMatchObject({ code: -32602 })
  expect(await wallet.poll()).toEqual([])
})
