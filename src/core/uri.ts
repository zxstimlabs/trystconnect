import { fromBase64Url, toBase64Url } from './bytes'
import { VERSION } from './constants'
import { TrystError } from './errors'

const MAX_LENGTH = 1024

/** What's in a pairing code. */
export type PairingCode = {
  /** The dapp's one-time public key. It's also what the pairing's mailbox keys come from, so treat it as a secret until the code expires. */
  dappPublic: Uint8Array
  /** When the code stops working, in milliseconds. */
  expiresAt: number
  relay: string
  /** Everything after `tryst:`, exactly as shown: both sides hash it. */
  code: string
}

const invalid = (why: string) => new TrystError('PAIRING_INVALID', `This isn't a Tryst code this version can use: ${why}`)

/**
 * A relay's address, tidied: https, or http on this computer only. Null when
 * it's neither. A path is kept; a login, query or fragment isn't allowed.
 */
export function relayUrl(text: string): string | null {
  if (!URL.canParse(text)) return null
  const url = new URL(text)
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]'
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) return null
  if (url.username || url.password || url.search || url.hash) return null
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '')
}

/** The code after `tryst:`, for a new pairing. The relay's https:// is left out, to keep the QR code small. */
export function pairingCode(input: { dappPublic: Uint8Array; expiresAt: number; relay: string }): string {
  const relay = encodeURIComponent(input.relay.replace(/^https:\/\//, '')).replaceAll('%3A', ':').replaceAll('%2F', '/')
  return `${VERSION}?k=${toBase64Url(input.dappPublic)}&x=${Math.floor(input.expiresAt / 1000)}&r=${relay}`
}

export const pairingUri = (code: string): string => `tryst:${code}`

/**
 * The same pairing as a web link, for a wallet on the same phone. The code
 * goes after the #, so if no wallet opens the link and a browser does, the
 * browser doesn't send it to the server.
 */
export function pairingLink(walletPage: string, code: string): string {
  const url = new URL(walletPage)
  url.hash = code
  return url.toString()
}

/** Reads a `tryst:` URI or a pairing link. Doesn't check the expiry: the caller has the clock. */
export function parsePairing(text: string): PairingCode {
  const input = text.trim()
  if (input.length > MAX_LENGTH) throw invalid('it is too long')
  const code = /^tryst:(.*)$/is.exec(input)?.[1] ?? /^https:\/\/[^#]*#(.*)$/is.exec(input)?.[1]
  if (code === undefined) throw invalid('it should start with tryst:')
  const [version, query] = [code.slice(0, code.indexOf('?')), code.slice(code.indexOf('?') + 1)]
  if (version !== String(VERSION)) throw invalid(/^\d+$/.test(version) ? `it is version ${version}, and this is version ${VERSION}` : 'its version is missing')
  const params = new URLSearchParams(query)
  const one = (name: string) => {
    const [value, ...more] = params.getAll(name)
    if (value === undefined || more.length) throw invalid(`it should have one "${name}"`)
    return value
  }
  const dappPublic = fromBase64Url(one('k'))
  if (dappPublic?.length !== 32) throw invalid('its key is damaged')
  const seconds = one('x')
  if (!/^\d{1,12}$/.test(seconds)) throw invalid('its expiry is damaged')
  const r = one('r')
  const relay = relayUrl(r.includes('://') ? r : `https://${r}`)
  if (!relay) throw invalid('its relay has to be an https address')
  return { dappPublic, expiresAt: Number(seconds) * 1000, relay, code }
}
