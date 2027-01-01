import { describe, expect, test } from 'bun:test'
import { createHash, createPrivateKey, createPublicKey, diffieHellman, hkdfSync, createHmac, verify } from 'node:crypto'
import { VECTORS_FILE, vectors } from '../scripts/vectors'
import { parsePairing } from '../src/core/uri'
import { thrownCode } from './helpers'

// A second implementation of docs/spec.md, sharing no code with src/. If this
// and the vectors agree, the spec says enough to write a third. It uses Bun's
// own crypto instead of noble, except for ChaCha20-Poly1305, which Bun doesn't
// have: that's written out below, from RFC 8439. It's for this test only: it's
// slow and leaks timing, so never copy it into a product.

type Vectors = ReturnType<typeof vectors>
const v: Vectors = vectors()
const raw = (text: string) => Buffer.from(text, 'base64url')
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url')
const sha256 = (...parts: Uint8Array[]) => createHash('sha256').update(Buffer.concat(parts)).digest()
const label = (name: string) => Buffer.from(`tryst/0 ${name}`)
const u32 = (n: number) => {
  const out = Buffer.alloc(4)
  out.writeUInt32BE(n)
  return out
}
const u64 = (n: number) => {
  const out = Buffer.alloc(8)
  out.writeBigUInt64BE(BigInt(n))
  return out
}
const extract = (salt: Uint8Array, key: Uint8Array) => createHmac('sha256', salt).update(key).digest()
/** HKDF's second step, for one block: HMAC(root, info || 0x01). */
const derive = (root: Uint8Array, name: string, context: Uint8Array = Buffer.alloc(0)) => createHmac('sha256', root).update(Buffer.concat([label(name), context, Buffer.from([1])])).digest()

/** Raw X25519 and Ed25519 keys, in the wrapping Node wants. */
const PREFIX = { x25519: ['302e020100300506032b656e04220420', '302a300506032b656e032100'], ed25519: ['302e020100300506032b657004220420', '302a300506032b6570032100'] } as const
const privateKey = (kind: keyof typeof PREFIX, key: Uint8Array) => createPrivateKey({ key: Buffer.concat([Buffer.from(PREFIX[kind][0], 'hex'), key]), format: 'der', type: 'pkcs8' })
const publicKey = (kind: keyof typeof PREFIX, key: Uint8Array) => createPublicKey({ key: Buffer.concat([Buffer.from(PREFIX[kind][1], 'hex'), key]), format: 'der', type: 'spki' })
const publicOf = (kind: keyof typeof PREFIX, secret: Uint8Array) => createPublicKey(privateKey(kind, secret).export({ format: 'pem', type: 'pkcs8' })).export({ format: 'der', type: 'spki' }).subarray(-32)

/** One 64-byte block of ChaCha20 with an all-zero nonce (RFC 8439, 2.3). */
function chachaBlock(key: Buffer, counter: number): Buffer {
  const start = new Uint32Array([0x61707865, 0x3320646e, 0x79622d32, 0x6b206574, ...Array.from({ length: 8 }, (_, i) => key.readUInt32LE(i * 4)), counter, 0, 0, 0])
  const x = Uint32Array.from(start)
  const at = (i: number) => x[i] ?? 0
  const mix = (a: number, b: number, d: number, by: number) => {
    x[a] = at(a) + at(b)
    const turned = (at(d) ^ at(a)) >>> 0
    x[d] = (turned << by) | (turned >>> (32 - by))
  }
  const quarter = (a: number, b: number, c: number, d: number) => {
    mix(a, b, d, 16)
    mix(c, d, b, 12)
    mix(a, b, d, 8)
    mix(c, d, b, 7)
  }
  for (let round = 0; round < 10; round++) {
    for (let i = 0; i < 4; i++) quarter(i, i + 4, i + 8, i + 12)
    for (let i = 0; i < 4; i++) quarter(i, 4 + ((i + 1) % 4), 8 + ((i + 2) % 4), 12 + ((i + 3) % 4))
  }
  const out = Buffer.alloc(64)
  start.forEach((word, i) => out.writeUInt32LE((at(i) + word) >>> 0, i * 4))
  return out
}

const little = (bytes: Uint8Array) => bytes.reduceRight((sum, byte) => (sum << 8n) | BigInt(byte), 0n)

/** ChaCha20-Poly1305 with a zero nonce and no associated data (RFC 8439, 2.8). Throws when the tag is wrong. */
function openChaCha(key: Buffer, sealed: Buffer): Buffer {
  const [text, tag] = [sealed.subarray(0, -16), sealed.subarray(-16)]
  const oneTime = chachaBlock(key, 0)
  const r = little(oneTime.subarray(0, 16)) & 0x0ffffffc0ffffffc0ffffffc0fffffffn
  const lengths = Buffer.alloc(16)
  lengths.writeBigUInt64LE(BigInt(text.length), 8)
  const data = Buffer.concat([text, Buffer.alloc((16 - (text.length % 16)) % 16), lengths])
  let sum = 0n
  for (let i = 0; i < data.length; i += 16) sum = ((sum + little(data.subarray(i, i + 16)) + (1n << 128n)) * r) % ((1n << 130n) - 5n)
  if (((sum + little(oneTime.subarray(16, 32))) & ((1n << 128n) - 1n)) !== little(tag)) throw new Error('the tag is wrong')
  const plain = Buffer.from(text)
  for (let i = 0; i < plain.length; i += 64) chachaBlock(key, 1 + i / 64).forEach((byte, j) => i + j < plain.length && (plain[i + j] = (plain[i + j] ?? 0) ^ byte))
  return plain
}

