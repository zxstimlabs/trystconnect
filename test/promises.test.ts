import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import type { Fetch } from '../src/core/relay-client'
import { memoryStore } from '../src/core/store'
import type { WaitingRequest } from '../src/wallet'
import { errorCode, SLOW_TEST_MS, testClock, trystError, useRelays } from './helpers'
import { ACCOUNT, CHAIN, connect, hello, OTHER, testDapp, testWallet, until, usePeople } from './peers'

// The promise ETHmetal and every other dapp relies on: a request is done once
// at most, and the dapp only hears "nothing was signed" when that's certain.
// Otherwise the error has the request's id, or says OUTCOME_UNKNOWN.

setDefaultTimeout(SLOW_TEST_MS)
const start = useRelays()
const person = usePeople()

const transfer = { chain: CHAIN, method: 'eth_sendTransaction', params: [{ from: ACCOUNT, to: OTHER, value: '0x1' }] }
const DAY = 86_400_000

describe('when something may have been sent, the dapp is never told it was not', () => {
  for (const [status, error] of [[429, 'RATE_LIMITED'], [409, 'MAILBOX_FULL'], [400, 'BAD_REQUEST']] as const) {
    test(`a relay passes a request on, and says ${error}`, async () => {
      const { url } = start()
      let lying = false
      const liar: Fetch = async (to, init) => {
        const response = await fetch(to, init)
        return lying && to.endsWith('/send') ? Response.json({ error }, { status }) : response
      }
      const dapp = testDapp(url, { fetch: liar })
      const wallet = testWallet()
      const session = await connect(dapp, wallet)
      lying = true
      const failure = await trystError(dapp.request(session.id, transfer))
      expect(failure.requestId).toBeString()
      lying = false
      await wallet.poll()
      await wallet.approveRequest(failure.requestId ?? '', async () => '0xhash')
      expect(await dapp.check(failure.requestId ?? '')).toEqual({ state: 'answered', result: '0xhash' })
    })
  }
  test('one command cannot connect while another posts the same request', async () => {
    const { url } = start()
    const store = memoryStore()
    let offline = false
    const failing: Fetch = async (to, init) => {
      if (offline) throw Object.assign(new Error('refused'), { code: 'ConnectionRefused' })
      return fetch(to, init)
    }
    const wallet = testWallet()
    const session = await connect(testDapp(url, { store, fetch: failing }), wallet)
    offline = true
    const starting = trystError(testDapp(url, { store, fetch: failing }).start(session.id, transfer))
    const other = testDapp(url, { store })
    await until('it is stored', async () => (await other.requests()).length === 1)
    const [open] = await other.requests()
    await other.check(open?.id ?? '')
    expect((await starting).requestId).toBe(open?.id ?? '')
    expect(await other.requests()).toHaveLength(1)
  })
  test('the wallet disconnects while it is sending', async () => {
    const dapp = testDapp(start().url)
    const wallet = testWallet()
    const session = await connect(dapp, wallet)
    const sent: string[] = []
    person(wallet, (r) =>
      wallet.approveRequest(r.id, async () => {
        await wallet.disconnect(session.id)
        sent.push(r.id)
        return '0xhash'
      }),
    )
    const error = await trystError(dapp.request(session.id, transfer))
    await until('it was sent', () => sent.length === 1)
    expect(error).toMatchObject({ code: 'OUTCOME_UNKNOWN', requestId: sent[0] })
  })
  test('the relay was down when the wallet answered, and the person disconnects later: the dapp gets the hash first', async () => {
    const first = start()
    const dapp = testDapp(first.url)
    const wallet = testWallet()
    const session = await connect(dapp, wallet)
    const { id } = await dapp.start(session.id, transfer)
    await wallet.poll()
    await first.stop()
    await wallet.approveRequest(id, async () => '0xhash')
    start({ port: first.port })
    expect(await wallet.disconnect(session.id)).toEqual({ dappTold: true })
    expect(await dapp.check(id)).toEqual({ state: 'answered', result: '0xhash' })
    expect(await dapp.sessions()).toEqual([])
  })
  test('the relay holds the answer back and passes on the disconnect', async () => {
    const { url } = start()
    let drop = false
    const dropping: Fetch = (to, init) => {
      if (!drop || !to.endsWith('/send')) return fetch(to, init)
      drop = false
      return Promise.resolve(Response.json({ duplicate: false }))
    }
    const dapp = testDapp(url)
    const wallet = testWallet({ fetch: dropping })
    const session = await connect(dapp, wallet)
    const { id } = await dapp.start(session.id, transfer)
    await wallet.poll()
    drop = true
    await wallet.approveRequest(id, async () => '0xhash')
    await wallet.disconnect(session.id)
    expect(await trystError(dapp.check(id))).toMatchObject({ code: 'OUTCOME_UNKNOWN', requestId: id })
  })
  test('the session runs out before the dapp fetches the answer', async () => {
    const clock = testClock()
    const dapp = testDapp(start({ now: clock.now }).url, { now: clock.now })
    const wallet = testWallet({ now: clock.now })
    const session = await connect(dapp, wallet)
    clock.add(7 * DAY - 60_000)
    const { id } = await dapp.start(session.id, transfer)
    await wallet.poll()
    await wallet.approveRequest(id, async () => '0xhash')
    clock.add(2 * 60_000)
    expect(await trystError(dapp.check(id))).toMatchObject({ code: 'OUTCOME_UNKNOWN', requestId: id })
  })
})

