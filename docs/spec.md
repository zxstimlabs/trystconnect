# Tryst protocol, version 0

> **This is a prototype. Nobody has audited it.** Don't use it with real money. Version 0 will change without notice, and nothing has to stay compatible with it. The real protocol starts at version 1.

This is what the code in `src/` does, in enough detail to write another implementation. [vectors.json](vectors.json) has worked examples of everything here, and `test/vectors.test.ts` checks them against a second implementation written from this page.

The choices behind it are in [prototype-choices.md](prototype-choices.md). Most of them still need the user's decision.

## Who takes part

- **The dapp** asks. It may be a website, or a program such as a CLI. It holds no wallet keys.
- **The wallet** shows each request to a person, and signs or sends if they approve.
- **The relay** holds sealed messages in mailboxes until they're read. Either side may run one, or use someone else's. Neither has to trust it.

## Notation

- `||` joins bytes. Text is UTF-8. `u32` and `u64` are big-endian.
- `label(x)` is the text `tryst/0 ` followed by `x`.
- `Extract(salt, key)` and `Expand(root, info)` are HKDF-SHA256's two steps. `Expand` always gives 32 bytes.
- `derive(root, name, context)` is `Expand(root, label(name) || context)`. The context is empty unless shown.
- In JSON and in codes, binary values are base64url without padding. A reader refuses any other spelling of the same bytes.
- Times inside messages and codes are unix seconds.
- The algorithms are X25519, HKDF-SHA256, SHA-256, ChaCha20-Poly1305 (RFC 8439) and Ed25519.

## The pairing code

```
tryst:0?k=<dapp's public key>&x=<expiry>&r=<relay>
```

| Part | Meaning |
|---|---|
| `0` | The version. A reader refuses any other |
| `k` | The dapp's X25519 public key, 32 bytes, made for this pairing |
| `x` | When the code stops working: 5 minutes after it's made |
| `r` | The relay. Without `://` it means https. `http://` is allowed only for `localhost`, `127.0.0.1` and `[::1]` |

- Each parameter appears once. Readers ignore parameters they don't know.
- The **code** is everything after `tryst:`. Both sides hash it exactly as shown, so changing any part of it, known or not, stops the pairing.
- For a wallet on the same phone, the code goes in a web link after the `#`: `https://wallet.example/connect#0?k=…`. If a browser opens the link, it doesn't send that part to the server.
- **The code is a secret until it's used.** The public key in it is also what the pairing's mailbox keys come from, so it's never sent anywhere.

## Keys

Every key has one job, and each direction has its own.

