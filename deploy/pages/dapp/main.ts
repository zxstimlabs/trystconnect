import { encodeQR } from 'qr'
import { formatEther, hexToBigInt, isHex, toHex, verifyMessage } from 'viem'
import { z } from 'zod'
import { pairingLink, parsePairing } from '../../../src/core/uri'
import { TrystDapp, TrystError } from '../../../src/dapp'
import { ProviderRpcError, TrystProvider } from '../../../src/dapp/provider'
import { CHAIN, CHAIN_NAME, FAUCETS, RELAY, RPC, transactionPage, WALLET } from '../shared/config'
import { byId, copyButton, countDown, countdown, h, link, messageOf, whileVisible } from '../shared/dom'
import { webStore } from '../shared/web-store'
import { recorder } from './recorder'

// The dapp's page: connects a wallet on a phone, then asks it for a signature
// and a payment on a test network.

// A name of one's own may answer without https too, and nothing here works or is safe that way.
if (!isSecureContext) location.replace(`https:${location.href.slice(location.protocol.length)}`)

// zod compiles its checks with eval when it can. The page's rules forbid that.
z.config({ jitless: true })

const AMOUNT = '0.0001'
const TRIES = 3

const stage = byId('stage')
const dapp = new TrystDapp({ store: webStore('tryst-dapp'), relay: RELAY, dapp: { kind: 'site', name: 'Tryst demo', origin: location.origin }, fetch: recorder(byId('sent')) })
const provider = new TrystProvider({ dapp, askDigits, chains: [CHAIN], rpc: { [CHAIN]: RPC } })

const show = (...content: (Node | string)[]) => stage.replaceChildren(...content)
const button = (label: string, onclick: () => void, kind = 'main') => h('button', { type: 'button', class: kind, onclick }, label)

function showStart(problem?: string): void {
  show(
    h('h1', {}, 'Connect a wallet on your phone'),
    h('p', {}, 'Scan a code, type 4 digits, and approve from your phone. There is nothing to install and no account to make.'),
    problem ? h('p', { class: 'problem' }, problem) : '',
    button('Show the code', () => void connect()),
  )
}

/** A QR code as one shape, dark on white whatever the page's colors: cameras need that. */
function qrCode(text: string): HTMLElement {
  const grid = encodeQR(text, 'raw', { ecc: 'low', border: 2 })
  const path = grid.flatMap((cells, y) => cells.map((dark, x) => (dark ? `M${x} ${y}h1v1h-1z` : ''))).join('')
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', `0 0 ${grid.length} ${grid.length}`)
  svg.setAttribute('role', 'img')
  svg.setAttribute('aria-label', 'The code to scan with your phone')
  svg.setAttribute('shape-rendering', 'crispEdges')
  const shape = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  shape.setAttribute('d', path)
  svg.append(shape)
  return h('div', { class: 'qr' }, svg)
}

let attempts = 0

async function connect(): Promise<void> {
  attempts = 0
  const stop = new AbortController()
  show(h('p', { class: 'waiting' }, 'Making a code…'))
  provider.once('display_uri', (uri) => {
    const { code, expiresAt } = parsePairing(uri)
    const page = pairingLink(WALLET, code)
    show(
      h('h1', {}, 'Scan this with your phone'),
      h('div', { class: 'scan' },
        qrCode(page),
        h('div', {},
          h('ol', { class: 'steps' }, h('li', {}, 'Point your phone’s camera at the code.'), h('li', {}, 'Open the link. It’s a demo wallet, right in the browser.'), h('li', {}, 'Tap “Connect”, and come back here with the 4 digits it shows.')),
          h('p', { class: 'soft' }, 'Works once, for ', countdown(expiresAt), '. Keep it to yourself until then.'),
          h('p', { class: 'soft' }, 'No phone at hand? ', link(page, 'Open the wallet in a new tab'), '.'),
        ),
      ),
      h('div', { class: 'row' }, copyButton(uri, 'Copy the code as text'), button('Cancel', () => stop.abort(), 'quiet')),
    )
  })
  try {
    await provider.connect({ signal: stop.signal })
    showConnected()
  } catch (error) {
    showStart(stop.signal.aborted ? undefined : messageOf(error instanceof ProviderRpcError && error.cause instanceof TrystError ? error.cause : error))
  }
}

