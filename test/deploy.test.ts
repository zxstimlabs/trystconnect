import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPublicClient, createTestClient, http, parseEther } from 'viem'
import { buildPage, servePage } from '../deploy/build'
import { type Relay, startRelay } from '../src/relay'
import { SLOW_TEST_MS } from './helpers'
import { until } from './peers'

// What gets deployed, in a real browser: the dapp's page and the wallet's page, each in
// its own window, with the headers they're deployed with. Anvil stands in for
// Base Sepolia. The browser is WebKit, the one on every iPhone, which Bun only
// has on macOS.

setDefaultTimeout(SLOW_TEST_MS)
const possible = process.platform === 'darwin' && Bun.which('anvil') !== null
if (!possible && process.platform === 'darwin' && process.env.CI) throw new Error('CI needs Anvil for this test')

const dir = mkdtempSync(join(tmpdir(), 'tryst-deploy-'))
const closing: (() => unknown)[] = []
let urls = { dapp: '', wallet: '', rpc: '' }
let relay: Relay

beforeAll(async () => {
  if (!possible) return
  const anvil = Bun.spawn(['anvil', '--chain-id', '84532', '--port', '0'], { stdout: 'pipe', stderr: 'ignore' })
  closing.push(() => anvil.kill())
  let said = ''
  const reader = anvil.stdout.getReader()
  while (!/Listening on \S+/.test(said)) said += new TextDecoder().decode((await reader.read()).value)
  reader.releaseLock()
  const rpc = `http://${/Listening on (\S+)/.exec(said)?.[1]}`
  relay = startRelay()
  closing.push(() => relay.stop())
  // The pages have to know each other's address before they're built.
  const [dapp, wallet] = [servePage(join(dir, 'dapp')), servePage(join(dir, 'wallet'))]
  closing.push(() => dapp.stop(true), () => wallet.stop(true))
  urls = { dapp: dapp.url.origin, wallet: wallet.url.origin, rpc }
  const addresses = { relay: relay.url, wallet: urls.wallet, rpc }
  await Promise.all([buildPage('dapp', join(dir, 'dapp'), addresses), buildPage('wallet', join(dir, 'wallet'), addresses)])
})
afterAll(async () => {
  for (const close of closing.toReversed()) await close()
  rmSync(dir, { recursive: true, force: true })
})

/** A browser window, and what a person does in it. */
async function openWindow(url: string, size: { width: number; height: number }) {
  const view = new Bun.WebView(size)
  closing.push(() => view.close())
  await view.navigate(url)
  const evaluate = async (script: string): Promise<string> => String(await view.evaluate(script))
  const text = () => evaluate('document.body.innerText')
  return {
    view,
    text,
    evaluate,
    see: (what: string | RegExp) => until(`the page says ${what}`, async () => new RegExp(what).test(await text())),
    /** Presses a button once it's there and can be pressed. */
    press: (label: string) => until(`there's a button "${label}"`, async () => (await evaluate(`(() => { const b = [...document.querySelectorAll('button')].find((b) => b.textContent === ${JSON.stringify(label)} && !b.disabled); b?.click(); return Boolean(b) })()`)) === 'true'),
  }
}

test.skipIf(!possible)('scan, type the digits, sign, pay, refuse and disconnect', async () => {
  const dapp = await openWindow(urls.dapp, { width: 1200, height: 900 })
  await dapp.press('Show the code')
  await dapp.see('Scan this with your phone')
  const scanned = await dapp.evaluate("[...document.querySelectorAll('a')].find((a) => a.textContent.startsWith('Open the wallet')).href")
  expect(scanned).toStartWith(`${urls.wallet}/#0?k=`)

  const phone = await openWindow(scanned, { width: 390, height: 844 })
  await phone.see(`Connect to ${new URL(urls.dapp).host}`)
  await phone.see('Not verified')
  // The code is gone from the address bar.
  expect(await phone.evaluate('location.href')).toBe(`${urls.wallet}/`)
  const account = /0x[0-9a-fA-F]{40}/.exec(await phone.text())?.[0] ?? ''
  await phone.press('Connect')
  await phone.see('Type these digits')
  const digits = await phone.evaluate("document.querySelector('.code').textContent")
  expect(digits).toMatch(/^\d{4}$/)

  await dapp.see('Is it yours')
  expect(await dapp.text()).toContain(account)
  const type = (value: string) => dapp.evaluate(`(() => { const i = document.querySelector('#digits'); i.value = '${value}'; i.form.requestSubmit() })()`)
  await type(digits === '0000' ? '1111' : '0000')
  await dapp.see('You have 2 tries left')
  await type(digits)
  await dapp.see('Your phone is connected')

  await dapp.press('Ask my phone to sign')
  await phone.see('Hello from Tryst')
  await phone.press('Sign')
  await dapp.see('Signed by your account. This page checked it')

  const chain = createPublicClient({ transport: http(urls.rpc) })
  const address = `0x${account.slice(2)}` as const
  await createTestClient({ mode: 'anvil', transport: http(urls.rpc) }).setBalance({ address, value: parseEther('1') })
  await dapp.press('Ask my phone to send 0.0001 test ETH')
  await phone.see('0.0001 ETH')
  await phone.see('works, using 21000 gas')
  await phone.press('Send')
  await dapp.see('Done: it’s on the chain')
  expect(await chain.getTransactionCount({ address })).toBe(1)

  await dapp.press('Ask my phone to sign')
  await phone.see('Sign a message')
  await phone.press('Reject')
  await dapp.see('You said no on your phone. Nothing was signed')

  // A reload keeps the connection, on both sides.
  await Promise.all([dapp.view.navigate(urls.dapp), phone.view.navigate(urls.wallet)])
  await dapp.see('Your phone is connected')
  await dapp.press('Ask my phone to sign')
  await phone.press('Sign')
  await dapp.see('Signed by your account')

  await phone.press('Disconnect')
  await dapp.see('The phone disconnected')
})
