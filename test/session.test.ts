import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { z } from 'zod'
import { DAY } from '../src/core/constants'
import type { Fetch } from '../src/core/relay-client'
import { memoryStore } from '../src/core/store'
import { errorCode, recordingFetch, SLOW_TEST_MS, testClock, useRelays } from './helpers'
import { ACCOUNT, CHAIN, connect, hello, OTHER, testDapp, testWallet, until, usePeople } from './peers'

setDefaultTimeout(SLOW_TEST_MS)
const start = useRelays()
const person = usePeople()

describe('the end of a session', () => {
  test('from the dapp: the wallet hears, and drops what was waiting', async () => {
    const dapp = testDapp(start().url)
    const wallet = testWallet()
    const session = await connect(dapp, wallet)
    const { events, asked } = person(wallet)
    const { id } = await dapp.start(session.id, hello)
    await until('the wallet asks', () => asked.length === 1)
    expect(await dapp.disconnect(session.id)).toEqual({ walletTold: true })
    await until('the wallet hears', () => events.at(-1)?.type === 'disconnected')
    expect(events.at(-2)).toEqual({ type: 'withdrawn', requestId: id, reason: 'disconnected' })
    expect(await wallet.sessions()).toEqual([])
    expect(await errorCode(dapp.request(session.id, hello))).toBe('NOT_CONNECTED')
    expect(await errorCode(dapp.check(id))).toBe('OUTCOME_UNKNOWN')
  })
  test('from the wallet: an open request gets a no, and later ones fail', async () => {
    const dapp = testDapp(start().url)
    const wallet = testWallet()
    const session = await connect(dapp, wallet)
    const asking = errorCode(dapp.request(session.id, hello))
    await until('the wallet has it', async () => (await wallet.poll(), (await wallet.requests()).length === 1))
    await wallet.disconnect(session.id)
    expect(await asking).toBe('USER_REJECTED')
    await errorCode(dapp.refresh(session.id))
    expect(await errorCode(dapp.request(session.id, hello))).toBe('NOT_CONNECTED')
    expect(await dapp.sessions()).toEqual([])
  })
  test('by itself, when its time is up', async () => {
    const clock = testClock()
    const dapp = testDapp(start().url, { now: clock.now })
    const wallet = testWallet({ now: clock.now })
    const session = await connect(dapp, wallet)
    clock.add(7 * DAY + 1000)
    expect(await errorCode(dapp.request(session.id, hello))).toBe('NOT_CONNECTED')
    expect(await wallet.sessions()).toEqual([])
  })
})

describe('what the wallet changes', () => {
  test('accounts and chains reach the dapp', async () => {
    const dapp = testDapp(start().url)
    const wallet = testWallet()
    const session = await connect(dapp, wallet)
    const heard: string[] = []
    dapp.subscribe((e) => heard.push(e.type))
    await wallet.shareAccounts(session.id, [OTHER])
    await wallet.changeChain(session.id, 1)
    expect(await dapp.refresh(session.id)).toMatchObject({ accounts: [OTHER], chains: [CHAIN, 1] })
    expect(heard).toEqual(['accounts', 'chain'])
  })
  test('the newest change wins, whatever order the relay delivers them in', async () => {
    const { url } = start()
    let hold = ''
    const reordering: Fetch = async (to, init) => {
      // Hands out the newest message first, and the older one only on the next read.
      const response = await fetch(to, init)
      if (!to.endsWith('/read')) return response
      const body = z.object({ messages: z.array(z.looseObject({ id: z.string() })) }).parse(await response.json())
      if (hold === '' && body.messages.length === 2) {
        hold = 'done'
        return Response.json({ messages: body.messages.slice(1).map((m) => ({ ...m, cursor: 'x.0' })) })
      }
      return Response.json(body)
    }
    const store = memoryStore()
    const wallet = testWallet()
    const session = await connect(testDapp(url, { store }), wallet)
    await wallet.shareAccounts(session.id, [ACCOUNT, OTHER])
    await wallet.shareAccounts(session.id, [OTHER])
    const dapp = testDapp(url, { store, fetch: reordering })
    expect((await dapp.refresh(session.id)).accounts).toEqual([OTHER])
    expect((await dapp.refresh(session.id)).accounts).toEqual([OTHER])
    expect(hold).toBe('done')
  })
})

test('midnight: topics change, and what was sent the day before still arrives', async () => {
  const clock = testClock(Date.UTC(2027, 0, 1, 23, 59))
  const wire = recordingFetch()
  const dapp = testDapp(start({ now: clock.now }).url, { now: clock.now, fetch: wire.fetch })
  const wallet = testWallet({ now: clock.now })
  const session = await connect(dapp, wallet)
  const writeKeys = () => new Set(wire.requests.filter((r) => r.url.endsWith('/send')).map((r) => z.object({ writeKey: z.string() }).parse(JSON.parse(r.body)).writeKey))
  wire.requests.length = 0
  const before = await dapp.start(session.id, hello)
  clock.add(2 * 60_000)
  const after = await dapp.start(session.id, hello)
  expect(writeKeys().size).toBe(2)
  await wallet.poll()
  expect((await wallet.requests()).map((r) => r.id)).toEqual([before.id, after.id])
  await wallet.approveRequest(before.id, async () => '0xsigned')
  expect(await dapp.check(before.id)).toEqual({ state: 'answered', result: '0xsigned' })
})
test('connections that cannot be read can be deleted, and then it works again', async () => {
  const { url } = start()
  const store = memoryStore('{"from":"another version"}')
  const dapp = testDapp(url, { store })
  expect(await errorCode(dapp.sessions())).toBe('STORAGE_ERROR')
  await dapp.forget()
  expect(await dapp.sessions()).toEqual([])
  await connect(dapp, testWallet())
  expect(await dapp.sessions()).toHaveLength(1)
})