/** Asks for what the phone shows. Somebody else may have scanned the code first, and only the person's own phone has the right digits. */
function askDigits(accounts: readonly string[]): Promise<string | null> {
  const left = TRIES - attempts++
  return new Promise((resolve) => {
    const input = h('input', { id: 'digits', inputmode: 'numeric', autocomplete: 'off', pattern: '[0-9]{4}', maxlength: 4, required: true, 'aria-describedby': 'why' })
    const form = h('form', { class: 'digits' }, h('label', { for: 'digits' }, 'The 4 digits on your phone'), h('div', { class: 'row' }, input, h('button', { class: 'main' }, 'Connect')))
    form.addEventListener('submit', (event) => {
      event.preventDefault()
      resolve(input.value)
    })
    show(
      h('h1', {}, 'A wallet answered. Is it yours?'),
      h('p', { class: 'address' }, accounts.join(', ')),
      left < TRIES ? h('p', { class: 'problem' }, `Those aren't the digits. You have ${left} ${left === 1 ? 'try' : 'tries'} left.`) : '',
      form,
      h('p', { id: 'why', class: 'soft' }, 'Somebody else could have scanned the code before you. Only your own phone shows the right digits.'),
      button('My phone shows no digits', () => resolve(null), 'quiet'),
    )
    input.focus()
  })
}

function showConnected(): void {
  const [account = ''] = provider.accounts
  const balance = h('span', { class: 'number' }, '…')
  const done = h('ol', { class: 'done' })
  const message = h('input', { id: 'message', value: 'Hello from Tryst', maxlength: 200 })
  const ask = (title: string, run: (say: (...content: (Node | string)[]) => void) => Promise<void>) => {
    const text = h('div', {}, 'Look at your phone…')
    const item = h('li', { class: 'waiting' }, h('strong', {}, title), text)
    done.prepend(item)
    void run((...content) => text.replaceChildren(...content)).then(
      () => (item.className = 'good'),
      (error: unknown) => {
        item.className = 'bad'
        text.replaceChildren(problemOf(error))
      },
    )
  }
  const sign = () => {
    const text = message.value
    ask(`Sign “${text}”`, async (say) => {
      const signature = await provider.request({ method: 'personal_sign', params: [toHex(text), account] })
      const right = isHex(signature) && isHex(account) && (await verifyMessage({ address: account, message: text, signature }))
      if (!right) throw new Error("The phone answered, but the signature isn't this account's")
      say('Signed by your account. This page checked it.', h('code', {}, signature))
    })
  }
  const pay = () =>
    ask(`Send ${AMOUNT} test ETH to yourself`, async (say) => {
      const hash = await provider.request({ method: 'eth_sendTransaction', params: [{ from: account, to: account, value: toHex(100_000_000_000_000n) }] })
      if (typeof hash !== 'string') throw new Error('The phone answered without a transaction')
      const see = () => link(transactionPage(hash), 'See it on BaseScan')
      say('Sent. Waiting for the network… ', see())
      say((await mined(hash)) ? 'Done: it’s on the chain. ' : 'Sent, but the network hasn’t confirmed it yet. ', see())
      void refresh()
    })
  const refresh = async () => {
    const wei = await provider.request({ method: 'eth_getBalance', params: [account, 'latest'] }).catch(() => null)
    balance.textContent = isHex(wei) ? `${formatEther(hexToBigInt(wei)).slice(0, 10)} test ETH` : 'unknown'
  }
  show(
    h('h1', {}, 'Your phone is connected'),
    h('p', { class: 'address' }, account),
    h('p', { class: 'soft' }, `${CHAIN_NAME}, `, balance, '. Payments need a little test ETH: ', link(FAUCETS, 'get some for free'), '.'),
    h('div', { class: 'action' }, h('label', { for: 'message' }, 'A message to sign'), h('div', { class: 'row' }, message, button('Ask my phone to sign', sign))),
    h('div', { class: 'action' }, button(`Ask my phone to send ${AMOUNT} test ETH`, pay)),
    done,
    button('Disconnect', () => void provider.disconnect().then(() => showStart(), (error: unknown) => showStart(messageOf(error))), 'quiet'),
  )
  void refresh()
}

/** What to tell the person. When it isn't certain that nothing was sent, it says so. */
function problemOf(error: unknown): string {
  const cause = error instanceof ProviderRpcError && error.cause instanceof TrystError ? error.cause : null
  if (cause?.code === 'USER_REJECTED') return 'You said no on your phone. Nothing was signed.'
  if (cause?.requestId) return `${cause.message}. Your phone may still have done it, so look there before you try again.`
  return cause?.message ?? messageOf(error)
}

/** Waits up to a minute for a transaction to be on the chain. */
async function mined(hash: string): Promise<boolean> {
  for (let i = 0; i < 30; i++) {
    const receipt = await provider.request({ method: 'eth_getTransactionReceipt', params: [hash] }).catch(() => null)
    if (receipt) return true
    await new Promise((resolve) => setTimeout(resolve, 2000))
  }
  return false
}

provider.on('disconnect', () => showStart('The phone disconnected.'))
countDown()

// A connection from before a reload goes on.
if (await provider.restore()) showConnected()
else showStart()

whileVisible(async (signal) => {
  while (!signal.aborted) {
    const session = provider.session
    // Hears when the phone disconnects.
    if (session) await dapp.listen(session.id, { signal }).catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
})