function openBody(key: string, id: string, body: string, prefix = 0): string {
  const sealed = raw(body).subarray(prefix)
  const plain = openChaCha(derive(raw(key), 'one message', raw(id)), sealed)
  const end = 4 + plain.readUInt32BE(0)
  expect(plain.subarray(end).every((byte) => byte === 0)).toBe(true)
  return plain.subarray(4, end).toString()
}

test('docs/vectors.json is what `bun run vectors` writes', async () => {
  expect(await Bun.file(VECTORS_FILE).text()).toBe(`${JSON.stringify(v, null, 2)}\n`)
})

describe('a second implementation agrees', () => {
  test('on the pairing code and its keys', () => {
    const { pairing } = v
    expect(b64(publicOf('x25519', raw(pairing.dappSecret)))).toBe(pairing.dappPublic)
    expect(pairing.uri).toBe(`tryst:0?k=${pairing.dappPublic}&x=${pairing.expiresAt}&r=relay.example`)
    const root = extract(label('pairing'), raw(pairing.dappPublic))
    expect(pairing.keys).toEqual({ proposalMessage: b64(derive(root, 'proposal message')), proposalMailbox: b64(derive(root, 'proposal mailbox')), answerMailbox: b64(derive(root, 'answer mailbox')) })
    // And Node's own HKDF gives the same as the two steps by hand.
    expect(b64(new Uint8Array(hkdfSync('sha256', raw(pairing.dappPublic), label('pairing'), label('proposal message'), 32)))).toBe(pairing.keys.proposalMessage)
  })
  test('on the exchange, from the dapp’s side', () => {
    const { pairing, exchange, messages } = v
    const parts = [Buffer.from(pairing.code), raw(messages.proposal.id), raw(messages.proposal.body), raw(exchange.walletPublic)]
    const hash = sha256(label('transcript'), ...parts.flatMap((part) => [u32(part.length), part]))
    expect(b64(hash)).toBe(exchange.transcript)
    const shared = diffieHellman({ privateKey: privateKey('x25519', raw(pairing.dappSecret)), publicKey: publicKey('x25519', raw(exchange.walletPublic)) })
    const root = extract(hash, shared)
    expect(exchange.keys).toEqual({
      answerMessage: b64(derive(root, 'answer message')),
      toWalletMessage: b64(derive(root, 'to wallet message')),
      toWalletMailbox: b64(derive(root, 'to wallet mailbox')),
      toDappMessage: b64(derive(root, 'to dapp message')),
      toDappMailbox: b64(derive(root, 'to dapp mailbox')),
      sessionId: b64(derive(root, 'session id').subarray(0, 16)),
      check: b64(derive(root, 'check key')),
    })
    const { nonce, commitment, digits } = exchange.check
    expect(b64(sha256(label('check commitment'), raw(nonce)))).toBe(commitment)
    expect(JSON.parse(messages.proposal.text)).toMatchObject({ check: commitment })
    expect(JSON.parse(messages.ready.text)).toMatchObject({ content: { type: 'ready', check: nonce } })
    expect(String(derive(raw(exchange.keys.check), 'check digits', raw(nonce)).readUInt32BE(0) % 10_000).padStart(4, '0')).toBe(digits)
  })
  test('on every message', () => {
    const { proposal, answer, ready, request, error } = v.messages
    for (const m of [proposal, ready, request, error]) expect(openBody(m.key, m.id, m.body)).toBe(m.text)
    expect(raw(answer.body).subarray(0, 32).toString('base64url')).toBe(v.exchange.walletPublic)
    expect(openBody(answer.key, answer.id, answer.body, 32)).toBe(answer.text)
    expect([proposal, answer, request, error].map((m) => raw(m.body).length)).toEqual([4096, 4096, 4096, 16384])
    const changed = raw(request.body)
    changed[100] = (changed[100] ?? 0) ^ 1
    expect(() => openBody(request.key, request.id, b64(changed))).toThrow('the tag is wrong')
  })
  test('on every mailbox, and on what its sender signs', () => {
    const bodies: Record<keyof Vectors['mailboxes'], string> = { proposal: v.messages.proposal.body, answer: v.messages.answer.body, request: v.messages.request.body, error: v.messages.error.body }
    for (const name of ['proposal', 'answer', 'request', 'error'] as const) {
      const m = v.mailboxes[name]
      const readKey = derive(raw(m.secret), 'read key', u64(m.period))
      const writeKey = publicOf('ed25519', derive(raw(m.secret), 'write key', u64(m.period)))
      const topic = sha256(label('topic'), sha256(readKey), writeKey)
      expect([b64(readKey), b64(writeKey), b64(sha256(readKey)), b64(topic)]).toEqual([m.readKey, m.writeKey, m.readHash, m.topic])
      const statement = Buffer.concat([label('send'), topic, raw(m.send.id), u32(m.send.ttl), sha256(raw(bodies[name]))])
      expect(verify(null, statement, publicKey('ed25519', writeKey), raw(m.send.signature))).toBe(true)
    }
  })
})

test('every bad code is refused', () => {
  for (const code of v.badCodes) expect(`${code} ${thrownCode(() => parsePairing(code))}`).toBe(`${code} PAIRING_INVALID`)
})
