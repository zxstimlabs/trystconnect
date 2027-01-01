import { describe, expect, test } from 'bun:test'
import { fromBase64Url, randomBytes, toBase64Url } from '../src/core/bytes'
import { envelope, newSession, type SessionState, take, write } from '../src/core/channel'
import { BODY_SIZES, DAY } from '../src/core/constants'
import { type KeyPair, newKeyPair, pairingKeys, sessionKeys, transcript } from '../src/core/keys'
import { checkSend, mailbox, periodAt, periodsToRead, signSend, topicOf } from '../src/core/mailbox'
import { checkRequest } from '../src/core/methods'
import { open, seal } from '../src/core/seal'
import { pairingCode, pairingLink, pairingUri, parsePairing, relayUrl } from '../src/core/uri'
import type { Delivered } from '../src/core/wire'
import { bytes, thrownCode } from './helpers'

const NOW = Date.UTC(2027, 0, 1, 12)
const ACCOUNT = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266'

/** Both ends of a session, as after a pairing. */
function sessionPair(now = NOW): { dapp: SessionState; wallet: SessionState } {
  const dapp = newKeyPair()
  const wallet = newKeyPair()
  const hash = transcript({ code: 'code', proposalId: bytes(16, 1), proposalBody: bytes(4096, 2), walletPublic: wallet.public })
  const about = { relay: 'http://127.0.0.1:1', accounts: [ACCOUNT], chains: [1], createdAt: now, expiresAt: now + DAY }
  const side = (mine: KeyPair, theirs: KeyPair) => sessionKeys(mine.secret, theirs.public, hash)
  return { dapp: newSession('dapp', side(dapp, wallet), about), wallet: newSession('wallet', side(wallet, dapp), about) }
}

let cursor = 0
const delivered = (e: { id: string; body: string }): Delivered => ({ box: 0, id: e.id, body: e.body, cursor: `log.${++cursor}` })
const today = () => periodAt(NOW)

describe('base64url', () => {
  test('reads back what it wrote, at every length', () => {
    for (let n = 0; n < 70; n++) {
      const value = randomBytes(n)
      expect(fromBase64Url(toBase64Url(value))).toEqual(value)
    }
  })
  test('one text per value: padding, other alphabets and loose trailing bits are refused', () => {
    for (const text of ['AA==', 'A+/A', 'AB', 'A', 'A A', 'AAAA\n']) expect(fromBase64Url(text)).toBeNull()
  })
})

describe('the pairing code', () => {
  const dappPublic = bytes(32, 7)
  const code = pairingCode({ dappPublic, expiresAt: NOW, relay: 'https://relay.example' })

  test('comes back as it went in, from a URI and from a link', () => {
    for (const text of [pairingUri(code), `  TRYST:${code}\n`, pairingLink('https://wallet.example/connect', code)]) {
      expect(parsePairing(text)).toEqual({ dappPublic, expiresAt: NOW, relay: 'https://relay.example', code })
    }
  })
  test("a link keeps it after the #, which browsers don't send", () => {
    expect(new URL(pairingLink('https://wallet.example/connect', code)).search).toBe('')
  })
  test('fits a small QR code: under 107 characters with a short relay name', () => {
    expect(pairingUri(code).length).toBeLessThan(107)
  })
  test('a relay with a port, a path or an ampersand survives', () => {
    for (const relay of ['http://127.0.0.1:8787', 'https://relay.example:444/a/b', 'https://relay.example/a&k=b']) {
      expect(parsePairing(pairingUri(pairingCode({ dappPublic, expiresAt: NOW, relay }))).relay).toBe(relay)
    }
  })
  test('refuses what it cannot be sure about', () => {
    const uri = pairingUri(code)
    const bad = ['', 'wc:abc', 'tryst:', uri.replace('0?', '1?'), uri.replace('k=', 'q='), `${uri}&k=${toBase64Url(dappPublic)}`, uri.replace(/x=\d+/, 'x=soon'), uri.replace('relay.example', 'http://relay.example'), uri.slice(0, 30), `${uri}${'a'.repeat(2000)}`]
    for (const text of bad) expect(`${text.slice(0, 40)} ${thrownCode(() => parsePairing(text))}`).toBe(`${text.slice(0, 40)} PAIRING_INVALID`)
  })
  test('relays are https, or http on this computer only', () => {
    expect(relayUrl('http://localhost:8787/')).toBe('http://localhost:8787')
    for (const bad of ['http://relay.example', 'http://127.0.0.1.example', 'ftp://relay.example', 'https://a:b@relay.example', 'https://relay.example?x', 'relay']) expect(relayUrl(bad)).toBeNull()
  })
})

