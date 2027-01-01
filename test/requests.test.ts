import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { fromBase64Url } from '../src/core/bytes'
import { memoryStore } from '../src/core/store'
import { StepError, TrystError } from '../src/dapp'
import { errorCode, recordingFetch, SLOW_TEST_MS, testClock, trystError, useRelays } from './helpers'
import { ACCOUNT, CHAIN, connect, hello, OTHER, sent, testDapp, testWallet, usePeople } from './peers'

setDefaultTimeout(SLOW_TEST_MS)
const start = useRelays()
const person = usePeople()
const transfer = { from: ACCOUNT, to: OTHER, value: '0x1' }

describe('requests', () => {
  test('approved, rejected, and failed after approval', async () => {
    const dapp = testDapp(start().url)
    const wallet = testWallet()
    const session = await connect(dapp, wallet)
    let turn = 0
    person(wallet, async (r) => {
      turn++
      if (turn === 1) return wallet.approveRequest(r.id, async () => '0xsigned')
      if (turn === 2) return wallet.rejectRequest(r.id)
      return wallet.approveRequest(r.id, () => Promise.reject(new Error('http://secret-rpc.example said no')))
    })
    expect(await dapp.request(session.id, hello)).toBe('0xsigned')
    expect(await errorCode(dapp.request(session.id, hello))).toBe('USER_REJECTED')
    const failed = await trystError(dapp.request(session.id, hello))
    expect(failed.code).toBe('WALLET_ERROR')
    // A wallet's own error may name its RPC: it doesn't leave the wallet.
    expect(failed.message).not.toContain('secret-rpc')
  })
  test('a send that fails without saying why may be out, so the dapp hears that', async () => {
    const dapp = testDapp(start().url)
    const wallet = testWallet()
    const session = await connect(dapp, wallet)
    const errors = [new Error('timed out at http://secret-rpc.example'), new TrystError('WALLET_ERROR', 'Not enough ETH')]
    person(wallet, (r) => wallet.approveRequest(r.id, () => Promise.reject(errors.shift() ?? new Error('no more'))))
    const send = () => trystError(dapp.request(session.id, { chain: CHAIN, method: 'eth_sendTransaction', params: [transfer] }))
    const unknown = await send()
    expect(unknown.code).toBe('OUTCOME_UNKNOWN')
    expect(unknown.message).not.toContain('secret-rpc')
    expect(await send()).toMatchObject({ code: 'WALLET_ERROR', message: 'Not enough ETH' })
  })
  test('a note stays here, and the answer is kept with it', async () => {
    const dapp = testDapp(start().url)
    const wallet = testWallet()
    const session = await connect(dapp, wallet)
    const { id } = await dapp.start(session.id, hello, { note: 'Sign in to Example' })
    expect(await dapp.requests()).toMatchObject([{ id, note: 'Sign in to Example', state: 'waiting', answer: null }])
    await wallet.poll()
    expect(JSON.stringify(await wallet.requests())).not.toContain('Sign in to Example')
    await wallet.rejectRequest(id)
    expect(await errorCode(dapp.check(id))).toBe('USER_REJECTED')
    expect(await dapp.requests()).toMatchObject([{ id, state: 'answered', answer: { code: 'USER_REJECTED' } }])
  })
  test('one the session does not cover is refused before it is sent, and by the wallet too', async () => {
    const wire = recordingFetch()
    const store = memoryStore()
    const dapp = testDapp(start().url, { fetch: wire.fetch, store })
    const wallet = testWallet()
    const session = await connect(dapp, wallet)
    wire.requests.length = 0
    expect(await errorCode(dapp.request(session.id, { ...hello, chain: 1 }))).toBe('WRONG_CHAIN')
    expect(await errorCode(dapp.request(session.id, { ...hello, params: ['0x', OTHER] }))).toBe('WRONG_ACCOUNT')
    expect(await errorCode(dapp.request(session.id, { ...hello, method: 'eth_sign' }))).toBe('UNSUPPORTED_METHOD')
    expect(wire.requests).toHaveLength(0)
    // A dapp that lies to itself about what the session covers.
    await store.update((document) => ({ next: document?.replaceAll(ACCOUNT, OTHER), result: null }))
    const { asked } = person(wallet)
    expect(await errorCode(dapp.request(session.id, { ...hello, params: ['0x', OTHER] }))).toBe('WRONG_ACCOUNT')
    expect(asked).toHaveLength(0)
  })
  test('an expired one is never signed, and the dapp is told', async () => {
    const clock = testClock()
    const dapp = testDapp(start().url, { now: clock.now })
    const wallet = testWallet({ now: clock.now })
    const session = await connect(dapp, wallet)
    const { id } = await dapp.start(session.id, hello)
    const [event] = await wallet.poll().then((events) => events.filter((e) => e.type === 'request'))
    expect(event?.type).toBe('request')
    clock.add(5 * 60_000 + 1000)
    expect(await errorCode(wallet.approveRequest(id, async () => '0xsigned'))).toBe('REQUEST_EXPIRED')
    expect(await wallet.poll()).toEqual([{ type: 'withdrawn', requestId: id, reason: 'expired' }])
    // Confirmed by the wallet, so there's no requestId: it's safe to ask again.
    const error = await trystError(dapp.check(id))
    expect([error.code, error.requestId]).toEqual(['REQUEST_EXPIRED', undefined])
  })
  test('with no word from the wallet, an expiry says the outcome is not certain', async () => {
    const clock = testClock()
    const dapp = testDapp(start().url, { now: clock.now })
    const session = await connect(dapp, testWallet({ now: clock.now }))
    const { id } = await dapp.start(session.id, hello)
    clock.add(5 * 60_000 + 20_000)
    expect(await dapp.check(id)).toEqual({ state: 'expired' })
    expect((await trystError(dapp.wait(id))).requestId).toBe(id)
  })
  test('a wait can end while the request stays open, and another process picks up the answer', async () => {
    const { url } = start()
    const store = memoryStore()
    const wallet = testWallet()
    const session = await connect(testDapp(url, { store }), wallet)
    const error = await trystError(testDapp(url, { store }).request(session.id, hello, { timeoutMs: 100 }))
    expect(error.code).toBe('STILL_WAITING')
    const id = error.requestId ?? ''
    await wallet.poll()
    expect(await testDapp(url, { store }).check(id)).toEqual({ state: 'waiting' })
    await wallet.approveRequest(id, async () => '0xsigned')
    expect(await testDapp(url, { store }).check(id)).toEqual({ state: 'answered', result: '0xsigned' })
  })
  test('two commands wait on one session at once, and each gets its own answer', async () => {
    const { url } = start()
    const store = memoryStore()
    const wallet = testWallet()
    const session = await connect(testDapp(url, { store }), wallet)
    person(wallet, async (r) => {
      // Answered in turn, the second one first.
      const text = r.request.method === 'personal_sign' ? r.request.params[0] : ''
      if (text === '0x01') await Bun.sleep(400)
      return wallet.approveRequest(r.id, async () => `signed ${text}`)
    })
    const ask = (text: string) => testDapp(url, { store }).request(session.id, { ...hello, params: [text, ACCOUNT] })
    expect(await Promise.all([ask('0x01'), ask('0x02')])).toEqual(['signed 0x01', 'signed 0x02'])
  })
  test('an answer has its request’s size, whatever it says', async () => {
    const wire = recordingFetch()
    const dapp = testDapp(start().url)
    const wallet = testWallet({ fetch: wire.fetch })
    const session = await connect(dapp, wallet)
    person(wallet, (r) => wallet.approveRequest(r.id, async () => '0xsigned'))
    wire.requests.length = 0
    await dapp.request(session.id, { ...hello, params: [`0x${'00'.repeat(5000)}`, ACCOUNT] })
    const answer = wire.requests.findLast((r) => r.url.endsWith('/send'))
    expect(fromBase64Url(sent.parse(JSON.parse(answer?.body ?? '')).body)?.length).toBe(16384)
  })
  test('a chain outside the session joins it when the person agrees', async () => {
    const dapp = testDapp(start().url)
    const wallet = testWallet()
    const session = await connect(dapp, wallet)
    person(wallet, (r) => wallet.approveRequest(r.id, async () => null))
    expect(await dapp.request(session.id, { chain: CHAIN, method: 'wallet_switchEthereumChain', params: [{ chainId: '0x1' }] })).toBeNull()
    expect((await dapp.sessions())[0]?.chains).toEqual([CHAIN, 1])
    expect((await wallet.sessions())[0]?.chains).toEqual([CHAIN, 1])
  })
})

