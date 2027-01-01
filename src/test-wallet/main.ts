#!/usr/bin/env bun
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { sqliteStore } from '../core/sqlite-store'
import { type PairingRequest, TrystWallet, type WaitingRequest } from '../wallet'
import { connectAnvil, localRpc, testAccount } from './chain'
import { showPairing, showRequest, showSession } from './show'
import { signRequest } from './sign'

// `bun run wallet`: a wallet for trying Tryst, in a terminal. It has Anvil's
// published test accounts and sends to an Anvil on this computer, nothing
// else. It shows each request in full and does nothing until a person types
// "yes" and the request's number: the number, because a request can expire
// and another take its place while someone is typing.

const { values } = parseArgs({
  options: {
    rpc: { type: 'string', default: 'http://127.0.0.1:8545' },
    account: { type: 'string', default: '0' },
    store: { type: 'string', default: join(import.meta.dir, '../../scratch/test-wallet.db') },
  },
})

const rpc = localRpc(values.rpc)
const account = testAccount(Number(values.account))
if (values.store !== ':memory:') mkdirSync(dirname(values.store), { recursive: true })
const wallet = new TrystWallet({ store: sqliteStore(values.store) })

type Question = { number: number; kind: 'pairing'; pairing: PairingRequest } | { number: number; kind: 'request'; request: WaitingRequest }
const questions: Question[] = []
let count = 0
const say = (...lines: string[]) => console.log(lines.join('\n'))

/** Shows the oldest open question. The others wait their turn. */
async function ask(): Promise<void> {
  const [question] = questions
  if (!question) return
  const lines = question.kind === 'pairing' ? showPairing(question.pairing, account.address) : await showRequest(question.request, rpc)
  say('', `── ${question.number}. ${lines[0] ?? ''}`, ...lines.slice(1), `Type "yes ${question.number}" or "no ${question.number}"`)
}

async function add(question: (number: number) => Question): Promise<void> {
  questions.push(question(++count))
  if (questions.length === 1) await ask()
}

async function drop(question: Question): Promise<void> {
  const first = questions[0] === question
  questions.splice(questions.indexOf(question), 1)
  if (first) await ask()
}

const sign = (request: WaitingRequest) => signRequest(request, account, rpc, (chain) => connectAnvil(rpc, chain))

async function answer(yes: boolean, number: number): Promise<void> {
  const question = questions[0]
  if (question?.number !== number) return say(question ? `The open question is number ${question.number}` : 'Nothing is waiting for an answer')
  try {
    if (question.kind === 'pairing') {
      if (yes) {
        await wallet.approve(question.pairing, { accounts: [account.address] })
        say('Answered. Waiting for the dapp to confirm…')
      } else {
        await wallet.reject(question.pairing)
        say('Rejected.')
      }
    } else if (yes) {
      const result = await wallet.approveRequest(question.request.id, sign)
      say(result === null ? 'Done.' : `Done: ${result}`)
    } else {
      await wallet.rejectRequest(question.request.id)
      say('Rejected.')
    }
  } catch (error) {
    say(`That didn't work: ${error instanceof Error ? error.message : String(error)}`)
  }
  await drop(question)
}

async function command(line: string): Promise<void> {
  const text = line.trim()
  const reply = /^(yes|no)\s+(\d+)$/i.exec(text)
  if (reply) return answer(reply[1]?.toLowerCase() === 'yes', Number(reply[2]))
  if (/^(tryst:|https:)/i.test(text)) {
    const pairing = await wallet.open(text)
    return add((number) => ({ number, kind: 'pairing', pairing }))
  }
  const sessions = await wallet.sessions()
  if (text === 'list') return say(...(sessions.length ? sessions.map((s, i) => `${i + 1}. ${showSession(s)}`) : ['Nothing is connected.']))
  const ending = /^disconnect\s+(\d+)$/.exec(text)
  if (ending) {
    const session = sessions[Number(ending[1]) - 1]
    if (!session) return say(`There is no connection ${ending[1]}. Type "list" to see them`)
    const { dappTold } = await wallet.disconnect(session.id)
    return say(dappTold ? 'Disconnected.' : "Disconnected here. The relay doesn't answer, so the dapp doesn't know yet.")
  }
  if (text) say('Paste a tryst: code to connect. Other commands: yes N, no N, list, disconnect N. Ctrl-C to stop.')
}

const stop = new AbortController()
process.on('SIGINT', () => {
  stop.abort()
  process.exit(0)
})

say('Tryst test wallet (prototype, not audited). Test accounts and Anvil only.', `Account ${account.address}`, `Anvil at ${rpc}`, 'Paste a tryst: code to connect.')

// What came before a restart is still waiting.
for (const request of await wallet.requests()) await add((number) => ({ number, kind: 'request', request }))

const listening = wallet.listen({
  signal: stop.signal,
  onStatus: (status) => say(status.type === 'relay-lost' ? `${status.error.message}. Trying again…` : 'The relay is back.'),
  onEvent: (event) => {
    switch (event.type) {
      case 'request':
        void add((number) => ({ number, kind: 'request', request: event.request }))
        break
      case 'withdrawn': {
        const question = questions.find((q) => q.kind === 'request' && q.request.id === event.requestId)
        if (question) {
          say(`Request ${question.number} is gone: ${event.reason}.`)
          void drop(question)
        }
        break
      }
      case 'connected':
        say('', `Connected. Type these digits in ${describe(event.session)}:  ${event.session.digits ?? ''}`, "Type them nowhere else. Requests show up here.")
        break
      case 'not-connected':
        say(
          '',
          `NOT connected to ${describe(event.session)}.`,
          event.reason === 'another-wallet' ? "It took another wallet's answer. If that wasn't yours, someone else saw the code: disconnect in the dapp, and make a new code." : 'It never confirmed. Make a new code there and try again.',
        )
        break
      case 'disconnected':
        say(`${describe(event.session)} disconnected.`)
        break
    }
  },
})

function describe(session: Parameters<typeof showSession>[0]): string {
  return session.dapp.kind === 'site' ? new URL(session.dapp.origin).host : `"${session.dapp.name}"`
}

for await (const line of console) {
  await command(line).catch((error: unknown) => say(error instanceof Error ? error.message : String(error)))
}

// Nobody is left to ask.
stop.abort()
await listening
