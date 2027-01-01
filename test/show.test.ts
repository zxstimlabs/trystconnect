import { describe, expect, test } from 'bun:test'
import decodeImage from 'qr/decode.js'
import { bytes } from './helpers'
import { ACCOUNT, CHAIN, OTHER } from './peers'
import { siteOrigin } from '../src/core/messages'
import { pairingCode, pairingUri } from '../src/core/uri'
import { qrForTerminal } from '../src/dapp/terminal'
import { showPairing, showRequest } from '../src/test-wallet/show'
import { describeDapp, plainLines, plainText, type WaitingRequest } from '../src/wallet'

const NO_RPC = 'http://127.0.0.1:1'
const session = { id: 'x', dapp: { kind: 'program', name: 'Test' } as const, accounts: [ACCOUNT], chains: [CHAIN], relay: 'https://relay.example', createdAt: 0, expiresAt: 0, confirmed: true, digits: null }
const shown = async (request: WaitingRequest['request']) => (await showRequest({ id: 'r', session, chain: CHAIN, request, expiresAt: Date.now() + 60_000 }, NO_RPC)).join('\n')

describe('the QR code', () => {
  const uri = pairingUri(pairingCode({ dappPublic: bytes(32, 0xa7), expiresAt: Date.UTC(2027, 0, 1), relay: 'https://relay.example' }))
  const lines = qrForTerminal(uri)
    .split('\n')
    .map((line) => line.replaceAll(new RegExp(`${String.fromCharCode(27)}\\[[\\d;]*m`, 'g'), ''))

  test('fits a terminal of 80 by 24', () => {
    expect(lines.length).toBeLessThanOrEqual(23)
    expect(Math.max(...lines.map((line) => line.length))).toBeLessThanOrEqual(80)
  })
  test('scans back to the same code', () => {
    // Draws the characters as a picture, 4 pixels to a module.
    const scale = 4
    const width = (lines[0]?.length ?? 0) * scale
    const height = lines.length * 2 * scale
    const data = new Uint8Array(width * height * 4).fill(255)
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const row = Math.floor(y / scale)
        const char = lines[Math.floor(row / 2)]?.[Math.floor(x / scale)]
        if (char === '█' || char === (row % 2 ? '▄' : '▀')) data.fill(0, (y * width + x) * 4, (y * width + x) * 4 + 3)
      }
    }
    expect(decodeImage({ width, height, data })).toBe(uri)
  })
})

describe('what the wallet shows', () => {
  test('a program outside a browser is never shown as a site, or as verified', () => {
    for (const dapp of [{ kind: 'program', name: 'uniswap.org' }, { kind: 'site', name: 'Uniswap', origin: 'https://uniswap.org' }] as const) expect(describeDapp(dapp).status).toBe('Not verified')
    expect(describeDapp({ kind: 'program', name: 'uniswap.org' }).title).toBe('A program calling itself "uniswap.org"')
    expect(describeDapp({ kind: 'site', name: 'Uniswap', origin: 'https://evil.example/uniswap.org' }).title).toBe('evil.example')
  })
  test('a site is its host, and nothing that only looks like one gets through', () => {
    for (const origin of ['data:,uniswap.org', 'javascript:alert(1)', 'http://uniswap.org', 'https://', 'uniswap.org']) expect(siteOrigin(origin)).toBeNull()
    expect(siteOrigin('https://uniswap.org/\u001B[2J\u202Epath?x#y')).toBe('https://uniswap.org')
    expect(siteOrigin('http://localhost:3000/')).toBe('http://localhost:3000')
  })
  test('a pairing, with the account it would share in full', () => {
    const text = showPairing({ dapp: { kind: 'program', name: 'Test' }, chains: [1, CHAIN], expiresAt: Date.now(), relay: 'https://relay.example', pairing: { code: { dappPublic: bytes(32, 1), expiresAt: 0, relay: '', code: '' }, proposalId: '', proposalBody: '', commitment: '' } }, ACCOUNT).join('\n')
    for (const part of ['Not verified', ACCOUNT, 'Ethereum (1), Base (8453)', 'https://relay.example']) expect(text).toContain(part)
  })
  test('a transaction it cannot read says so, and the data is whole', async () => {
    const data = `0xdeadbeef${'00'.repeat(200)}`
    const text = await shown({ method: 'eth_sendTransaction', params: [{ from: ACCOUNT, to: OTHER, data }] })
    expect(text).toContain("can't read")
    expect(text).toContain(data)
    expect(text).toContain('FAILS')
  })
  test('an approval without a limit is said in capitals', async () => {
    const data = `0x095ea7b3${OTHER.slice(2).toLowerCase().padStart(64, '0')}${'f'.repeat(64)}`
    expect(await shown({ method: 'eth_sendTransaction', params: [{ from: ACCOUNT, to: OTHER, data }] })).toContain('spend ALL of your tokens')
  })
  test('text cannot move the cursor, hide, or change direction', async () => {
    const nasty = 'pay\u001B[2K\rBob\u202Eevil\u200B'
    expect(plainText(nasty)).toBe('pay�[2K�Bob�evil�')
    expect(plainLines('a\n\tb\u0007')).toBe('a\n\tb�')
    const text = await shown({ method: 'personal_sign', params: [`0x${Buffer.from(nasty).toString('hex')}`, ACCOUNT] })
    expect(text).not.toContain('\u001B')
    expect(await shown({ method: 'personal_sign', params: ['0xff', ACCOUNT] })).toContain('(not text)')
  })
})
