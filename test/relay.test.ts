import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from '../src/core/bytes'
import { RelayClient } from '../src/core/relay-client'
import type { Delivered } from '../src/core/wire'
import type { RelayOptions } from '../src/relay'
import { bytes, errorCode, flipped, readBoxOf, signedSend, SLOW_TEST_MS, testClock, testMailbox, useRelays } from './helpers'

const startAny = useRelays()
const BODY = bytes(4096, 9)
const post = (url: string, path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${url}/v0/${path}`, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers })
const refusal = async (response: Promise<Response>) => {
  const r = await response
  return `${r.status} ${await r.text()}`
}

describe.each(['in memory', 'in a file'])('mailboxes %s', (where) => {
  const dir = mkdtempSync(join(tmpdir(), 'tryst-relay-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  let files = 0
  /** A relay that keeps its mailboxes there. */
  const start = (options: RelayOptions = {}) => startAny({ ...options, ...(where === 'in a file' ? { path: join(dir, `${++files}.db`) } : {}) })
  test('hold messages in order, and hand them out after a cursor', async () => {
    const relay = new RelayClient(start().url)
    const m = testMailbox(1)
    const ids = [bytes(16, 1), bytes(16, 2), bytes(16, 3)]
    for (const id of ids) await relay.send(signedSend(m, id, BODY))
    const all = await relay.read([readBoxOf(m)], 'now')
    expect(all.map((x) => x.id)).toEqual(ids.map((id) => signedSend(m, id, BODY).id))
    expect(await relay.read([readBoxOf(m, all[1]?.cursor)], 'now')).toEqual(all.slice(2))
    expect(await relay.read([readBoxOf(m, all[2]?.cursor)], 'now')).toEqual([])
  })
  test('the same id twice is one message, and the first body stays', async () => {
    const relay = new RelayClient(start().url)
    const m = testMailbox(1)
    expect(await relay.send(signedSend(m, bytes(16, 1), BODY))).toEqual({ duplicate: false })
    expect(await relay.send(signedSend(m, bytes(16, 1), bytes(4096, 8)))).toEqual({ duplicate: true })
    const [only, ...rest] = await relay.read([readBoxOf(m)], 'now')
    expect(rest).toEqual([])
    expect(only?.body).toBe(signedSend(m, bytes(16, 1), BODY).body)
  })
  test('an ack deletes the message, and a late repeat of it is not delivered again', async () => {
    const relay = new RelayClient(start().url)
    const m = testMailbox(1)
    const message = signedSend(m, bytes(16, 1), BODY)
    await relay.send(message)
    await relay.ack(readBoxOf(m), [message.id])
    expect(await relay.read([readBoxOf(m)], 'now')).toEqual([])
    expect(await relay.send(message)).toEqual({ duplicate: true })
    expect(await relay.read([readBoxOf(m)], 'now')).toEqual([])
  })
  test('messages go when their time is up', async () => {
    const clock = testClock()
    const relay = new RelayClient(start({ now: clock.now }).url)
    const m = testMailbox(1)
    await relay.send(signedSend(m, bytes(16, 1), BODY, 60))
    clock.add(61_000)
    expect(await relay.read([readBoxOf(m)], 'now')).toEqual([])
  })
  test('a cursor from before a restart does not skip new messages', async () => {
    const m = testMailbox(1)
    const before = new RelayClient(start().url)
    for (const n of [1, 2, 3]) await before.send(signedSend(m, bytes(16, n), BODY))
    const cursor = (await before.read([readBoxOf(m)], 'now')).at(-1)?.cursor
    const after = new RelayClient(start().url)
    await after.send(signedSend(m, bytes(16, 4), BODY))
    expect(await after.read([readBoxOf(m, cursor)], 'now')).toHaveLength(1)
  })
  test('a mailbox holds so many messages, and so many bytes', async () => {
    const few = new RelayClient(start({ limits: { mailboxMessages: 2 } }).url)
    const small = new RelayClient(start({ limits: { mailboxBytes: 10_000 } }).url)
    for (const relay of [few, small]) {
      for (const n of [1, 2]) await relay.send(signedSend(testMailbox(1), bytes(16, n), BODY))
      expect(await errorCode(relay.send(signedSend(testMailbox(1), bytes(16, 3), BODY)))).toBe('RELAY_REFUSED')
      // One mailbox being full is no trouble for another.
      expect(await errorCode(relay.send(signedSend(testMailbox(2), bytes(16, 3), BODY)))).toBe('no error')
    }
  })
  test('the relay holds so many bytes in all', async () => {
    const { url } = start({ limits: { totalBytes: 10_000 } })
    for (const n of [1, 2]) await post(url, 'send', signedSend(testMailbox(n), bytes(16, n), BODY))
    expect(await refusal(post(url, 'send', signedSend(testMailbox(3), bytes(16, 3), BODY)))).toBe('507 {"error":"RELAY_FULL"}')
  })
})

const start = startAny

describe('reading as messages come', () => {
  test('a long poll answers when something arrives', async () => {
    const relay = new RelayClient(start().url)
    const m = testMailbox(1)
    const other = testMailbox(2)
    const waiting = relay.read([readBoxOf(other), readBoxOf(m)], 'poll')
    await Bun.sleep(50)
    await relay.send(signedSend(m, bytes(16, 1), BODY))
    expect((await waiting).map((x) => x.box)).toEqual([1])
  })
  test('a stream says it is open, then brings what was there and what comes', async () => {
    const relay = new RelayClient(start().url)
    const m = testMailbox(1)
    await relay.send(signedSend(m, bytes(16, 1), BODY))
    const seen: Delivered[] = []
    let batches = 0
    for await (const batch of relay.stream([readBoxOf(m)], new AbortController().signal)) {
      batches++
      seen.push(...batch)
      if (seen.length === 1) await relay.send(signedSend(m, bytes(16, 2), BODY))
      if (seen.length === 2) break
    }
    expect(batches).toBeGreaterThanOrEqual(2)
    expect(new Set(seen.map((x) => x.id)).size).toBe(2)
  })
  test('a stream ends when the relay stops, instead of hanging', async () => {
    const server = start()
    const relay = new RelayClient(server.url)
    const reading = (async () => {
      for await (const batch of relay.stream([readBoxOf(testMailbox(1))], new AbortController().signal)) expect(batch).toEqual([])
    })()
    await Bun.sleep(100)
    await server.stop()
    expect(['no error', 'RELAY_UNREACHABLE']).toContain(await errorCode(reading))
  }, SLOW_TEST_MS)
})

describe('who may do what', () => {
  test('a wrong signature is refused', async () => {
    const { url } = start()
    const good = signedSend(testMailbox(1), bytes(16, 1), BODY)
    for (const bad of [{ ...good, signature: flipped(good.signature) }, { ...good, body: flipped(good.body) }, { ...good, ttl: 61 }, { ...good, id: flipped(good.id) }]) {
      expect(await refusal(post(url, 'send', bad))).toBe('403 {"error":"BAD_SIGNATURE"}')
    }
  })
  test("another read key, or the topic's two halves mixed up, reads another mailbox: an empty one", async () => {
    const relay = new RelayClient(start().url)
    const m = testMailbox(1)
    await relay.send(signedSend(m, bytes(16, 1), BODY))
    const box = readBoxOf(m)
    // What a sender knows isn't enough to read: the hash of the read key isn't the read key.
    const asSender = { readKey: signedSend(m, bytes(16, 1), BODY).readHash, writeKey: box.writeKey }
    for (const wrong of [{ ...box, readKey: flipped(box.readKey) }, asSender, readBoxOf(testMailbox(2))]) expect(await relay.read([wrong], 'now')).toEqual([])
  })
  test('bodies outside the standard sizes are refused, so no client can leak a length', async () => {
    const { url } = start()
    for (const size of [0, 100, 4095, 4097]) expect(await refusal(post(url, 'send', signedSend(testMailbox(1), bytes(16, 1), bytes(size, 1))))).toBe('400 {"error":"BAD_REQUEST"}')
  })
  test('nonsense gets an answer, not a crash', async () => {
    const { url } = start()
    for (const [path, body] of [['send', '{'], ['send', '[]'], ['read', '{"boxes":[],"wait":"now"}'], ['read', 'null'], ['ack', '{}']] as const) {
      expect(await refusal(post(url, path, body))).toBe('400 {"error":"BAD_REQUEST"}')
    }
    expect((await fetch(`${url}/v0/send`)).status).toBe(404)
  })
})

describe('limits', () => {
  test('one address gets so many requests a minute', async () => {
    const clock = testClock()
    const { url } = start({ now: clock.now, limits: { burst: 3, perMinute: 60 } })
    const status = async () => (await post(url, 'read', { boxes: [readBoxOf(testMailbox(1))], wait: 'now' })).status
    expect([await status(), await status(), await status(), await status()]).toEqual([200, 200, 200, 429])
    clock.add(1100)
    expect([await status(), await status()]).toEqual([200, 429])
  })
  test('one address holds so many reads open', async () => {
    const { url } = start({ limits: { held: 1 } })
    const abort = new AbortController()
    const open = () => fetch(`${url}/v0/read`, { method: 'POST', body: JSON.stringify({ boxes: [readBoxOf(testMailbox(1))], wait: 'stream' }), signal: abort.signal })
    const first = await open()
    expect(first.status).toBe(200)
    expect((await open()).status).toBe(429)
    abort.abort()
    await Bun.sleep(100)
    expect((await post(url, 'read', { boxes: [readBoxOf(testMailbox(1))], wait: 'now' })).status).toBe(200)
  })
  test('too large a request is cut off', async () => {
    const { url } = start()
    expect((await post(url, 'send', 'x'.repeat(500_000))).status).toBe(413)
  })
})

describe('what the relay learns', () => {
  test('any page may use it, without cookies, whatever its origin', async () => {
    const { url } = start()
    const send = signedSend(testMailbox(1), randomBytes(16), BODY)
    for (const origin of ['null', 'https://dapp.example']) {
      const response = await post(url, 'send', send, { origin })
      expect(response.headers.get('access-control-allow-origin')).toBe('*')
      expect(response.headers.get('access-control-allow-credentials')).toBeNull()
    }
    expect((await fetch(`${url}/v0/send`, { method: 'OPTIONS' })).status).toBe(204)
  })
})