describe('sealing', () => {
  const key = bytes(32, 3)

  test('opens with its key and id, and with nothing else', () => {
    const sealed = seal(key, { hello: 'wallet' })!
    expect(open(key, sealed)).toEqual({ hello: 'wallet' })
    expect(open(bytes(32, 4), sealed)).toBeNull()
    expect(open(key, { ...sealed, id: randomBytes(16) })).toBeNull()
  })
  test('one changed bit anywhere, and it does not open', () => {
    const sealed = seal(key, { a: 1 })!
    for (const at of [0, 1, 100, 4000, 4079, 4080, 4095]) {
      const body = sealed.body.slice()
      body[at] = (body[at] ?? 0) ^ 1
      expect(open(key, { id: sealed.id, body })).toBeNull()
    }
    expect(open(key, { id: sealed.id, body: sealed.body.slice(0, 4095) })).toBeNull()
  })
  test('sizes say nothing within a bucket, and an answer takes its request’s size', () => {
    expect(seal(key, '')!.body.length).toBe(4096)
    expect(seal(key, 'x'.repeat(4000))!.body.length).toBe(4096)
    expect(seal(key, 'x'.repeat(5000))!.body.length).toBe(16384)
    expect(seal(key, 'no', { size: 65536 })!.body.length).toBe(65536)
    expect(seal(key, 'x'.repeat(BODY_SIZES[3]))).toBeNull()
  })
  test('the largest text that fits a size fits it exactly', () => {
    const fits = 4096 - 16 - 4 - 2
    expect(seal(key, 'x'.repeat(fits))!.body.length).toBe(4096)
    expect(seal(key, 'x'.repeat(fits + 1))!.body.length).toBe(16384)
  })
  test('every message gets a new id', () => {
    const ids = new Set(Array.from({ length: 100 }, () => toBase64Url(seal(key, 1)!.id)))
    expect(ids.size).toBe(100)
  })
})

describe('the key exchange', () => {
  const dapp = newKeyPair()
  const wallet = newKeyPair()
  const input = { code: 'code', proposalId: bytes(16, 1), proposalBody: bytes(4096, 2), walletPublic: wallet.public }

  test('both sides get the same keys', () => {
    const hash = transcript(input)
    expect(sessionKeys(dapp.secret, wallet.public, hash)).toEqual(sessionKeys(wallet.secret, dapp.public, hash))
  })
  test('every key is different, across jobs and directions', () => {
    const k = sessionKeys(dapp.secret, wallet.public, transcript(input))
    const p = pairingKeys(dapp.public)
    const all = [k.answer, k.toDapp.message, k.toDapp.mailbox, k.toWallet.message, k.toWallet.mailbox, p.answerMailbox, p.proposal.mailbox, p.proposal.message, dapp.public]
    expect(new Set(all.map(toBase64Url)).size).toBe(all.length)
  })
  test('a changed code, proposal or wallet key gives other keys', () => {
    const base = toBase64Url(transcript(input))
    for (const change of [{ code: 'other' }, { proposalId: bytes(16, 9) }, { proposalBody: bytes(4096, 9) }, { walletPublic: dapp.public }]) {
      expect(toBase64Url(transcript({ ...input, ...change }))).not.toBe(base)
    }
  })
  test('moving bytes between the parts changes the transcript', () => {
    expect(transcript({ ...input, code: 'co', proposalId: bytes(16, 1) })).not.toEqual(transcript({ ...input, code: 'c', proposalId: bytes(16, 1) }))
  })
  test('a public key that forces a known secret is refused', () => {
    const one = new Uint8Array(32)
    one[0] = 1
    for (const weak of [new Uint8Array(32), one]) expect(() => sessionKeys(dapp.secret, weak, transcript(input))).toThrow()
  })
})