describe('several steps', () => {
  test('each is asked for once the one before is mined', async () => {
    const dapp = testDapp(start().url)
    const wallet = testWallet()
    const session = await connect(dapp, wallet)
    const log: string[] = []
    person(wallet, (r) => {
      const step = r.request.method === 'eth_sendTransaction' ? Number(r.request.params[0].value) : 0
      log.push(`asked ${step}`)
      return wallet.approveRequest(r.id, async () => `0xhash${step}`)
    })
    const mined = async (hash: string) => {
      await Bun.sleep(200)
      log.push(`mined ${hash}`)
    }
    const steps = [1, 2].map((n) => ({ transaction: { ...transfer, value: `0x${n}` } }))
    expect(await dapp.sendSteps(session.id, { chain: CHAIN, steps, mined })).toEqual(['0xhash1', '0xhash2'])
    expect(log).toEqual(['asked 1', 'mined 0xhash1', 'asked 2', 'mined 0xhash2'])
  })
  test('one that fails stops the rest, and the error says how far it got', async () => {
    const dapp = testDapp(start().url)
    const wallet = testWallet()
    const session = await connect(dapp, wallet)
    const { asked } = person(wallet, (r) => wallet.approveRequest(r.id, async () => '0xhash1'))
    const steps = [{ transaction: transfer }, { transaction: transfer }]
    const error = await trystError(dapp.sendSteps(session.id, { chain: CHAIN, steps, mined: () => Promise.reject(new Error('reverted')) }))
    expect(error).toBeInstanceOf(StepError)
    expect(error).toMatchObject({ code: 'STEP_FAILED', step: 1, hashes: ['0xhash1'], message: 'reverted' })
    expect(asked).toHaveLength(1)
  })
})
