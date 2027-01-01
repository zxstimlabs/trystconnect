import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Fetch } from '../src/core/relay-client'
import { sqliteStore } from '../src/core/sqlite-store'
import { memoryStore } from '../src/core/store'
import { bodyOf, errorCode, SLOW_TEST_MS, trystError, useRelays } from './helpers'
import { ACCOUNT, CHAIN, connect, hello, testDapp, testWallet, until, usePeople } from './peers'

setDefaultTimeout(SLOW_TEST_MS)
const start = useRelays()
const person = usePeople()

describe('restarts and outages', () => {
  test('both sides pick up where they were, from their files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tryst-'))
    const stores: { close: () => void }[] = []
    const file = (name: string) => {
      const store = sqliteStore(join(dir, name))
      stores.push(store)
      return store
    }
    try {
      const { url } = start()
      const session = await connect(testDapp(url, { store: file('dapp.db') }), testWallet({ store: file('wallet.db') }))
      const { id } = await testDapp(url, { store: file('dapp.db') }).start(session.id, hello)
      const wallet = testWallet({ store: file('wallet.db') })
      await wallet.poll()
      const again = testWallet({ store: file('wallet.db') })
      expect((await again.requests()).map((r) => r.id)).toEqual([id])
      await again.approveRequest(id, async () => '0xsigned')
      expect(await testDapp(url, { store: file('dapp.db') }).wait(id)).toBe('0xsigned')
      if (process.platform !== 'win32') expect(statSync(join(dir, 'dapp.db')).mode & 0o777).toBe(0o600)
    } finally {
      for (const store of stores) store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
  test('a wallet that stopped halfway says so, and never signs twice', async () => {
    const { url } = start()
    const store = memoryStore()
    const dapp = testDapp(url)
    const wallet = testWallet({ store })
    const session = await connect(dapp, wallet)
    const { id } = await dapp.start(session.id, hello)
    await wallet.poll()
    void wallet.approveRequest(id, () => new Promise(() => {}))
    await Bun.sleep(50)
    const restarted = testWallet({ store })
    await restarted.poll()
    expect(await restarted.requests()).toEqual([])
    expect(await errorCode(dapp.wait(id))).toBe('OUTCOME_UNKNOWN')
  })
  test('the relay restarts and loses everything: the request is asked once and answered once', async () => {
    const first = start()
    const dapp = testDapp(first.url)
    const wallet = testWallet()
    const session = await connect(dapp, wallet)
    let signed = 0
    const { asked } = person(wallet, async (r) => {
      // The relay goes down while the person is thinking, and comes back empty.
      await first.stop()
      await Bun.sleep(1500)
      start({ port: first.port })
      return wallet.approveRequest(r.id, async () => `0xsigned${++signed}`)
    })
    const statuses: string[] = []
    expect(await dapp.request(session.id, hello, { onStatus: (s) => statuses.push(s.type) })).toBe('0xsigned1')
    expect(statuses).toEqual(['waiting', 'relay-lost', 'relay-back'])
    expect(asked).toHaveLength(1)
    expect(signed).toBe(1)
  })
  test('the relay restarts before the wallet read the request: the dapp sends it again', async () => {
    const first = start()
    const dapp = testDapp(first.url)
    const wallet = testWallet()
    const session = await connect(dapp, wallet)
    await wallet.poll()
    const asking = dapp.request(session.id, hello)
    await until('the request is out', async () => (await dapp.requests()).length === 1)
    await Bun.sleep(200)
    await first.stop()
    start({ port: first.port })
    person(wallet, (r) => wallet.approveRequest(r.id, async () => '0xsigned'))
    expect(await asking).toBe('0xsigned')
  })
  test('the relay restarts before the dapp read the pairing’s answer: the wallet sends it again', async () => {
    const first = start()
    const dapp = testDapp(first.url)
    const wallet = testWallet()
    const pairing = await dapp.pair({ chains: [CHAIN] })
    await wallet.approve(await wallet.open(pairing.uri), { accounts: [ACCOUNT] })
    await first.stop()
    start({ port: first.port })
    person(wallet)
    expect((await dapp.waitForWallet(pairing.id)).accounts).toEqual([ACCOUNT])
    await until('the wallet hears', async () => (await wallet.sessions())[0]?.confirmed === true)
  })
  test('a request while the relay is down fails, and leaves nothing behind', async () => {
    const relay = start()
    const dapp = testDapp(relay.url)
    const session = await connect(dapp, testWallet())
    await relay.stop()
    const error = await trystError(dapp.request(session.id, hello))
    expect([error.code, error.requestId]).toEqual(['RELAY_UNREACHABLE', undefined])
    expect(await dapp.requests()).toEqual([])
    expect(await dapp.disconnect(session.id)).toEqual({ walletTold: false })
  })
  test('a request whose fate is unknown keeps its id', async () => {
    const { url } = start()
    let cut = false
    const cutting: Fetch = async (to, init) => {
      const response = await fetch(to, init)
      if (cut) throw new Error('the connection broke after the relay had it')
      return response
    }
    const dapp = testDapp(url, { fetch: cutting })
    const wallet = testWallet()
    const session = await connect(dapp, wallet)
    cut = true
    const error = await trystError(dapp.request(session.id, hello))
    expect(error.code).toBe('RELAY_UNREACHABLE')
    cut = false
    await wallet.poll()
    await wallet.approveRequest(error.requestId ?? '', async () => '0xsigned')
    expect(await dapp.check(error.requestId ?? '')).toEqual({ state: 'answered', result: '0xsigned' })
  })
})

test('a stream that a proxy holds back turns into long polls', async () => {
  const { url } = start()
  const waits: string[] = []
  const buffering: Fetch = async (to, init) => {
    const wait = /"wait":"(\w+)"/.exec(bodyOf(init))?.[1]
    if (wait) waits.push(wait)
    if (wait !== 'stream') return fetch(to, init)
    // Opens, and then the connection breaks with nothing having come through.
    return new Response(new ReadableStream({ start: (c) => c.error(new Error('cut')) }))
  }
  const store = memoryStore()
  const wallet = testWallet()
  const session = await connect(testDapp(url, { store }), wallet)
  person(wallet, (r) => wallet.approveRequest(r.id, async () => '0xsigned'))
  expect(await testDapp(url, { store, fetch: buffering }).request(session.id, hello)).toBe('0xsigned')
  expect(waits.slice(0, 2)).toEqual(['stream', 'poll'])
})
