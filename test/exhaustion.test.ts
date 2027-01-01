import { describe, expect, setDefaultTimeout, spyOn, test } from 'bun:test'
import { z } from 'zod'
import { randomBytes } from '../src/core/bytes'
import { post, SessionState, write } from '../src/core/channel'
import type { Content } from '../src/core/messages'
import { type Fetch, RelayClient } from '../src/core/relay-client'
import { memoryStore, type Store } from '../src/core/store'
import { bodyOf, bytes, errorCode, readBoxOf, signedSend, SLOW_TEST_MS, testClock, testMailbox, thrownCode, useRelays } from './helpers'
import { ACCOUNT, CHAIN, connect, hello, testDapp, testWallet, until, usePeople } from './peers'
import { parsePairing } from '../src/core/uri'

// One side, or one stranger, tries to stop everyone else: with too much, too
// often, or with something that can't be handled.

setDefaultTimeout(SLOW_TEST_MS)
const start = useRelays()
const person = usePeople()
const BIG = bytes(262_144, 1)
const FREE = { burst: 1e9, bytesBurst: 1e9 }

/** A dapp that doesn't use the library: it sends whatever it likes in a session it has. */
async function rawSend(store: Store, content: Content): Promise<void> {
  const Stored = z.looseObject({ sessions: z.array(SessionState.loose()) })
  const { session, message } = await store.update((document) => {
    const state = Stored.parse(JSON.parse(document ?? ''))
    const [found] = state.sessions
    if (!found) throw new Error('no session')
    const sealed = write(found, content, { now: Date.now(), lifetime: 300_000 })
    return { next: JSON.stringify(state), result: { session: found, message: sealed } }
  })
  await post(new RelayClient(session.relay), session, message, Date.now())
}
const DEEP = 'something nested too deep for JSON.stringify'
const nested = '['.repeat(60_000) + ']'.repeat(60_000)
/** Runs with JSON.stringify writing what it can't write itself: an attacker writes the text by hand. */
async function writingDeep(run: () => Promise<void>): Promise<void> {
  const { stringify } = JSON
  const spy = spyOn(JSON, 'stringify').mockImplementation((value: unknown) => stringify(value).replaceAll(`"${DEEP}"`, nested))
  try {
    await run()
  } finally {
    spy.mockRestore()
  }
}
const request = (method: string, params: unknown[]): Content => ({ type: 'request', chain: CHAIN, method, params })

describe('one bad dapp', () => {
  const poison: [name: string, content: Content][] = [
    ['parameters nested deeper than a computer can walk', request('nope', [DEEP])],
    ['the same, hidden beside a good chain id', request('wallet_switchEthereumChain', [{ chainId: '0x1', extra: DEEP }])],
    ['typed data nested as deep', request('eth_signTypedData_v4', [ACCOUNT, JSON.stringify({ types: { A: [] }, primaryType: 'A', domain: {}, message: { a: 1 } }).replace('"a":1', `"a":${nested}`)])],
    ['a thousand fields whose names fill the refusal', request('eth_sendTransaction', [Object.fromEntries(Array.from({ length: 20_000 }, (_, i) => [`f${i}`, 1]))])],
    ['a chain id as long as a book', request('eth_signTypedData_v4', [ACCOUNT, JSON.stringify({ types: { A: [] }, primaryType: 'A', domain: { chainId: '9'.repeat(200_000) }, message: {} })])],
  ]
  test('cannot keep the others from being heard, whatever it sends', async () => {
    const { url } = start({ limits: FREE })
    const wallet = testWallet()
    const honest = testDapp(url)
    const session = await connect(honest, wallet)
    for (const [name, content] of poison) {
      const store = memoryStore()
      await connect(testDapp(url, { store }), wallet)
      await writingDeep(() => rawSend(store, content))
      const { id } = await honest.start(session.id, hello)
      const shown = (await wallet.poll()).flatMap((e) => (e.type === 'request' ? [e.request.id] : []))
      expect({ name, shown: shown.includes(id) }).toEqual({ name, shown: true })
      expect(await wallet.poll()).toEqual([])
    }
  })
  test('cannot fill the wallet: past a limit, its requests are ignored', async () => {
    const { url } = start({ limits: { ...FREE, mailboxBytes: 1e9 } })
    const inner = memoryStore()
    let size = 0
    const wallet = testWallet({
      store: {
        update: (change) =>
          inner.update((document) => {
            const changed = change(document)
            size = changed.next?.length ?? size
            return changed
          }),
      },
    })
    const store = memoryStore()
    await connect(testDapp(url, { store }), wallet)
    for (let i = 0; i < 12; i++) await rawSend(store, request('nope', ['x'.repeat(200_000)]))
    await wallet.poll()
    await wallet.poll()
    expect(size).toBeGreaterThan(1_000_000)
    expect(size).toBeLessThan(3_000_000)
  })
  test('cannot hold up the others with a relay of its own that fails', async () => {
    const [good, bad] = [start(), start()]
    let broken = false
    const failing: Fetch = async (to, init) => (broken && to.startsWith(bad.url) && to.endsWith('/send') ? new Response('', { status: 502 }) : fetch(to, init))
    const wallet = testWallet({ fetch: failing })
    const store = memoryStore()
    await connect(testDapp(bad.url, { store }), wallet)
    const honest = testDapp(good.url)
    const session = await connect(honest, wallet)
    for (let i = 0; i < 10; i++) await rawSend(store, request('nope', []))
    await honest.start(session.id, hello)
    broken = true
    const began = Date.now()
    const { events } = person(wallet)
    await until('the honest request shows', () => events.some((e) => e.type === 'request'))
    expect(Date.now() - began).toBeLessThan(1000)
  })
})