| Key | Made from | What it's for | Who has it |
|---|---|---|---|
| `d`, `D` | Random X25519 pair, one per pairing | The dapp's half of the exchange. `D` is `k` in the code | `d`: the dapp, until the wallet answers. `D`: whoever sees the code |
| `w`, `W` | Random X25519 pair, one per answer | The wallet's half | `w`: the wallet, for a moment. `W`: also the relay |
| `P` | `Extract(label("pairing"), D)` | Root of the three below | Whoever sees the code |
| proposal message key | `derive(P, "proposal message")` | Seals the proposal | 〃 |
| proposal mailbox secret | `derive(P, "proposal mailbox")` | The mailbox the proposal is in | 〃 |
| answer mailbox secret | `derive(P, "answer mailbox")` | The mailbox the wallet's answer goes in | 〃 |
| `S` | `Extract(T, X25519(w, D))`, which equals `Extract(T, X25519(d, W))` | Root of the seven below. `T` is the transcript | The two devices |
| answer message key | `derive(S, "answer message")` | Seals the wallet's answer, with the accounts in it | 〃 |
| to-wallet message key | `derive(S, "to wallet message")` | Seals the dapp's messages | 〃 |
| to-wallet mailbox secret | `derive(S, "to wallet mailbox")` | The mailboxes they go in | 〃 |
| to-dapp message key | `derive(S, "to dapp message")` | Seals the wallet's messages | 〃 |
| to-dapp mailbox secret | `derive(S, "to dapp mailbox")` | The mailboxes they go in | 〃 |
| session id | First 16 bytes of `derive(S, "session id")` | Names the session on each device. Never sent | 〃 |
| check key | `derive(S, "check key")` | Gives the digits the person types ([the check](#the-check)) | 〃 |

The **transcript** is what both sides must agree on before their keys match:

```
T = SHA-256( label("transcript")
             || u32(length of code)          || code
             || u32(length of proposal id)   || proposal id
             || u32(length of proposal body) || proposal body, as the relay delivered it
             || u32(length of W)             || W )
```

An implementation must refuse a public key that makes the X25519 result all zeros. It deletes `d` as soon as it takes an answer, and `w` as soon as it has `S`.

## Sealing a message

A sealed message is an **id**, 16 random bytes, and a **body**.

```
one-message key = derive(message key, "one message", id)
plaintext       = u32(length of text) || text || zeros
body            = prefix || ChaCha20-Poly1305(one-message key, nonce = 12 zero bytes, no associated data, plaintext)
```

- `text` is JSON.
- The zeros fill the body up to exactly **4096, 16384, 65536 or 262144 bytes**, tag and prefix included: the smallest size that fits.
- An answer to a request takes at least its request's size, so the relay can't tell a signature from a send, or a yes from a no.
- The prefix is empty, except in the wallet's answer to a pairing, where it's `W`.
- An id must never be used for two different messages under one key. A message sent again is sent again byte for byte.

To open one: check that the size is standard, decrypt, check that the length fits and that every byte after the text is zero, then parse the JSON. If any step fails, ignore the message and carry on.

The nonce can be fixed because every message has its own key. A program that crashes has no counter to lose track of.

## Mailboxes

Messages go in mailboxes on the relay. Who may use one is settled without accounts.

```
read key   = derive(mailbox secret, "read key",  u64(period))
write seed = derive(mailbox secret, "write key", u64(period))     an Ed25519 seed; its public key is the write key
read hash  = SHA-256(read key)
topic      = SHA-256( label("topic") || read hash || write key )
```

- The relay knows a mailbox by its topic.
- A **reader** shows the read key and the write key. A **sender** shows the read hash and the write key, and signs the message. From either, the relay works out the topic. Knowing a topic lets nobody read or write it, and being able to send doesn't let anyone read.
- The **signature** is Ed25519, by the write seed, over `label("send") || topic || id || u32(ttl) || SHA-256(body)`.
- **Period** is `floor(unix time / 86400)`: a session's topics change every day at midnight UTC, so stored messages from different days can't be linked. Pairing mailboxes use period 0.
- **Which mailboxes to read:** yesterday's and today's, and tomorrow's from 5 minutes before midnight. None from before 5 minutes before the session began.

This hides links in what the relay *stores*. A relay that watches live can still link two days' topics, because one reader asks for both at once.

## The relay

Every request is a POST with a JSON body, and everything is in the body: no keys in URLs or headers. The relay ignores fields it doesn't know. It answers any origin (`Access-Control-Allow-Origin: *`, no cookies), and doesn't look at or store the origin.

A client sends no origin or referrer it can avoid, no cookies, and the same `User-Agent: tryst` for every program. It doesn't follow redirects.

### `POST /v0/send`

```json
{ "readHash": "…", "writeKey": "…", "id": "…", "ttl": 300, "body": "…", "signature": "…" }
```

- `ttl` is 1 to 86400 seconds.
- Answers `{ "duplicate": false }`, or `true` when this mailbox has had the id before. Then the first one stays.

### `POST /v0/read`

```json
{ "boxes": [{ "readKey": "…", "writeKey": "…", "after": "<cursor>" }], "wait": "now" }
```

- Up to 64 boxes, each once. Without `after`, it reads from the start.
- `wait` is `now`, `poll` (hold the request until something arrives, 25 seconds at most) or `stream`.
- `now` and `poll` answer `{ "messages": [{ "box": 0, "id": "…", "body": "…", "cursor": "…" }] }`, where `box` is the index in the request.
- One answer carries 1 MiB of bodies at most. If there was more, it also says `"more": true`, and the client reads again with the new cursors. A client stops reading an answer at 2 MiB.
- `stream` answers with server-sent events: a comment as soon as it opens, a comment every 15 seconds, and `data: <one message, as above>` for each message. A client reads it with fetch. If nothing comes through within 10 seconds of opening, it uses `poll`. It opens the stream again after 5 minutes at most, and the relay ends one after 10.
- However fast a relay answers, a client waits until a second has passed before it asks again.
- A **cursor** is the relay's own text, up to 64 characters. It names the mailbox's current log and a place in it. If the relay lost its mailboxes and started again, an old cursor reads from the start.

### `POST /v0/ack`

```json
{ "readKey": "…", "writeKey": "…", "ids": ["…"] }
```

Deletes messages early. The relay remembers their ids until they would have expired, so a late repeat isn't delivered. Answers `{ "deleted": 1 }`.

### Refusals

`{ "error": "<code>" }`, with an HTTP status:

| Code | Status | Try again? |
|---|---|---|
| `BAD_REQUEST` | 400 | No |
| `BAD_SIGNATURE` | 403 | No |
| `TOO_LARGE` | 413 | No |
| `MAILBOX_FULL` | 409 | No |
| `RATE_LIMITED` | 429 | Yes, later |
| `RELAY_FULL` | 507 | Yes, later |

Any other answer means the relay is down. A relay may cut off a request that's far too large without a code.

**A refusal proves nothing.** A relay can refuse a message and still deliver it. Only a connection that was never made shows that a message didn't arrive.

### What a relay must do

- Keep each mailbox's messages in the order they came, and delete them when their time is up.
- Limit the messages and bytes per mailbox, the bytes in all, and the requests, new bytes and open reads per IP address. The numbers are its own. Deleted messages mustn't count as messages held, or a busy session runs out of room for its answers.
- Keep no log of requests. For limits, keep only a hash of the address, with a salt that's in memory and changes every day.

## Pairing

1. **The dapp** makes `d` and `D`, and the code. It seals the proposal, posts it to the proposal mailbox, and then shows the code.

   ```json
   { "dapp": { "kind": "program", "name": "ETHmetal CLI" }, "chains": [1, 8453], "check": "…" }
   ```

   `check` is the hash of a random value that the dapp keeps to itself for now ([the check](#the-check)).

   `kind` is `program`, or `site` with an `origin`, which has to be https (or http on `localhost`). The wallet shows only its host. Either way it's only what the dapp says ([origin.md](origin.md#dapps-outside-a-browser)).

2. **The wallet** reads the code. It refuses one that has expired, that lasts more than 10 minutes from now, or that this wallet has answered before. Then it fetches the proposal. If the mailbox says an answer was taken (step 5), it refuses the code too. It shows the dapp as "Not verified", the chains, and the account it would share.

3. **The wallet** makes `w` and `W`, remembers the code as used, and posts one answer to the answer mailbox, sealed with the answer message key and with `W` in front:

   ```json
   { "ok": true, "accounts": ["0x…"], "chains": [8453], "expiresAt": 1799366400 }
   ```

   or `{ "ok": false }`, which looks the same to the relay. It isn't connected yet, and doesn't say so. `chains` are some or all of those asked for. An optional `relay` moves the session to another relay.

4. **The dapp** takes the first answer that opens, came before the expiry, and has only chains it asked for. It ignores the others. In one step it stores the session and deletes `d`, so a code gives one session at most.

5. **The dapp** posts `ready` on the new session, so the wallet knows its answer was taken. In the proposal mailbox it leaves `{ "taken": "<id of the answer it took>" }`, sealed with the proposal message key, for the wallets that weren't. It then deletes the proposal and the answer from the relay.

6. **The wallet** shows its digits. **The person** types them in the dapp.

Until the pairing is done, each side posts its message again, unchanged, whenever it reads again: the relay may have lost it.

**A wallet that has answered** reads its to-wallet mailboxes and the proposal mailbox. It ignores everything in the session but `ready` and `disconnect`, until a `ready` comes that matches the proposal. It drops the session, and says that it isn't connected, when `taken` names another answer, or when a minute has passed since the code expired. It deletes nothing from the proposal mailbox: other wallets read it too.

Anyone with the code can write a `taken`. So it can stop a wallet, but never tells one that it's connected: only `ready` does.

### The check

The first wallet to answer may not be the user's ([pairing-check.md](pairing-check.md)). So the person carries 4 digits from the wallet to the dapp:

```
value  = 16 random bytes, made by the dapp with the code
check  = SHA-256( label("check commitment") || value )           in the proposal
digits = u32(first 4 bytes of derive(check key, "check digits", value)) mod 10000, written with 4 digits
```

- The dapp sends the value in `ready`, and never before it has taken an answer.
- The wallet ignores a `ready` whose value doesn't match the proposal's `check`. Otherwise it shows the digits, until the first request comes.
- The dapp shows the connected accounts in full and asks for the digits. **Until they're right, it sends no request and doesn't use the accounts.** After three wrong tries it disconnects.

A session lasts until its `expiresAt`: 7 days, or up to 30 if the wallet chooses.

## Session messages

```json
{ "n": 3, "expiresAt": 1798761900, "content": { "type": "…" } }
```

`n` counts up from 0 in each direction. `expiresAt` is at most a day ahead.

| `type` | From | Fields | Meaning |
|---|---|---|---|
| `ready` | dapp | `check` | The dapp took this wallet's answer. Brings the value for the digits |
| `request` | dapp | `chain`, `method`, `params` | Asks for something. The message's id names the request |
| `cancel` | dapp | `request` | Takes a request back |
| `result` | wallet | `request`, `result` | The signature or hash, or `null` |
| `error` | wallet | `request`, `error: { code, message }` | It wasn't done |
| `accounts` | wallet | `accounts` | It shares these accounts from now on |
| `chain` | wallet | `chain` | It suggests this chain, and the session covers it |
| `disconnect` | either | | The session is over |

### Taking messages

The receiver ignores a message that doesn't open, has expired, or expires more than two days ahead. It then checks the id:

- **A new id:** it stores the id, and whatever the message changes, in one step.
- **An id it has seen:** it does nothing, except that a wallet that has answered this request posts the same answer again.

It keeps ids until the messages expire. A message that it can't handle counts as taken, so that one bad message can't keep the others from arriving. It may ignore new messages from a side that floods it. It takes the messages from one read in the order of `n`. It ignores an `accounts` or `chain` message whose `n` isn't higher than the last one it took: a relay that swaps two can't undo the newer.

### Requests

- **A request is done at most once.** The dapp posts the same sealed bytes until it's answered. The wallet asks the person once, and gives one answer.
- **The wallet marks a request as approved before it signs.** If it stops halfway, it never tries again: it answers `OUTCOME_UNKNOWN`. Once a request is approved, a no comes too late.
- **The dapp says "nothing was signed" only when that's certain:** the wallet said so, or the request never left. If the relay refused it, or the session ended first, the outcome is unknown.
- **A wallet that disconnects answers first:** `USER_REJECTED` for what was waiting, `OUTCOME_UNKNOWN` for what it's signing right now, then `disconnect`.
- **An expired request is never signed,** even if the person says yes a moment later. The expiry is checked again at that point. A wallet that was showing it answers `REQUEST_EXPIRED`.
- **A cancel** works until the person approves. The wallet answers the request with `CANCELLED`. After that, the request's own answer says what happened. A cancel that comes before its request stops it too.
- Answers last a day, or until the session ends, so a program that was stopped can fetch them later.
- A wallet lets each session have 16 requests waiting. It keeps only the parameters it checked, and ignores requests from a session whose answers fill 2 MiB.

### Methods

| Method | `params` |
|---|---|
| `personal_sign` | `[message as hex bytes, account]` |
| `eth_signTypedData_v4` | `[account, typed data as JSON text]` |
| `eth_sendTransaction` | `[{ from, to, value, data, gas, maxFeePerGas, maxPriorityFeePerGas, nonce, chainId }]`; only `from` is required, and `to` unless it creates a contract |
| `wallet_switchEthereumChain`, `wallet_addEthereumChain` | `[{ chainId }]` |

- Every request names its `chain`, so neither side keeps a "current chain" for the other.
- Both sides check a request: the dapp before sending, the wallet before showing it. The account and chain must be in the session. A chain inside the transaction or the typed data must be the request's.
- A transaction with a field that isn't in the table is refused, not trimmed: the field might change what it does.
- Typed data nests 32 levels deep at most.
- The wallet sets the nonce and the fees when the person approves. What the dapp sends is a hint.
- The dapp's library handles a switch to a chain the session has by itself. For another of Tryst's six chains it asks the wallet, and a yes adds the chain to the session.
- The library answers `eth_accounts`, `eth_requestAccounts` and `eth_chainId` itself. Calls that only read go to the dapp's own RPC, never to the wallet or the relay.

### Error codes in answers

`USER_REJECTED`, `REQUEST_EXPIRED`, `CANCELLED`, `WRONG_ACCOUNT`, `WRONG_CHAIN`, `UNSUPPORTED_METHOD`, `INVALID_PARAMS`, `WALLET_ERROR` (approved, then failed, and certainly not sent) and `OUTCOME_UNKNOWN` (it may have been sent). A reader takes a code it doesn't know as `OUTCOME_UNKNOWN`. `message` is for a person, and must not name the wallet's RPC or version. It's 300 characters at most, so that an error always fits the smallest size and looks like any other answer. The dapp cleans it before showing it.

## Security

### What it protects

| Attack | What happens | Tested in |
|---|---|---|
| The relay reads, changes, or moves a message to another id, session or direction | It doesn't open | `core.test.ts` |
| The relay repeats a message, now or after a restart | It's taken once | `core.test.ts`, `hostile-relay.test.ts` |
| The relay delivers messages in another order | Each is still taken once, and an old change doesn't undo a newer one | `core.test.ts`, `session.test.ts` |
| The relay sends a message back to its sender | It doesn't open: each direction has its own keys | `core.test.ts`, `hostile-relay.test.ts` |
| The relay answers nonsense, or something that unpacks to gigabytes | A coded error | `hostile-relay.test.ts`, `exhaustion.test.ts` |
| The relay says it refused a request, and delivers it. Or it holds an answer back and delivers the `disconnect` after it | The dapp says the outcome is unknown, and never that nothing was sent | `promises.test.ts` |
| A connected dapp sends the wallet something it can't handle, or a flood | The other dapps still get through | `exhaustion.test.ts` |
| A client of the relay asks for too much, or leaves too much | It's refused, and there's room for the others | `exhaustion.test.ts` |
| Someone photographs the code | They can't read the wallet's answer, or pose as the dapp | `pairing.test.ts` |
| They answer it first, with their own wallet | The user's wallet shows no digits and says it isn't connected. The dapp waits for digits that only the other wallet has | `pairing.test.ts` |
| They change the proposal | The transcripts differ, so nobody connects | `pairing.test.ts` |
| Someone sits between, with a code of their own | They can't choose what digits either side gets: 1 chance in 10,000 per code | `pairing.test.ts` |
| A code is used twice, or late | It's refused | `pairing.test.ts` |
| A weak public key | It's refused | `core.test.ts` |
| Someone who knows a topic reads or fills the mailbox | They need its keys | `relay.test.ts` |

### What it doesn't

- **Someone who has the code can spoil it,** by answering first or claiming another answer was taken. The person has to make a new one.
- **A person can be talked into typing someone else's digits.** The dapp shows the address in full for that reason.
- **The relay can drop or delay anything,** a disconnect included. The other side finds out when the session expires.
- **The relay sees both IP addresses, when messages pass, and their size class.** So it can link the two devices, and an open session's topics from day to day. Privacy mode is meant to hide the addresses, and isn't built.
- **Session keys don't change during a session.** Whoever takes them from a device can read that session's recorded messages, and pose as that device until it ends. They can't sign: a person still approves each request.
- **Deleting a key isn't guaranteed.** JavaScript can't wipe memory.
- **Many addresses together can still fill a relay** or keep it busy. A public one needs more than limits per address.
- **Nothing proves who the dapp is.** See [origin.md](origin.md).
- **Expiry relies on both devices' clocks.** One that's far off refuses good codes and requests.
- **A code can point a wallet at any https address,** and a wallet's answer can do the same to a dapp. The request that goes there says nothing useful, but it does go out.

## Left for later

- **Push:** `wake` in `/v0/send` and the path `/v0/wake` are reserved.
- **Proof of a site's origin:** a field next to `origin` in the proposal.
- **OHTTP:** every request except `stream` stands alone, so it can be wrapped.
- **Batch calls, sign-in with the connection, longer sessions:** new methods and message types. Readers ignore fields they don't know, and answer methods they don't know with `UNSUPPORTED_METHOD`.
- **Moving a session to another relay after pairing.**