describe('mailboxes', () => {
  const m = mailbox(bytes(32, 5), 1)

  test("the relay's hash of what a reader shows, and of what a sender shows, is the topic", () => {
    const id = randomBytes(16)
    const body = bytes(4096, 0)
    const signature = signSend(m.write, id, 60, body)
    const sent = { readHash: m.write.readHash, writePublic: m.write.writePublic, id, ttlSeconds: 60, body, signature }
    expect(checkSend(sent)).toEqual(m.topic)
    expect(topicOf(m.write.readHash, m.read.writePublic)).toEqual(m.topic)
    // A signature is for one id, lifetime, body and mailbox.
    expect(checkSend({ ...sent, id: randomBytes(16) })).toBeNull()
    expect(checkSend({ ...sent, ttlSeconds: 61 })).toBeNull()
    expect(checkSend({ ...sent, body: bytes(4096, 1) })).toBeNull()
    expect(checkSend({ ...sent, readHash: bytes(32, 0) })).toBeNull()
    // Someone else's key makes another topic, not this one.
    const other = mailbox(bytes(32, 6), 1)
    expect(checkSend({ ...sent, writePublic: other.write.writePublic })).toBeNull()
  })
  test('topics change with the period', () => {
    expect(mailbox(bytes(32, 5), 2).topic).not.toEqual(m.topic)
  })
  test('reads yesterday’s and today’s mailboxes, and tomorrow’s near midnight', () => {
    const old = NOW - 5 * DAY
    const midnight = Date.UTC(2027, 0, 2)
    const p = periodAt(NOW)
    expect(periodsToRead(NOW, old)).toEqual([p - 1, p])
    expect(periodsToRead(midnight - 60_000, old)).toEqual([p - 1, p, p + 1])
    expect(periodsToRead(midnight, old)).toEqual([p, p + 1])
    // A session has no mailbox from before it began.
    expect(periodsToRead(NOW, NOW - 60_000)).toEqual([p])
    expect(periodsToRead(midnight + 60_000, midnight)).toEqual([p, p + 1])
  })
})

const READY = { type: 'ready', check: toBase64Url(new Uint8Array(16)) } as const

