/**
 * Checks a deployed relay from outside, wherever it runs: a whole connection
 * over streams, a long poll, the largest message, and what it must refuse.
 * It uses keys made on the spot, and no chain.
 *
 *   bun run deploy:check https://relay.example
 */
import { toBase64Url } from '../src/core/bytes'
import { BODY_SIZES } from '../src/core/constants'
import { mailbox, signSend } from '../src/core/mailbox'
import { RelayClient } from '../src/core/relay-client'
import { memoryStore } from '../src/core/store'
import { PATHS, type SendRequest } from '../src/core/wire'
import { TrystDapp } from '../src/dapp'
import { MAX_REQUEST } from '../src/relay/handler'
import { TrystWallet } from '../src/wallet'

const url = process.argv[2]?.replace(/\/$/, '')
if (!url) throw new Error("Pass the relay's address")

const random = (length: number) => crypto.getRandomValues(new Uint8Array(length))
const expect = (what: string, right: boolean) => {
  if (!right) throw new Error(`Expected ${what}`)
}
const post = (path: string, body: string) => fetch(`${url}${path}`, { method: 'POST', body })

/** A mailbox nobody else has, and a way to sign a message for it. */
function newMailbox() {
  const { read, write } = mailbox(random(32), 0)
  const box = { readKey: toBase64Url(read.readKey), writeKey: toBase64Url(read.writePublic) }
  const message = (body: Uint8Array): SendRequest => {
    const id = random(16)
    return { readHash: toBase64Url(write.readHash), writeKey: toBase64Url(write.writePublic), id: toBase64Url(id), ttl: 60, body: toBase64Url(body), signature: toBase64Url(signSend(write, id, 60, body)) }
  }
  return { box, message }
}

const checks: Record<string, () => Promise<void>> = {
  'connects, asks for a signature and gets the answer, over streams': async () => {
    const account = `0x${'11'.repeat(20)}`
    const dapp = new TrystDapp({ store: memoryStore(), relay: url, dapp: { kind: 'program', name: 'Relay check' } })
    const wallet = new TrystWallet({ store: memoryStore() })
    const { id, uri } = await dapp.pair({ chains: [1] })
    await wallet.approve(await wallet.open(uri), { accounts: [account] })
    const session = await dapp.waitForWallet(id, { timeoutMs: 15_000 })
    await wallet.poll()
    await dapp.confirm(session.id, (await wallet.sessions())[0]?.digits ?? '')
    const stop = new AbortController()
    const listening = wallet.listen({ signal: stop.signal, onEvent: (event) => void (event.type === 'request' && wallet.approveRequest(event.request.id, async () => '0x1234')) })
    try {
      const started = performance.now()
      const answer = await dapp.request(session.id, { chain: 1, method: 'personal_sign', params: ['0x00', account] }, { timeoutMs: 20_000 })
      expect('the answer the wallet gave', answer === '0x1234')
      console.log(`    there and back in ${Math.round(performance.now() - started)} ms`)
      await dapp.disconnect(session.id)
    } finally {
      stop.abort()
      await listening
    }
  },
  'holds a long poll until a message of the largest size comes, and deletes it when told to': async () => {
    const relay = new RelayClient(url)
    const { box, message } = newMailbox()
    const waiting = relay.read([box], 'poll')
    await Bun.sleep(1500)
    const sent = message(random(BODY_SIZES[3]))
    await relay.send(sent)
    const [got] = await waiting
    expect('the same message', got?.id === sent.id && got.body === sent.body)
    expect('a repeat to be noticed', (await relay.send(sent)).duplicate)
    await relay.ack(box, [sent.id])
    expect('an empty mailbox', (await relay.read([box], 'now')).length === 0)
  },
  'refuses a forged message, one of the wrong size, and too much': async () => {
    const { message } = newMailbox()
    const forged = { ...message(random(BODY_SIZES[0])), body: toBase64Url(random(BODY_SIZES[0])) }
    const [bad, odd, huge] = await Promise.all([post(PATHS.send, JSON.stringify(forged)), post(PATHS.send, JSON.stringify(message(random(5000)))), post(PATHS.send, 'x'.repeat(MAX_REQUEST + 1))])
    expect(`403, 400 and 413, not ${bad.status}, ${odd.status} and ${huge.status}`, bad.status === 403 && odd.status === 400 && huge.status === 413)
  },
  'lets any page use it, and sets no cookie': async () => {
    const response = await fetch(`${url}${PATHS.send}`, { method: 'OPTIONS', headers: { origin: 'https://page.example', 'access-control-request-method': 'POST' } })
    expect('an open door', response.status === 204 && response.headers.get('access-control-allow-origin') === '*')
    expect('no cookie', !response.headers.has('set-cookie'))
  },
}

for (const [name, check] of Object.entries(checks)) {
  try {
    await check()
    console.log(`ok  ${name}`)
  } catch (error) {
    console.log(`NO  ${name}\n    ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
