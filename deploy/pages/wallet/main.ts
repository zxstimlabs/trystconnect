import { createPublicClient, formatEther, http, isHex, type PublicClient } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { baseSepolia } from 'viem/chains'
import { z } from 'zod'
import { describePairing, describeRequest, type Shown } from '../../../src/test-wallet/describe'
import { signRequest } from '../../../src/test-wallet/sign'
import { type PairingRequest, type Session, TrystError, TrystWallet, type WaitingRequest, type WalletEvent } from '../../../src/wallet'
import { CHAIN, CHAIN_NAME, FAUCETS, RPC, transactionPage } from '../shared/config'
import { byId, copyButton, countDown, countdown, h, link, messageOf, whileVisible } from '../shared/dom'
import { webStore } from '../shared/web-store'

// The wallet's page, for a phone's browser. Its key is made here and holds test
// money only. What's on the screen always comes from the wallet's stored
// state, not from events: another tab may have heard them.

// zod compiles its checks with eval when it can. The page's rules forbid that.
z.config({ jitless: true })

const KEY = 'tryst-wallet-key'
/** How long a new prompt ignores taps: a finger may be on its way to what was there before. */
const SETTLE = 700

const saved = localStorage.getItem(KEY)
const key = isHex(saved) ? saved : generatePrivateKey()
if (key !== saved) localStorage.setItem(KEY, key)
const account = privateKeyToAccount(key)

const client: PublicClient = createPublicClient({ transport: http(RPC) })
const connect = async (chain: number) => {
  if (chain !== CHAIN) throw new TrystError('WRONG_CHAIN', `This wallet only has ${CHAIN_NAME}`)
  return { client, chain: baseSepolia }
}

const STORE = 'tryst-wallet'
const wallet = new TrystWallet({ store: webStore(STORE) })

let pairing: PairingRequest | null = null
/** The prompt on the screen, so that a render doesn't replace it under someone's finger. */
let showing = ''

const notice = (...content: (Node | string)[]) => byId('notice').replaceChildren(...(content.length ? [h('p', {}, ...content)] : []))
const nameOf = ({ dapp }: Session | PairingRequest) => (dapp.kind === 'site' ? new URL(dapp.origin).host : `“${dapp.name}”`)

/** Puts a question on the screen, unless it's there already. */
function prompt(id: string, ...content: (Node | string)[]): void {
  if (showing === id) return
  showing = id
  const buttons = content.flatMap((node) => (node instanceof HTMLElement ? [...node.querySelectorAll('button')] : []))
  for (const button of buttons) button.disabled = true
  setTimeout(() => buttons.forEach((button) => (button.disabled = false)), SETTLE)
  byId('prompt').replaceChildren(...(content.length ? [h('div', { class: 'card' }, ...content)] : []))
  if (content.length) scrollTo({ top: 0 })
}

/** Two buttons. Both stop working once one is used. */
function choice(yes: string | null, onYes: () => Promise<void>, onNo: () => Promise<void>): HTMLElement {
  const run = (action: () => Promise<void>) => () => {
    for (const button of row.querySelectorAll('button')) button.disabled = true
    void action()
      .catch((error: unknown) => notice(messageOf(error)))
      .finally(() => void render())
  }
  const row = h('div', { class: 'choice' }, h('button', { type: 'button', class: 'no', onclick: run(onNo) }, 'Reject'), yes ? h('button', { type: 'button', class: 'main', onclick: run(onYes) }, yes) : null)
  return row
}

const details = ({ rows }: Shown) =>
  h('dl', {}, ...rows.flatMap(({ name, value }) => (name ? (value ? [h('dt', {}, name), h('dd', { class: value.startsWith('FAILS') ? 'problem' : '' }, value)] : [h('dt', {}, name)]) : [h('dd', { class: 'block' }, value)])))

function askToConnect(asking: PairingRequest): void {
  const possible = asking.chains.includes(CHAIN)
  prompt(
    `pairing ${asking.expiresAt} ${asking.pairing.proposalId}`,
    h('h1', {}, `Connect to ${nameOf(asking)}?`),
    details(describePairing(asking, account.address)),
    possible ? h('p', { class: 'soft' }, 'Nothing can be signed without asking you again. The code works for ', countdown(asking.expiresAt), '.') : h('p', { class: 'problem' }, `It wants other networks. This wallet only has ${CHAIN_NAME}.`),
    choice(
      possible ? 'Connect' : null,
      async () => {
        pairing = null
        await wallet.approve(asking, { accounts: [account.address], chains: [CHAIN] })
      },
      async () => {
        pairing = null
        await wallet.reject(asking)
        notice('You said no. Nothing is connected.')
      },
    ),
  )
}

