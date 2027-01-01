# Tryst in ETHmetal's CLI

The agreement between this repo and `ethmetal-cli` on the dapp library's interface. This repo owns the library; ethmetal-cli owns its commands and wording. **Status: draft 3. The library works like this.** ethmetal-cli agreed to draft 2. Draft 3 adds the digits the person types after connecting, and what ethmetal-cli asked for: notes on requests, request ids in `onStep`, and answers in `requests()`. Everything here is a prototype choice.

## What ETHmetal gets

Today a write comes out as a `Plan`: unsigned transactions to copy into a wallet. With Tryst, the CLI asks a connected wallet to sign and send each one, and gets the hash back. ETHmetal stays keyless. What it stores is a session: keys that let it *ask* that wallet, never sign.

## Getting the library

Nothing is published. On a branch of ethmetal-cli, never its main:

```sh
bun add trystconnect@file:../trystconnect --backend=copyfile
bun install --backend=copyfile                 # again after a change here
```

Without `--backend=copyfile`, Bun makes hard links: an edit in either folder changes both, even a half-saved one.

It's plain TypeScript with five dependencies (noble's ciphers, curves and hashes, at the versions viem already brings, plus zod and qr), so `bun build --compile` bundles it. Import from `trystconnect/dapp` and `trystconnect/dapp/terminal`.

## The interface

```ts
import { TrystDapp, TrystError } from 'trystconnect/dapp'
import { qrForTerminal } from 'trystconnect/dapp/terminal'

const tryst = new TrystDapp({
  store,                                        // yours or ours, see below
  relay: 'http://127.0.0.1:8787',               // for new pairings; sessions remember theirs
  dapp: { kind: 'program', name: 'ETHmetal CLI' },
})
```

### Connect

```ts
const pairing = await tryst.pair({ chains: [1, 42161, 8453] })
pairing.uri         // tryst:0?k=…  Show it as text and as qrForTerminal(pairing.uri)
pairing.expiresAt   // milliseconds, 5 minutes from now
pairing.id          // to come back to it from another process

const session = await tryst.waitForWallet(pairing.id, { signal, timeoutMs, onStatus })
const maybe = await tryst.checkPairing(pairing.id)      // one-shot: a session, or null for "not yet"
await tryst.cancelPairing(pairing.id)

await tryst.confirm(session.id, digits)                 // the session, now usable
```

**A wallet answered, but it may not be the user's.** Whoever sees the code, on a shared screen or a stream, can answer it first with their own wallet. So a new session has `confirmed: false`, and asking it for anything throws `NOT_CONFIRMED`. The CLI has to:

1. **Show the connected address in full,** never shortened, and say that it may not be theirs yet.
2. **Ask for the 4 digits their wallet now shows,** and pass them to `confirm()`. Only the wallet that was connected shows any. The user's own wallet says "NOT connected" if another one got there first.
3. **Offer a way to say "that's not my wallet",** and call `disconnect()`.
4. **Use the address for nothing before that:** don't store it as the account, show its balances or build a plan for it.

| `confirm()` | Meaning |
|---|---|
| returns the session | The digits are right |
| throws `WRONG_CODE`, `retryable: true` | Wrong or empty: ask again. It also sends the wallet its digits again, in case the relay lost them |
| throws `WRONG_CODE`, `retryable: false` | Wrong three times: the session is over. Make a new code |

Without a terminal, the digits can come in a later command, such as `ethmetal connect --digits 4821`. An agent has to get them from the person: nothing else can know them. Why it works this way: [pairing-check.md](pairing-check.md).

### Sessions

```ts
await tryst.sessions()              // [{ id, accounts, chains, relay, createdAt, expiresAt, confirmed }]
await tryst.refresh(session.id)     // one-shot: did the wallet disconnect, or change accounts or chain?
await tryst.disconnect(session.id)  // { walletTold: boolean }: false when the relay is down
await tryst.forget()                // deletes everything here, also what can't be read. Wallets aren't told
```

### Ask the wallet

