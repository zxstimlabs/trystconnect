import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { fromBase64Url, knownBase64Url, randomBytes, toBase64Url } from '../src/core/bytes'
import { envelope, sendRequest } from '../src/core/channel'
import { pairingKeys } from '../src/core/keys'
import { RelayClient } from '../src/core/relay-client'
import { seal } from '../src/core/seal'
import { describeDapp, memoryStore } from '../src/wallet'
import { errorCode, recordingFetch, SLOW_TEST_MS, testClock, trystError, useRelays } from './helpers'
import { ACCOUNT, CHAIN, connect, digitsOf, hello, OTHER, sent, testDapp, testWallet, until, usePeople } from './peers'

setDefaultTimeout(SLOW_TEST_MS)
const start = useRelays()
const person = usePeople()

describe('pairing', () => {
  test('the wallet sees who asks as a claim, and the dapp gets the account', async () => {
    const dapp = testDapp(start().url)
    const wallet = testWallet()
    const pairing = await dapp.pair({ chains: [1, CHAIN] })
    expect(await dapp.checkPairing(pairing.id)).toBeNull()
    const request = await wallet.open(pairing.uri)
    expect(request.dapp).toEqual({ kind: 'program', name: 'Test CLI' })
    expect(request.chains).toEqual([1, CHAIN])
    expect(describeDapp(request.dapp).status).toBe('Not verified')
    // Someone who shares fewer chains than asked for.
    await wallet.approve(request, { accounts: [ACCOUNT], chains: [CHAIN] })
    const session = await dapp.checkPairing(pairing.id)
    expect(session).toMatchObject({ accounts: [ACCOUNT], chains: [CHAIN], confirmed: false })
    expect(await dapp.sessions()).toHaveLength(1)
    expect((await wallet.sessions())[0]).toMatchObject({ id: session?.id, confirmed: false, digits: null })
    const digits = await digitsOf(wallet, session?.id ?? '')
    expect(digits).toMatch(/^\d{4}$/)
    expect((await wallet.sessions())[0]?.confirmed).toBe(true)
    // However the person spaces them.
    expect((await dapp.confirm(session?.id ?? '', ` ${digits.slice(0, 2)} ${digits.slice(2)}\n`)).confirmed).toBe(true)
  })
  test('a no reaches the dapp, and looks like a yes to the relay', async () => {
    const wire = recordingFetch()
    const dapp = testDapp(start().url)
    const sizes: number[] = []
    for (const yes of [true, false]) {
      const wallet = testWallet({ fetch: wire.fetch })
      const pairing = await dapp.pair({ chains: [CHAIN] })
      const request = await wallet.open(pairing.uri)
      wire.requests.length = 0
      if (yes) await wallet.approve(request, { accounts: [ACCOUNT] })
      else await wallet.reject(request)
      expect(await errorCode(dapp.waitForWallet(pairing.id))).toBe(yes ? 'no error' : 'USER_REJECTED')
      sizes.push(fromBase64Url(sent.parse(JSON.parse(wire.requests[0]?.body ?? '')).body)?.length ?? 0)
    }
    expect(sizes).toEqual([4096, 4096])
  })
  test('a code works once: not for the same wallet, and not for another', async () => {
    const dapp = testDapp(start().url)
    const wallet = testWallet()
    const pairing = await dapp.pair({ chains: [CHAIN] })
    const request = await wallet.open(pairing.uri)
    const late = testWallet()
    const lateRequest = await late.open(pairing.uri)
    await wallet.approve(request, { accounts: [ACCOUNT] })
    expect(await errorCode(wallet.approve(request, { accounts: [ACCOUNT] }))).toBe('PAIRING_USED')
    expect(await errorCode(wallet.open(pairing.uri))).toBe('PAIRING_USED')
    // Someone who scanned it too, and answers second.
    await late.approve(lateRequest, { accounts: [OTHER] })
    expect((await dapp.waitForWallet(pairing.id)).accounts).toEqual([ACCOUNT])
    // And someone who scans it afterwards learns only that it's used.
    expect(await errorCode(testWallet().open(pairing.uri))).toBe('PAIRING_USED')
  })
  test('an expired code is refused on both sides', async () => {
    const clock = testClock()
    const dapp = testDapp(start().url, { now: clock.now })
    const wallet = testWallet({ now: clock.now })
    const pairing = await dapp.pair({ chains: [CHAIN] })
    const request = await wallet.open(pairing.uri)
    clock.add(5 * 60_000 + 1000)
    expect(await errorCode(wallet.open(pairing.uri))).toBe('PAIRING_EXPIRED')
    expect(await errorCode(wallet.approve(request, { accounts: [ACCOUNT] }))).toBe('PAIRING_EXPIRED')
    expect(await errorCode(dapp.waitForWallet(pairing.id))).toBe('PAIRING_EXPIRED')
  })
  test('a cancelled code is refused', async () => {
    const dapp = testDapp(start().url)
    const pairing = await dapp.pair({ chains: [CHAIN] })
    const waiting = errorCode(dapp.waitForWallet(pairing.id))
    await dapp.cancelPairing(pairing.id)
    expect(await errorCode(testWallet().open(pairing.uri))).toBe('PAIRING_NOT_FOUND')
    expect(await waiting).toBe('CANCELLED')
  })
  test('a proposal swapped by someone who saw the code connects nobody', async () => {
    const { url } = start()
    const dapp = testDapp(url)
    const pairing = await dapp.pair({ chains: [CHAIN] })
    const wallet = testWallet()
    const request = await wallet.open(pairing.uri)
    // The code's key opens and seals proposals, so its holder can write one. The answer is bound to the one we got.
    const swapped = { ...request, pairing: { ...request.pairing, proposalBody: request.pairing.proposalBody.replace(/^./, (c) => (c === 'A' ? 'B' : 'A')) } }
    await wallet.approve(swapped, { accounts: [ACCOUNT] })
    expect(await errorCode(dapp.waitForWallet(pairing.id, { timeoutMs: 500 }))).toBe('STILL_WAITING')
  })
  test('nothing the relay or a watcher gets shows the account, the dapp or the code', async () => {
    const wire = recordingFetch()
    const dapp = testDapp(start().url, { fetch: wire.fetch })
    const wallet = testWallet({ fetch: wire.fetch })
    const pairing = await dapp.pair({ chains: [CHAIN] })
    await wallet.approve(await wallet.open(pairing.uri), { accounts: [ACCOUNT] })
    await dapp.waitForWallet(pairing.id)
    const key = new URLSearchParams(pairing.uri.split('?')[1]).get('k')
    const all = wire.requests.map((r) => `${r.url} ${JSON.stringify(r.headers)} ${r.body}`).join('\n')
    for (const secret of [ACCOUNT, ACCOUNT.toLowerCase(), 'Test CLI', key ?? '?']) expect(all).not.toContain(secret)
    // Keys are in bodies, never in URLs or headers, and nothing names the program.
    expect(new Set(wire.requests.map((r) => new URL(r.url).pathname))).toEqual(new Set(['/v0/send', '/v0/read', '/v0/ack']))
    for (const { url, headers } of wire.requests) {
      expect(new URL(url).search).toBe('')
      expect(headers.toJSON()).toEqual({ 'content-type': 'text/plain', 'user-agent': 'tryst' })
    }
  })
  test('the wallet can move the session to another relay', async () => {
    const [first, second] = [start(), start()]
    const dapp = testDapp(first.url)
    const wallet = testWallet()
    const pairing = await dapp.pair({ chains: [CHAIN] })
    await wallet.approve(await wallet.open(pairing.uri), { accounts: [ACCOUNT], relay: second.url })
    const session = await dapp.waitForWallet(pairing.id)
    await dapp.confirm(session.id, await digitsOf(wallet, session.id))
    expect(session.relay).toBe(second.url)
    await first.stop()
    person(wallet, (r) => wallet.approveRequest(r.id, async () => '0xsigned'))
    expect(await dapp.request(session.id, hello)).toBe('0xsigned')
  })
  test('fails at once when there is no relay', async () => {
    const error = await trystError(testDapp('http://127.0.0.1:1').pair({ chains: [CHAIN] }))
    expect([error.code, error.retryable, error.requestId]).toEqual(['RELAY_UNREACHABLE', true, undefined])
  })
})