describe('in the wallet', () => {
  test('a no that comes after the yes is refused, and the dapp gets the hash', async () => {
    const dapp = testDapp(start().url)
    const wallet = testWallet()
    const session = await connect(dapp, wallet)
    let late = ''
    const tapTwice = async (r: WaitingRequest) => {
      await wallet.approveRequest(r.id, async () => {
        late = await errorCode(wallet.rejectRequest(r.id))
        return '0xhash'
      })
    }
    person(wallet, tapTwice)
    expect(await dapp.request(session.id, transfer)).toBe('0xhash')
    expect(late).toBe('NOT_FOUND')
  })
  test('if the hash cannot be stored, the dapp hears "unknown", not "failed"', async () => {
    const store = memoryStore()
    let broken = false
    const dapp = testDapp(start().url)
    const wallet = testWallet({
      store: {
        update(change) {
          if (broken) throw new Error('the disk is full')
          return store.update(change)
        },
      },
    })
    const session = await connect(dapp, wallet)
    const { id } = await dapp.start(session.id, transfer)
    await wallet.poll()
    const approving = wallet.approveRequest(id, async () => {
      broken = true
      return '0xhash'
    })
    expect(await errorCode(approving)).toContain('the disk is full')
    broken = false
    await wallet.poll()
    expect(await errorCode(dapp.check(id))).toBe('OUTCOME_UNKNOWN')
  })
  test('a change of account made while the relay is down reaches the dapp later', async () => {
    const first = start()
    const dapp = testDapp(first.url)
    const wallet = testWallet()
    const session = await connect(dapp, wallet)
    await first.stop()
    await wallet.shareAccounts(session.id, [OTHER])
    start({ port: first.port })
    await wallet.poll()
    expect((await dapp.refresh(session.id)).accounts).toEqual([OTHER])
  })
  test('a prompt goes away before the dapp hears that its request was cancelled', async () => {
    const dapp = testDapp(start().url)
    const wallet = testWallet()
    const session = await connect(dapp, wallet)
    const { events } = person(wallet)
    const { id } = await dapp.start(session.id, hello)
    await until('the wallet asks', () => events.length === 1)
    expect(await dapp.cancel(id)).toEqual({ state: 'cancelled' })
    expect(events.at(-1)).toEqual({ type: 'withdrawn', requestId: id, reason: 'cancelled' })
  })
})