describe('one bad relay', () => {
  test('cannot make a client read a small answer that unpacks to hundreds of megabytes', async () => {
    const bomb = Bun.gzipSync(new Uint8Array(200_000_000))
    let sent = 0
    const evil = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => {
        sent++
        return new Response(bomb, { headers: { 'content-encoding': 'gzip' } })
      },
    })
    const before = process.memoryUsage().rss
    const client = new RelayClient(`http://127.0.0.1:${evil.port}`)
    expect(await errorCode(client.read([readBoxOf(testMailbox(1))], 'now'))).toBe('RELAY_REFUSED')
    expect(process.memoryUsage().rss - before).toBeLessThan(150_000_000)
    expect(sent).toBe(1)
    await evil.stop(true)
  })
  test('cannot make a client ask again and again without a pause', async () => {
    let reads = 0
    const instant: Fetch = async (_to, init) => {
      if (bodyOf(init).includes('"stream"')) return new Response(new ReadableStream({ start: (c) => c.error(new Error('cut')) }))
      reads++
      return Response.json({ messages: [] })
    }
    const store = memoryStore()
    await connect(testDapp(start().url), testWallet({ store }))
    await testWallet({ store, fetch: instant }).listen({ signal: AbortSignal.timeout(2500), onEvent: () => {} })
    expect(reads).toBeWithin(1, 5)
  })
})

describe('one bad client of the relay', () => {
  test('cannot name a mailbox many times to get its messages many times', async () => {
    const { url } = start()
    const box = readBoxOf(testMailbox(1))
    const response = await fetch(`${url}/v0/read`, { method: 'POST', body: JSON.stringify({ boxes: [box, box], wait: 'now' }) })
    expect(await response.json()).toEqual({ error: 'BAD_REQUEST' })
  })
  test('gets 1 MiB in one answer, and the library asks for the rest', async () => {
    const { url } = start({ limits: FREE })
    const client = new RelayClient(url)
    const boxes = [1, 2, 3].map((n) => testMailbox(n))
    for (const m of boxes) for (let i = 0; i < 3; i++) await client.send(signedSend(m, randomBytes(16), BIG))
    const response = await fetch(`${url}/v0/read`, { method: 'POST', body: JSON.stringify({ boxes: boxes.map((m) => readBoxOf(m)), wait: 'now' }) })
    const text = await response.text()
    expect(text.length).toBeLessThan(2 * 1024 * 1024)
    expect(JSON.parse(text)).toMatchObject({ more: true })
    const all = await client.read(boxes.map((m) => readBoxOf(m)), 'now')
    expect(all.map((m) => m.box)).toEqual([0, 0, 0, 1, 1, 1, 2, 2, 2])
    expect(new Set(all.map((m) => m.id)).size).toBe(9)
    // A stream brings everything too.
    const stop = new AbortController()
    let streamed = 0
    for await (const batch of client.stream(boxes.map((m) => readBoxOf(m)), stop.signal)) {
      streamed += batch.length
      if (streamed === 9) stop.abort()
    }
    expect(streamed).toBe(9)
  })
  test('cannot fill the relay from one address', async () => {
    const clock = testClock()
    const { url } = start({ now: clock.now, limits: { burst: 1e9 } })
    const send = (n: number, body: Uint8Array) => fetch(`${url}/v0/send`, { method: 'POST', body: JSON.stringify(signedSend(testMailbox(n), randomBytes(16), body)) })
    let stored = 0
    while (stored < 100 && (await send(stored, BIG)).ok) stored++
    expect(stored).toBe(16)
    expect((await send(200, BIG)).status).toBe(429)
    // It gets 32 KiB back a minute.
    clock.add(8 * 60_000)
    expect((await send(200, BIG)).status).toBe(200)
    expect((await send(201, BIG)).status).toBe(429)
  })
  test('answers that were read make room for more, however many there were', async () => {
    const { url } = start({ limits: FREE })
    const client = new RelayClient(url)
    const m = testMailbox(1)
    for (let i = 0; i < 100; i++) {
      const message = signedSend(m, randomBytes(16), bytes(4096, 1), 86_400)
      expect(await client.send(message)).toEqual({ duplicate: false })
      await client.ack(readBoxOf(m), [message.id])
    }
  })
})

test('a code that lasts too long is refused: it could be tried against many others', async () => {
  const clock = testClock()
  const pairing = await testDapp(start().url, { now: () => clock.now() + 11 * 60_000 }).pair({ chains: [CHAIN] })
  expect(thrownCode(() => parsePairing(pairing.uri))).toBe('no error')
  expect(await errorCode(testWallet({ now: clock.now }).open(pairing.uri))).toBe('PAIRING_INVALID')
})
