import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { RelayClient } from '../src/core/relay-client'
import worker, { Relay } from '../src/relay/worker'
import { bytes, readBoxOf, signedSend, SLOW_TEST_MS, testMailbox } from './helpers'
import { connect, hello, testDapp, testWallet, usePeople } from './peers'

// The relay as it runs on Cloudflare, here under Bun: the same code, with a
// stand-in for what Cloudflare puts around it. It can't show what Cloudflare's
// own runtime does differently (docs/deploy.md says how that was checked).

setDefaultTimeout(SLOW_TEST_MS)
const person = usePeople()
const servers: Bun.Server<undefined>[] = []
afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop(true)
})

/** Cloudflare's edge: it names the client's address, and makes an object when it's first asked for. */
function cloudflare() {
  const objects = new Map<unknown, Relay>()
  const env = {
    RELAY: {
      idFromName: (name: string) => name,
      get: (id: unknown) => {
        const object = objects.get(id) ?? new Relay()
        objects.set(id, object)
        return object
      },
    },
  }
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    idleTimeout: 60,
    fetch(request) {
      request.headers.set('cf-connecting-ip', '192.0.2.1')
      return worker.fetch(request, env)
    },
  })
  servers.push(server)
  return { url: `http://127.0.0.1:${server.port}`, objects, sleep: () => objects.clear() }
}

describe('the relay on Cloudflare', () => {
  test('carries a pairing, a request and its answer', async () => {
    const { url, objects } = cloudflare()
    const dapp = testDapp(url)
    const wallet = testWallet()
    const session = await connect(dapp, wallet)
    person(wallet, (r) => wallet.approveRequest(r.id, async () => '0xsigned'))
    expect(await dapp.request(session.id, hello)).toBe('0xsigned')
    expect(objects.size).toBe(1)
  })
  test('the object sleeps and forgets while a request waits: it is asked once, and answered once', async () => {
    const { url, sleep } = cloudflare()
    const dapp = testDapp(url)
    const wallet = testWallet()
    const session = await connect(dapp, wallet)
    const { id } = await dapp.start(session.id, hello)
    await wallet.poll()
    sleep()
    await wallet.approveRequest(id, async () => '0xsigned')
    expect(await dapp.wait(id)).toBe('0xsigned')
    expect(await wallet.requests()).toEqual([])
  })
  test('what needs no mailbox does not wake the object', async () => {
    const { url, objects } = cloudflare()
    expect(await (await fetch(url)).text()).toContain('Tryst relay')
    expect((await fetch(`${url}/v0/send`, { method: 'OPTIONS' })).status).toBe(204)
    expect((await fetch(`${url}/robots.txt`)).status).toBe(404)
    expect(objects.size).toBe(0)
  })
  test('limits go by the address Cloudflare names', async () => {
    const { url } = cloudflare()
    const send = (n: number) => fetch(`${url}/v0/send`, { method: 'POST', body: JSON.stringify(signedSend(testMailbox(n), bytes(16, n), bytes(262_144, 1))) })
    let stored = 0
    while (stored < 100 && (await send(stored)).ok) stored++
    expect(stored).toBe(16)
  })
})

test('a browser sends no header that needs a preflight', async () => {
  const seen: string[][] = []
  const script = `
    Object.assign(globalThis, { document: {} })
    const { RelayClient } = await import('${new URL('../src/core/relay-client.ts', import.meta.url).href}')
    await new RelayClient('https://relay.example', async (_url, init) => { console.log(JSON.stringify([...new Headers(init.headers).keys()])); return Response.json({ messages: [] }) }).read([], 'now')`
  const run = Bun.spawn([process.execPath, '-e', script], { stdout: 'pipe', stderr: 'inherit' })
  expect(JSON.parse(await new Response(run.stdout).text())).toEqual(['content-type'])
  // Other programs all give the same name.
  await new RelayClient('https://relay.example', async (_url, init) => {
    seen.push([...new Headers(init.headers)].flat())
    return Response.json({ messages: [] })
  }).read([readBoxOf(testMailbox(1))], 'now')
  expect(seen).toEqual([['content-type', 'text/plain', 'user-agent', 'tryst']])
})