/** Someone saw the code, on a shared screen, and answers it before its owner does. */
async function race() {
  const { url } = start()
  const dapp = testDapp(url)
  const pairing = await dapp.pair({ chains: [CHAIN] })
  const [thief, owner] = [testWallet(), testWallet()]
  const [theirs, ours] = [await thief.open(pairing.uri), await owner.open(pairing.uri)]
  await thief.approve(theirs, { accounts: [OTHER] })
  await owner.approve(ours, { accounts: [ACCOUNT] })
  return { url, dapp, pairing, thief, owner }
}

describe('two wallets answer one code', () => {
  test('the second hears that it was not connected, and never shows digits', async () => {
    const { dapp, pairing, thief, owner } = await race()
    const { events } = person(owner)
    const session = await dapp.waitForWallet(pairing.id)
    expect(session).toMatchObject({ accounts: [OTHER], confirmed: false })
    await until('the owner hears', () => events.length > 0)
    expect(events).toMatchObject([{ type: 'not-connected', reason: 'another-wallet' }])
    expect(await owner.sessions()).toEqual([])
    // The first has digits, but they're on the wrong person's screen.
    expect(await digitsOf(thief, session.id)).toMatch(/^\d{4}$/)
  })
  test('also when it answers late, after the first has read everything there is', async () => {
    const dapp = testDapp(start().url)
    const pairing = await dapp.pair({ chains: [CHAIN] })
    const [thief, owner] = [testWallet(), testWallet()]
    const [theirs, ours] = [await thief.open(pairing.uri), await owner.open(pairing.uri)]
    const first = person(thief)
    const { events } = person(owner)
    await thief.approve(theirs, { accounts: [OTHER] })
    await dapp.waitForWallet(pairing.id)
    await until('the first is connected', () => first.events.length > 0)
    await Bun.sleep(200)
    await owner.approve(ours, { accounts: [ACCOUNT] })
    await until('the owner hears', () => events.length > 0)
    expect(events).toMatchObject([{ type: 'not-connected', reason: 'another-wallet' }])
  })
  test('the dapp asks the first for nothing until its digits are typed', async () => {
    const { dapp, pairing, thief } = await race()
    const session = await dapp.waitForWallet(pairing.id)
    expect(await errorCode(dapp.request(session.id, hello))).toBe('NOT_CONFIRMED')
    expect(await dapp.requests()).toEqual([])
    // The owner has no digits to type, so they disconnect.
    await dapp.disconnect(session.id)
    expect((await thief.poll()).map((e) => e.type)).toEqual(['connected', 'disconnected'])
  })
  test('whoever holds the code can claim another wallet was taken, but not that theirs was', async () => {
    const { url } = start()
    const dapp = testDapp(url)
    const pairing = await dapp.pair({ chains: [CHAIN] })
    const owner = testWallet()
    await owner.approve(await owner.open(pairing.uri), { accounts: [ACCOUNT] })
    const keys = pairingKeys(knownBase64Url(new URLSearchParams(pairing.uri.split('?')[1]).get('k') ?? ''))
    const forged = seal(keys.proposal.message, { taken: toBase64Url(randomBytes(16)) })
    const notice = forged && sendRequest(toBase64Url(keys.proposal.mailbox), envelope(forged, 0, pairing.expiresAt), Date.now())
    if (!notice) throw new Error('no notice')
    await new RelayClient(url).send(notice)
    // They stop the pairing, which they could anyway. Nobody is connected by it.
    expect(await owner.poll()).toMatchObject([{ type: 'not-connected' }])
  })
  test('a wallet that never hears says so, a minute after the code expired', async () => {
    const clock = testClock()
    const dapp = testDapp(start({ now: clock.now }).url, { now: clock.now })
    const wallet = testWallet({ now: clock.now })
    const pairing = await dapp.pair({ chains: [CHAIN] })
    await wallet.approve(await wallet.open(pairing.uri), { accounts: [ACCOUNT] })
    clock.add(5 * 60_000)
    expect(await wallet.poll()).toEqual([])
    clock.add(61_000)
    expect(await wallet.poll()).toMatchObject([{ type: 'not-connected', reason: 'no-answer' }])
    expect(await wallet.sessions()).toEqual([])
  })
})

