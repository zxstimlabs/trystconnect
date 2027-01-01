import { concatBytes, randomBytes, utf8ToBytes } from '@noble/hashes/utils'

export { concatBytes, randomBytes, utf8ToBytes }

/** Bytes as base64url without padding: how keys, ids and bodies travel in JSON and in the URI. */
export function toBase64Url(bytes: Uint8Array): string {
  let binary = ''
  // In pieces: String.fromCharCode takes its arguments on the stack.
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

/**
 * Reads base64url, or returns null. Strict: only the one spelling toBase64Url
 * gives, so two different texts never stand for the same bytes.
 */
export function fromBase64Url(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return null
  let binary: string
  try {
    binary = atob(text.replaceAll('-', '+').replaceAll('_', '/'))
  } catch {
    return null
  }
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0))
  return toBase64Url(bytes) === text ? bytes : null
}

/** Base64url this program wrote itself, or a schema has checked: anything else is a bug. */
export function knownBase64Url(text: string): Uint8Array {
  const bytes = fromBase64Url(text)
  if (!bytes) throw new Error('not base64url')
  return bytes
}

/** An unsigned 32-bit number, big-endian. */
export function u32(value: number): Uint8Array {
  const out = new Uint8Array(4)
  new DataView(out.buffer).setUint32(0, value)
  return out
}

/** An unsigned 64-bit number, big-endian. */
export function u64(value: number): Uint8Array {
  const out = new Uint8Array(8)
  new DataView(out.buffer).setBigUint64(0, BigInt(value))
  return out
}