async function askToSign(request: WaitingRequest): Promise<void> {
  const id = `request ${request.id}`
  if (showing === id) return
  const shown = await describeRequest(request, connect)
  const paying = request.request.method === 'eth_sendTransaction'
  // It may be gone: looking at the chain takes a moment.
  if (!(await wallet.requests()).some((r) => r.id === request.id)) return
  prompt(
    id,
    h('h1', {}, shown.title),
    details(shown),
    h('p', { class: 'soft' }, 'Expires in ', countdown(request.expiresAt), '.'),
    choice(
      paying ? 'Send' : 'Sign',
      async () => {
        const result = await wallet.approveRequest(request.id, (r) => signRequest(r, account, RPC, connect))
        if (paying && result) notice('Sent. ', link(transactionPage(result), 'See it on BaseScan'))
        else notice('Signed.')
        void showBalance()
      },
      async () => {
        await wallet.rejectRequest(request.id)
        notice('You said no. Nothing was signed.')
      },
    ),
  )
}

async function render(): Promise<void> {
  const [sessions, requests] = await Promise.all([wallet.sessions(), wallet.requests()])
  const waiting = sessions.find((s) => !s.confirmed)
  const digits = sessions.find((s) => s.digits)
  const [request] = requests
  if (pairing) askToConnect(pairing)
  else if (request) await askToSign(request)
  else if (digits) prompt(`digits ${digits.id}`, h('h1', {}, 'Type these digits'), h('p', { class: 'code' }, digits.digits ?? ''), h('p', {}, `Type them in ${nameOf(digits)}, and nowhere else. After that, its requests show up here.`))
  else if (waiting) prompt(`waiting ${waiting.id}`, h('p', { class: 'waiting' }, `Waiting for ${nameOf(waiting)}…`))
  else prompt('')
  showHome(sessions)
}

const balance = h('span', { class: 'number' }, '…')
async function showBalance(): Promise<void> {
  const wei = await client.getBalance({ address: account.address }).catch(() => null)
  balance.textContent = wei === null ? 'unknown' : `${formatEther(wei).slice(0, 10)} test ETH`
}

function showHome(sessions: readonly Session[]): void {
  byId('home').replaceChildren(
    h('h2', {}, 'Your test account'),
    h('p', { class: 'address' }, account.address),
    h('p', {}, `${CHAIN_NAME}: `, balance),
    h('div', { class: 'row' }, copyButton(account.address, 'Copy the address'), h('span', {}, link(FAUCETS, 'Get free test ETH'))),
    h('h2', {}, 'Connections'),
    ...(sessions.length
      ? sessions.map((s) =>
          h('div', { class: 'row connection' }, h('span', {}, nameOf(s)), h('button', { type: 'button', class: 'quiet', onclick: () => void wallet.disconnect(s.id).then(() => notice(`Disconnected from ${nameOf(s)}.`), (error: unknown) => notice(messageOf(error))).finally(() => void render()) }, 'Disconnect')),
        )
      : [h('p', { class: 'soft' }, 'None yet. Scan the code on the dapp’s page with your phone’s camera, or paste it:'), pasteForm()]),
  )
}

function pasteForm(): HTMLElement {
  const input = h('input', { id: 'code', 'aria-label': 'A tryst: code', placeholder: 'tryst:…', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false' })
  const form = h('form', { class: 'row' }, input, h('button', {}, 'Open'))
  form.addEventListener('submit', (event) => {
    event.preventDefault()
    void open(input.value)
  })
  return form
}

async function open(code: string): Promise<void> {
  notice('Reading the code…')
  try {
    pairing = await wallet.open(code)
    notice()
  } catch (error) {
    notice(messageOf(error))
  }
  await render()
}

function heard(event: WalletEvent): void {
  if (event.type === 'not-connected') notice(event.reason === 'another-wallet' ? `NOT connected. ${nameOf(event.session)} took another wallet’s answer. If that wasn’t you, someone else saw the code: cancel there and make a new one.` : `${nameOf(event.session)} never confirmed, so it isn’t connected. Make a new code there.`)
  else if (event.type === 'disconnected') notice(`${nameOf(event.session)} disconnected.`)
  else if (event.type === 'withdrawn') notice(event.reason === 'expired' ? 'A request ran out of time. Nothing was signed.' : 'The dapp took its request back. Nothing was signed.')
  else notice()
  void render()
}

/** The code comes after the # in the link that was scanned. It's taken out of the address bar at once, so it isn't kept in the history. */
function openFromLink(): void {
  const code = location.hash.slice(1)
  if (!code) return
  history.replaceState(null, '', location.pathname)
  void open(`tryst:${code}`)
}

countDown()
addEventListener('hashchange', openFromLink)
// Another tab changed something.
addEventListener('storage', (event) => {
  if (event.key === STORE) void render()
})
await render()
openFromLink()
whileVisible(async (signal) => {
  await render()
  void showBalance()
  await wallet.listen({ signal, onEvent: heard, onStatus: (status) => notice(status.type === 'relay-lost' ? 'The relay doesn’t answer. Trying again…' : '') })
})
