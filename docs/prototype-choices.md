# Prototype choices

The prototype needed answers that the design hadn't settled. These are the answers it uses. **None of them is decided:** each needs the user's yes, or a different answer. The design's own decisions are in [README.md](README.md#decision-log).

## Worth a real decision

| Choice | Why | If it changes |
|---|---|---|
| **The person types 4 digits after connecting** ([pairing-check.md](pairing-check.md)) | Whoever sees the code can answer it first | Changes pairing in the protocol |
| **A program is always "Not verified"** ([origin.md](origin.md#dapps-outside-a-browser)) | Nothing can vouch for a CLI | Wallet text only |
| **X25519, HKDF-SHA256, ChaCha20-Poly1305 and Ed25519**, no choice of algorithm | Every platform has them: noble in JavaScript, CryptoKit in Swift, Tink or BouncyCastle in Kotlin. Without a choice, nothing can be downgraded | New version number |
| **No new keys during a session.** Someone who takes a device's keys can read that session's recorded messages | A session lasts a week, and renewing keys when either side may be offline for days is complex | Would be a big change, so it's best settled before version 1 |
| **Both mailbox keys in the POST body**, not in a header as privacy.md proposes | Same privacy. Browsers send no extra CORS request first, and OHTTP wraps it more easily | Relay and clients |
| **No `EventSource` fallback**, though privacy.md keeps one | It forces the key into the URL. Long polling already covers networks that break streams | Small addition |
| **Sessions last 7 days, 30 at most** | Short enough that a forgotten one ends | A number |

## Wire format

- **Version 0.** It's in the code, the key labels and the relay's paths, so nothing made now can be taken for version 1.
- **Topic = hash of the read key's hash and a signing key.** The sender signs each message, so a relay can refuse junk without accounts, and knowing a topic gives nothing.
- **Two sets of mailboxes per session,** one per direction, changing every day at midnight UTC (privacy.md, fix 10).
- **Sizes of 4, 16, 64 and 256 KiB** (fix 4). An answer takes its request's size.
- **Every message has its own key,** made from a random id. No counters, so a program that crashes can't reuse one.
- **Error codes are words,** not numbers. The EIP-1193 provider turns them into the numbers dapps expect.
- **`wake` and `/v0/wake` are reserved** for push. Nothing uses them.

## Behaviour

- **Times:** a code and a request last 5 minutes, and an answer waits a day.
- **The first valid answer to a code wins,** and the dapp leaves word of which it was.
- **The wallet asks once and answers once.** If it was cut off after an approval, it says the outcome is unknown and never tries again.
- **The wallet sets the nonce and the fees.** What the dapp sends is a hint.
- **A transaction with a field nobody knows is refused,** since the field may change what it does.
- **A switch to a chain the session has is instant.** For another of the six, the wallet asks.
- **The wallet may move a session to its own relay,** but only while pairing.
- **A dapp hears "unknown" more often than it has to.** If a relay refuses a request, or a session ends first, nobody can be sure, and a false "nothing was sent" could make someone pay twice.
- **Disconnecting in the wallet is a no** to whatever was waiting.
- **Limits in the wallet:** 20 sessions, 16 waiting requests per session, and 2 MiB of kept answers per session (about 380 requests a day).
- **Limits in the relay:** 64 messages and 1 MiB per mailbox, 256 MiB in all. Per IP address: 240 requests a minute, 32 open reads, and 32 KiB of new messages a minute after a first 4 MiB. Many people behind one address share these, so a public relay may want other numbers.

## Deploying

Details are in [deploy.md](deploy.md).

- **The relay also runs on Cloudflare,** next to the Bun server and with the same protocol: one Durable Object, with everything in memory and nothing stored. It's for showing Tryst, not a proposal for the default relay.
- **The dapp's page and the wallet's page are on separate addresses,** so that one can't read the other's key.
- **The wallet's page keeps its key in the browser, unprotected.** That's fine for test money, and for nothing else.

## Not built, and still wanted

- **Hiding a site's origin with a sandboxed iframe** (fix 1). It only matters in a browser. So a relay does learn which site uses it from the dapp's page in `deploy/`, which says so.
- Push, OHTTP and Tor, passkeys, the companion extension, the drop-in package, Tier 2 methods, Swift and Kotlin.

## About the repo

- **One package with several entry points** (`trystconnect/dapp`, `/wallet`, `/relay`…). Simple while it's private.
- **Saved connections don't survive a change of their format yet.** The library says it can't read them, and `forget()` deletes them. Recommended: a version number and conversion from the first published version on, not for the prototype.
- **Publishing, when it's time.** Recommended: publish `@zxstimlabs/tryst`, or another name under an npm organisation the user owns, from CI on a tag, with npm's provenance. The plain name `tryst` is taken on npm; `trystconnect` was free on 2027-01-01. Keep it 0.x until version 1 of the protocol has been audited. Until then, ethmetal-cli can't ship Tryst in a release, because its CI can't install a package from a folder on this Mac.
- **Licence.** There is none yet, so nobody else may use this code. Recommended: MIT, as in ethmetal-cli and ethnym-cli, with the spec under CC BY 4.0. Apache-2.0 is the alternative if an explicit patent grant matters: other wallets are meant to implement this.