describe('the digits', () => {
  test('three wrong tries end the session, on both sides', async () => {
    const dapp = testDapp(start().url)
    const wallet = testWallet()
    const pairing = await dapp.pair({ chains: [CHAIN] })
    await wallet.approve(await wallet.open(pairing.uri), { accounts: [ACCOUNT] })
    const { id } = await dapp.waitForWallet(pairing.id)
    const wrong = (await digitsOf(wallet, id)).replace(/^./, (d) => String((Number(d) + 1) % 10))
    // An empty line isn't a try.
    for (const digits of ['', ' ', wrong, wrong]) expect(await trystError(dapp.confirm(id, digits))).toMatchObject({ code: 'WRONG_CODE', retryable: true })
    expect(await trystError(dapp.confirm(id, wrong))).toMatchObject({ code: 'WRONG_CODE', retryable: false })
    expect(await dapp.sessions()).toEqual([])
    expect(await wallet.poll()).toMatchObject([{ type: 'disconnected' }])
  })
  test('go away in the wallet once the dapp asks for something', async () => {
    const dapp = testDapp(start().url)
    const wallet = testWallet()
    const session = await connect(dapp, wallet)
    expect((await wallet.sessions())[0]?.digits).toMatch(/^\d{4}$/)
    await dapp.start(session.id, hello)
    await wallet.poll()
    expect((await wallet.sessions())[0]?.digits).toBeNull()
  })
  test('come again when the relay lost them', async () => {
    const first = start()
    const dapp = testDapp(first.url)
    const wallet = testWallet()
    const pairing = await dapp.pair({ chains: [CHAIN] })
    await wallet.approve(await wallet.open(pairing.uri), { accounts: [ACCOUNT] })
    const { id } = await dapp.waitForWallet(pairing.id)
    await first.stop()
    start({ port: first.port })
    expect(await digitsOf(wallet, id)).toBe('')
    expect(await errorCode(dapp.confirm(id, ''))).toBe('WRONG_CODE')
    expect((await dapp.confirm(id, await digitsOf(wallet, id))).confirmed).toBe(true)
  })
  test('a swapped code: whoever sits between cannot choose what the wallet shows', async () => {
    // Someone shows the owner their own code, and answers the real one themselves. They know both sessions' keys, and
    // would need both pairs of digits to match. Their value was fixed in their proposal, so a better one isn't taken.
    const { url } = start()
    const store = memoryStore()
    const between = testDapp(url, { store })
    const pairing = await between.pair({ chains: [CHAIN] })
    const owner = testWallet()
    await owner.approve(await owner.open(pairing.uri), { accounts: [ACCOUNT] })
    await store.update((text) => {
      const nonce = /"nonce":"([^"]+)"/.exec(text ?? '')?.[1] ?? '?'
      return { next: text?.replace(nonce, toBase64Url(randomBytes(16))), result: null }
    })
    const { id } = await between.waitForWallet(pairing.id)
    expect(await digitsOf(owner, id)).toBe('')
    expect((await owner.sessions())[0]?.confirmed).toBe(false)
  })
})
