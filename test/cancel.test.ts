import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import type { Fetch } from '../src/core/relay-client'
import { errorCode, SLOW_TEST_MS, trystError, useRelays } from './helpers'
import { connect, hello, testDapp, testWallet, until, usePeople } from './peers'

setDefaultTimeout(SLOW_TEST_MS)
const start = useRelays()
const person = usePeople()

describe('cancelling', () => {
  test('cancelled before the person answers: nothing is signed', async () => {
    const dapp = testDapp(start().url)
    const wallet = testWallet()
    const session = await connect(dapp, wallet)
    const { events, asked } = person(wallet)
    const stop = new AbortController()
    const asking = errorCode(dapp.request(session.id, hello, { signal: stop.signal }))
    await until('the wallet asks', () => asked.length === 1)
    stop.abort()
    expect(await asking).toBe('CANCELLED')
    expect(events.at(-1)).toEqual({ type: 'withdrawn', requestId: asked[0]?.id ?? '', reason: 'cancelled' })
    expect(await errorCode(wallet.approveRequest(asked[0]?.id ?? '', async () => '0xsigned'))).toBe('CANCELLED')
  })
  test('cancelled too late: the dapp gets the result after all', async () => {
    const dapp = testDapp(start().url)
    const wallet = testWallet()
    const session = await connect(dapp, wallet)
    const stop = new AbortController()
    person(wallet, (r) =>
      wallet.approveRequest(r.id, async () => {
        stop.abort()
        await Bun.sleep(500)
        return '0xhash'
      }),
    )
    expect(await dapp.request(session.id, hello, { signal: stop.signal })).toBe('0xhash')
  })
  test('cancelled with the wallet away: the outcome is unknown, and the error says which request', async () => {
    const dapp = testDapp(start().url)
    const session = await connect(dapp, testWallet())
    const { id } = await dapp.start(session.id, hello)
    expect((await dapp.cancel(id)).state).toBe('unknown')
    const error = await trystError(dapp.wait(id, { signal: AbortSignal.abort() }))
    expect([error.code, error.requestId]).toEqual(['STILL_WAITING', id])
  })
  test('a cancel that overtakes its request still stops it', async () => {
    const { url } = start()
    const held: (() => Promise<Response>)[] = []
    let hold = false
    const slow: Fetch = (to, init) => {
      if (!hold || !to.endsWith('/send')) return fetch(to, init)
      hold = false
      const later = Promise.withResolvers<Response>()
      held.push(async () => {
        const response = await fetch(to, { ...init, signal: null })
        later.resolve(response)
        return response
      })
      return later.promise
    }
    const dapp = testDapp(url, { fetch: slow })
    const wallet = testWallet()
    const session = await connect(dapp, wallet)
    const { asked } = person(wallet)
    hold = true
    const starting = dapp.start(session.id, hello)
    await until('the request is held back', () => held.length === 1)
    const [open] = await dapp.requests()
    expect((await dapp.cancel(open?.id ?? '')).state).toBe('cancelled')
    await held[0]?.()
    await starting
    await Bun.sleep(300)
    expect(asked).toHaveLength(0)
  })
})