describe('session messages, against a relay that lies', () => {
  test('arrive once, in the order they were written, whatever order they come in', () => {
    const { dapp, wallet } = sessionPair()
    const sent = [1, 2, 3].map(() => write(dapp, READY, { now: NOW }))
    const { fresh } = take(wallet, sent.toReversed().map(delivered), today, NOW)
    expect(fresh.map((m) => m.message.n)).toEqual([0, 1, 2])
  })
  test('a replay is reported as a repeat, never as new, also after a restart', () => {
    const { dapp, wallet } = sessionPair()
    const sent = write(dapp, READY, { now: NOW })
    expect(take(wallet, [delivered(sent), delivered(sent)], today, NOW).fresh).toHaveLength(1)
    const restarted: SessionState = structuredClone(wallet)
    const again = take(restarted, [delivered(sent)], today, NOW + 1000)
    expect(again.fresh).toHaveLength(0)
    expect(again.repeated).toEqual(new Set([sent.id]))
  })
  test('a replay after the expiry is ignored, and the id is forgotten', () => {
    const { dapp, wallet } = sessionPair()
    const sent = write(dapp, READY, { now: NOW, lifetime: 60_000 })
    take(wallet, [delivered(sent)], today, NOW)
    const late = take(wallet, [delivered(sent)], today, NOW + 60_000)
    expect(late.fresh).toHaveLength(0)
    expect(wallet.seen).toEqual({})
  })
  test('sent back to its sender, it does not open', () => {
    const { dapp } = sessionPair()
    const sent = write(dapp, READY, { now: NOW })
    const { fresh, repeated } = take(dapp, [delivered(sent)], today, NOW)
    expect([fresh.length, repeated.size]).toEqual([0, 0])
  })
  test('moved to another session, it does not open', () => {
    const sent = write(sessionPair().dapp, READY, { now: NOW })
    expect(take(sessionPair().wallet, [delivered(sent)], today, NOW).fresh).toHaveLength(0)
  })
  test('two bodies swapped between their ids: neither opens', () => {
    const { dapp, wallet } = sessionPair()
    const a = write(dapp, READY, { now: NOW })
    const b = write(dapp, { type: 'disconnect' }, { now: NOW })
    const swapped = [{ id: a.id, body: b.body }, { id: b.id, body: a.body }]
    expect(take(wallet, swapped.map(delivered), today, NOW).fresh).toHaveLength(0)
    // The real ones still count when they come.
    expect(take(wallet, [a, b].map(delivered), today, NOW).fresh).toHaveLength(2)
  })
  test('junk is skipped, and what follows it still arrives', () => {
    const { dapp, wallet } = sessionPair()
    const junk = envelope({ id: randomBytes(16), body: randomBytes(4096) }, today(), NOW)
    const sent = write(dapp, READY, { now: NOW })
    expect(take(wallet, [junk, sent].map(delivered), today, NOW).fresh).toHaveLength(1)
  })
})

describe('requests are checked against the session', () => {
  const session = { accounts: [ACCOUNT], chains: [1] }
  const send = (tx: Record<string, unknown>) => [{ from: ACCOUNT, to: ACCOUNT, ...tx }]
  const typed = (domain: Record<string, unknown>) => [ACCOUNT, JSON.stringify({ types: { A: [] }, primaryType: 'A', domain, message: {} })]
  const cases: [name: string, chain: number, method: string, params: unknown[], code: string][] = [
    ['a message', 1, 'personal_sign', ['0x6869', ACCOUNT.toLowerCase()], 'no error'],
    ['a transaction', 1, 'eth_sendTransaction', send({ value: '0x1' }), 'no error'],
    ['typed data for this chain', 1, 'eth_signTypedData_v4', typed({ chainId: 1 }), 'no error'],
    ['typed data for another chain', 1, 'eth_signTypedData_v4', typed({ chainId: '8453' }), 'WRONG_CHAIN'],
    ['typed data that is not JSON', 1, 'eth_signTypedData_v4', [ACCOUNT, '{'], 'INVALID_PARAMS'],
    ['a message in text, not hex', 1, 'personal_sign', ['hi', ACCOUNT], 'INVALID_PARAMS'],
    ['another account', 1, 'personal_sign', ['0x', `0x${'1'.repeat(40)}`], 'WRONG_ACCOUNT'],
    ['another chain', 8453, 'personal_sign', ['0x', ACCOUNT], 'WRONG_CHAIN'],
    ['a transaction that names another chain', 1, 'eth_sendTransaction', send({ chainId: '0x2105' }), 'WRONG_CHAIN'],
    ['a field that could change its meaning', 1, 'eth_sendTransaction', send({ authorizationList: [] }), 'INVALID_PARAMS'],
    ['no recipient and no code', 1, 'eth_sendTransaction', [{ from: ACCOUNT }], 'INVALID_PARAMS'],
    ['a chain outside the six', 1, 'wallet_switchEthereumChain', [{ chainId: '0x89' }], 'WRONG_CHAIN'],
    ['a dropped method', 1, 'eth_sign', [ACCOUNT, '0x'], 'UNSUPPORTED_METHOD'],
    ['a read-only method', 1, 'eth_getBalance', [ACCOUNT], 'UNSUPPORTED_METHOD'],
  ]
  test.each(cases)('%s', (_name, chain, method, params, code) => {
    expect(thrownCode(() => checkRequest(session, chain, method, params))).toBe(code)
  })
})
