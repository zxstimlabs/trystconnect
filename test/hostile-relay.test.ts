import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { z } from 'zod'
import type { Fetch } from '../src/core/relay-client'
import { memoryStore } from '../src/core/store'
import { bodyOf, errorCode, SLOW_TEST_MS, useRelays } from './helpers'
import { connect, hello, sent, testDapp, testWallet } from './peers'

setDefaultTimeout(SLOW_TEST_MS)
const start = useRelays()

describe('a hostile relay', () => {
  const Messages = z.object({ messages: z.array(z.object({ box: z.number(), id: z.string(), body: z.string(), cursor: z.string() })) })

  test('repeats every message for as long as it likes: the person is asked once', async () => {
    const { url } = start()
    const kept = new Map<string, z.infer<typeof Messages>['messages'][number]>()
    const repeating: Fetch = async (to, init) => {
      if (!to.endsWith('/read')) return fetch(to, init)
      const response = await fetch(to, { ...init, body: bodyOf(init).replace('"stream"', '"now"').replace('"poll"', '"now"') })
      const { messages } = Messages.parse(await response.json())
      for (const m of messages) kept.set(m.id, m)
      return Response.json({ messages: [...kept.values()] })
    }
    const dapp = testDapp(url)
    const wallet = testWallet({ fetch: repeating })
    const session = await connect(dapp, wallet)
    const { id } = await dapp.start(session.id, hello)
    let asked = 0
    for (let i = 0; i < 5; i++) {
      const events = await wallet.poll()
      asked += events.filter((e) => e.type === 'request').length
      if (i === 1) await wallet.approveRequest(id, async () => '0xsigned')
    }
    expect(asked).toBe(1)
    expect(await dapp.wait(id)).toBe('0xsigned')
  })
  test('hands the dapp’s own messages back to it: they are ignored', async () => {
    const { url } = start()
    const own: { id: string; body: string }[] = []
    const reflecting: Fetch = async (to, init) => {
      if (to.endsWith('/send')) own.push(sent.parse(JSON.parse(bodyOf(init))))
      if (!to.endsWith('/read')) return fetch(to, init)
      return Response.json({ messages: own.map(({ id, body }, i) => ({ box: 0, id, body, cursor: `x.${i}` })) })
    }
    const store = memoryStore()
    const session = await connect(testDapp(url, { store }), testWallet())
    const dapp = testDapp(url, { store, fetch: reflecting })
    const { id } = await dapp.start(session.id, hello)
    expect(await dapp.check(id)).toEqual({ state: 'waiting' })
    expect(await dapp.sessions()).toHaveLength(1)
  })
  test('answers nonsense: a coded error, not a crash', async () => {
    const store = memoryStore()
    const session = await connect(testDapp(start().url, { store }), testWallet())
    for (const answer of ['', '{}', '[]', '{"messages":[{"box":0}]}', '<html>']) {
      const dapp = testDapp(start().url, { store, fetch: async () => new Response(answer) })
      expect(await errorCode(dapp.refresh(session.id))).toBe('RELAY_UNREACHABLE')
    }
  })
})