```ts
const hash = await tryst.request(session.id, {
  chain: 8453,
  method: 'eth_sendTransaction',
  params: [{ from, to, value: '0x…', data: '0x…' }],
}, { signal, timeoutMs, onStatus })

// The same in two halves, for an agent that shouldn't block:
const { id, expiresAt } = await tryst.start(session.id, { chain, method, params }, { note: 'Send 0.5 ETH to alice' })
const answer = await tryst.check(id)    // { state: 'waiting' | 'expired' } or { state: 'answered', result }; throws what the wallet refused it with
await tryst.wait(id, { signal, timeoutMs, onStatus })   // or wait for it now, from any process
const outcome = await tryst.cancel(id)  // see "Cancel"
await tryst.requests()                  // open and recent ones, for a "pending" command
// [{ id, session, chain, method, note, createdAt, expiresAt, state, answer }]
//   state:  'waiting' | 'expired' | 'answered'
//   answer: { result } | { code, message } | null
```

`note` is for your own lists. It stays in the store and never goes to the wallet, which has to work out for itself what a transaction does.

Send `from`, `to`, `value` and `data`. Leave out the nonce and fees: the wallet sets them when the person approves, which may be minutes later. `gas` is a hint.

### Several steps

```ts
const hashes = await tryst.sendSteps(session.id, {
  chain,
  steps: [{ transaction: approve, note: 'Approve USDC' }, { transaction: swap }],
  mined: async (hash, step, signal) => { /* wait for the receipt on your own RPC; throw if it reverted */ },
  onStep,   // { step, of, requestId, state: 'asking' } or { step, of, requestId, state: 'sent' | 'mined', hash }
}, { signal, timeoutMs, onStatus })
```

`onStep` has the `requestId` as soon as a step is asked for, so a command that gets killed has already printed what to check.

Each step is asked for only once the one before it is mined, so the wallet can simulate it. If a step is refused, or `mined` throws, nothing after it is asked for. The error is a `StepError`, a `TrystError` with `step`, the `hashes` sent so far, and the `cause`. Its code is the cause's, or `STEP_FAILED` when `mined` threw. `mined` also runs after the last step.

If a command stops between two steps, don't resume the old plan: build a new one. Once the approval is mined, a new plan has no approval step.

## Waiting never hangs

- Every wait ends by itself: at the pairing's or request's expiry (5 minutes), at `timeoutMs`, or when `signal` aborts.
- `timeoutMs` ends the wait, not the request: it throws `STILL_WAITING` with the `requestId`, and `check(requestId)` can pick up the answer for a day.
- Nothing in the library reads stdin, writes to the terminal or keeps the process alive afterwards.

**Without a terminal,** I suggest: `connect` prints the URI and pairing id and returns at once, a `--wait <seconds>` option waits, and a send waits up to its expiry unless told otherwise. That's yours to decide.

## Progress

`onStatus` gets one of these. The words are yours:

| `type` | When |
|---|---|
| `waiting` | The pairing or request is on the relay. Carries `expiresAt`, and a request's `requestId` |
| `relay-lost` | The relay stopped answering; trying again. Carries the error |
| `relay-back` | It answers again |

## Cancel

Aborting `signal` cancels the request at the wallet too, then throws. What it throws matters, because the person may already have approved:

| `cancel()` returns | `request()` throws or returns | Meaning |
|---|---|---|
| `{ state: 'cancelled' }` | throws `CANCELLED` | The wallet confirmed it: nothing was signed |
| `{ state: 'answered', result }` | returns the result | Too late: it was already sent, and here's the hash |
| `{ state: 'unknown', expiresAt }` | throws `STILL_WAITING` | No word from the wallet in 3 seconds. It can't be approved after `expiresAt` |

## Errors

`TrystError` has `code`, `message` (a sentence for a person), `retryable` and sometimes `requestId`. The codes are stable:

