/**
 * Test vectors for docs/spec.md, from fixed keys and ids.
 *
 *   bun run vectors     writes docs/vectors.json
 *
 * test/vectors.test.ts checks that the file is current, and that a second
 * implementation, written from the spec with other libraries, agrees with it.
 */
import { join } from 'node:path'
import { toBase64Url } from '../src/core/bytes'
import { checkCode, checkCommitment, keyPairFrom, pairingKeys, sessionKeys, transcript } from '../src/core/keys'
import { mailbox, signSend } from '../src/core/mailbox'
import type { PairingAnswer, Proposal, SessionMessage } from '../src/core/messages'
import { seal } from '../src/core/seal'
import { pairingCode, pairingLink, pairingUri } from '../src/core/uri'

const b = toBase64Url
/** Bytes that are easy to recognize: 0x10, 0x11, 0x12… */
const counting = (from: number, length: number) => Uint8Array.from({ length }, (_, i) => (from + i) % 256)

function sealed(key: Uint8Array, value: unknown, options: { id: Uint8Array; size?: number; prefix?: Uint8Array }) {
  const made = seal(key, value, options)
  if (!made) throw new Error('too large')
  return { key: b(key), id: b(made.id), text: JSON.stringify(value), body: b(made.body), raw: made.body }
}

export function vectors() {
  const now = Date.UTC(2027, 0, 1) / 1000
  const dapp = keyPairFrom(counting(0x10, 32))
  const wallet = keyPairFrom(counting(0x40, 32))
  const relay = 'https://relay.example'
  const code = pairingCode({ dappPublic: dapp.public, expiresAt: (now + 300) * 1000, relay })
  const pairing = pairingKeys(dapp.public)

  const nonce = counting(0x70, 16)
  const proposalContent: Proposal = { dapp: { kind: 'program', name: 'Example CLI' }, chains: [1, 8453], check: b(checkCommitment(nonce)) }
  const proposal = sealed(pairing.proposal.message, proposalContent, { id: counting(0xa0, 16) })

  const hash = transcript({ code, proposalId: counting(0xa0, 16), proposalBody: proposal.raw, walletPublic: wallet.public })
  const keys = sessionKeys(wallet.secret, dapp.public, hash)
  const answerContent: PairingAnswer = { ok: true, accounts: ['0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266'], chains: [8453], expiresAt: now + 7 * 86400 }
  const answer = sealed(keys.answer, answerContent, { id: counting(0xb0, 16), prefix: wallet.public })

  const readyContent: SessionMessage = { n: 0, expiresAt: now + 86400, content: { type: 'ready', check: b(nonce) } }
  const ready = sealed(keys.toWallet.message, readyContent, { id: counting(0xe0, 16) })
  const request: SessionMessage = { n: 1, expiresAt: now + 300, content: { type: 'request', chain: 8453, method: 'personal_sign', params: ['0x68656c6c6f', '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266'] } }
  const toWallet = sealed(keys.toWallet.message, request, { id: counting(0xc0, 16) })
  const result: SessionMessage = { n: 0, expiresAt: now + 86400, content: { type: 'error', request: b(counting(0xc0, 16)), error: { code: 'USER_REJECTED', message: 'The request was rejected in the wallet' } } }
  const toDapp = sealed(keys.toDapp.message, result, { id: counting(0xd0, 16), size: 16384 })

  const box = (secret: Uint8Array, period: number, message: { raw: Uint8Array }, id: Uint8Array, ttl: number) => {
    const m = mailbox(secret, period)
    return {
      secret: b(secret),
      period,
      readKey: b(m.read.readKey),
      writeSeed: b(m.write.writeSecret),
      writeKey: b(m.write.writePublic),
      readHash: b(m.write.readHash),
      topic: b(m.topic),
      send: { id: b(id), ttl, signature: b(signSend(m.write, id, ttl, message.raw)) },
    }
  }
  const period = Math.floor(now / 86400)
  const strip = ({ raw: _raw, ...rest }: ReturnType<typeof sealed>) => rest

  return {
    about: 'Test vectors for Tryst version 0 (docs/spec.md). Binary values are base64url without padding. Written by `bun run vectors`.',
    pairing: {
      dappSecret: b(dapp.secret),
      dappPublic: b(dapp.public),
      expiresAt: now + 300,
      relay,
      code,
      uri: pairingUri(code),
      link: pairingLink('https://wallet.example/connect', code),
      keys: { proposalMessage: b(pairing.proposal.message), proposalMailbox: b(pairing.proposal.mailbox), answerMailbox: b(pairing.answerMailbox) },
    },
    exchange: {
      walletSecret: b(wallet.secret),
      walletPublic: b(wallet.public),
      transcript: b(hash),
      keys: {
        answerMessage: b(keys.answer),
        toWalletMessage: b(keys.toWallet.message),
        toWalletMailbox: b(keys.toWallet.mailbox),
        toDappMessage: b(keys.toDapp.message),
        toDappMailbox: b(keys.toDapp.mailbox),
        sessionId: b(keys.id),
        check: b(keys.check),
      },
      check: { nonce: b(nonce), commitment: b(checkCommitment(nonce)), digits: checkCode(keys.check, nonce) },
    },
    messages: { proposal: strip(proposal), answer: { ...strip(answer), prefix: b(wallet.public) }, ready: strip(ready), request: strip(toWallet), error: strip(toDapp) },
    mailboxes: {
      proposal: box(pairing.proposal.mailbox, 0, proposal, counting(0xa0, 16), 300),
      answer: box(pairing.answerMailbox, 0, answer, counting(0xb0, 16), 290),
      request: box(keys.toWallet.mailbox, period, toWallet, counting(0xc0, 16), 300),
      error: box(keys.toDapp.mailbox, period, toDapp, counting(0xd0, 16), 86400),
    },
    /** Codes that every reader must refuse. */
    badCodes: [
      'wc:abc@2?relay-protocol=irn',
      pairingUri(code.replace(/^0/, '1')),
      pairingUri(code.replace(/&x=\d+/, '')),
      pairingUri(`${code}&k=${b(dapp.public)}`),
      pairingUri(code.replace('r=relay', 'r=http://relay')),
      pairingUri(code.replace(/k=.{4}/, 'k=')),
    ],
  }
}

export const VECTORS_FILE = join(import.meta.dir, '../docs/vectors.json')

if (import.meta.main) {
  await Bun.write(VECTORS_FILE, `${JSON.stringify(vectors(), null, 2)}\n`)
  console.log(`wrote ${VECTORS_FILE}`)
}