| Code | Meaning |
|---|---|
| `USER_REJECTED` | The person said no, to the connection or the request, or disconnected while it was waiting |
| `REQUEST_EXPIRED`, `PAIRING_EXPIRED` | Nobody answered in time |
| `STEP_FAILED` | In `sendSteps`, `mined` threw |
| `NOT_CONFIRMED` | The digits haven't been typed yet |
| `WRONG_CODE` | They're not the ones the connected wallet shows |
| `NOT_CONNECTED` | No such session, it expired, or the wallet disconnected |
| `RELAY_UNREACHABLE` | Couldn't reach the relay |
| `RELAY_REFUSED` | The relay turned the request down for good. That isn't proof that the wallet didn't get it, so there's a `requestId` |
| `WRONG_CHAIN`, `WRONG_ACCOUNT` | The session doesn't cover that chain or account |
| `CANCELLED`, `STILL_WAITING` | See above |
| `WALLET_ERROR` | Approved, then the wallet failed, such as not enough ETH. The message says why |
| `OUTCOME_UNKNOWN` | The wallet stopped halfway, or the connection ended before its answer came. Look at the account before asking again |
| `UNSUPPORTED_METHOD`, `INVALID_PARAMS`, `PAIRING_INVALID`, `PAIRING_USED`, `PAIRING_NOT_FOUND`, `NOT_FOUND`, `STORAGE_ERROR` | Programming or storage problems |

**The one rule about retrying:** an error with a `requestId` means the outcome isn't certain. The wallet may have sent the transaction, or may still. Never send again before `check(requestId)` says it's safe. `OUTCOME_UNKNOWN` has one too, but checking won't tell more: look at the account. Any other error means nothing was signed, except a `StepError` with `hashes`: those were sent.

## Storage

The library keeps one JSON document: pairings, sessions, open requests. Give it a place to put it:

```ts
type Store = {
  // Reads, changes and writes back with no other writer in between. `change` is synchronous.
  update<T>(change: (document: string | null) => { next?: string | undefined; result: T }): Promise<T> | T
}
```

`transact()` over a `tryst` document in `ethmetal.db` fits this. Or use `sqliteStore(path)` from `trystconnect/sqlite-store`, which keeps its own file. The document holds the session's keys, so keep it 0600 and out of exports. Two commands can wait on one session at once.

A document from another version of the library gives `STORAGE_ERROR`. `forget()` deletes it, and the person disconnects in the wallet and connects again.

## For the joint test

- `bun run relay` here serves `http://127.0.0.1:8787`.
- `bun run wallet` is the test wallet. It only takes an RPC on this computer.
- Run Anvil with a chain ETHmetal knows: `anvil --chain-id 8453`, and point both at it (`--rpc http://127.0.0.1:8545`).
- For swaps, Anvil needs a fork: `anvil --fork-url <a server that keeps old state> --chain-id 8453`. Searching every pool on a new fork takes minutes, and ETHmetal waits 10 seconds, so read prices from the live chain and send everything else to Anvil.
- Send to a fresh address. On a fork, Anvil's own accounts have code that passes on any ETH they get, because their keys are public and somebody set that up on the real chain.

**Run on 2027-01-01, passed.** ETHmetal's compiled program (`tryst` branch, 303c17f), this relay and this test wallet, as separate programs on a fork of Base. Each result was checked on the chain:

| Step | Result |
| --- | --- |
| Connect with the code and the digits | Connected |
| Send 0.1 ETH | It arrived |
| Refuse a send | Nothing was sent |
| Swap 0.5 ETH to USDC | 789.49 USDC arrived |
| Approve, then swap 100 USDC to ETH | Both mined, in order |
| Revoke | The allowance is 0 |
| The relay stops while the wallet approves, and comes back empty | Sent once, and ETHmetal got the hash |
| Approve after ETHmetal stopped waiting | `requests check` found the hash |
| Ctrl-C while the wallet asks | The prompt went away, and nothing was sent |
| Disconnect in the wallet while it asks | Refused, and nothing was sent |

ETHmetal's prices came from the live chain, read only.

## What ethmetal-cli decided

- **Store:** its own, a `tryst` document in `ethmetal.db`.
- **Account:** connecting sets the account to the wallet's first one, once the digits are confirmed. If a plan's `from` isn't an account the session shares, ethmetal refuses before asking.
- **Commands:** writes keep printing unsigned transactions, and `--sign` asks the connected wallet instead.
