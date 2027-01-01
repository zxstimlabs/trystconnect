# Privacy

This review checks the design against ETHnym's mission:

- **Self-custody.**
- **No backend.** The web wallet is a static app with "no backend server … keys never leave your device".
- **Local history.** Activity stays on the device (IndexedDB).
- **The user's choice of RPC.**
- **Verified builds.** The CLI checks release provenance.
- **No backups off the device.** Android sets `allowBackup=false`.

The method: list everyone who could learn something, see what each learns, and cut it down.

## Decided

On 2026-12-07:

1. **The trystconnect relay runs separately from the RPC** (rpc.zxstim.com): separate infrastructure and no shared logs. Otherwise, a request delivered through the relay followed seconds later by a broadcast from the same IP would link dapp, device and address. **Open:** whether the push service also runs separately from the relay.
2. **The relay doesn't learn the dapp's origin, but the wallet can verify it** (see [origin.md](origin.md)).
3. **Privacy mode ships at launch** (see [Privacy mode](#privacy-mode)).
4. **Notifications use generic text** ("Request waiting") by default; details are opt-in. Android apps with notification access read every notification, watches mirror them, and lock screens show them.

## A claim that was wrong

The design said "ETHnym never learns which dapps a user visits". That's true of the push path, but:

- **The default relay sees the dapp's `Origin` header.** Browsers send it on every cross-origin fetch and `EventSource`, and most dapps will keep ETHnym's default relay. Decision 2 fixes this.
- **A relay run by the dapp names the dapp to the push service,** because the wake call comes from `relay.thatdapp.xyz`. The proposal to register wake URLs only on the wallet's own relay list fixes this.

## Who learns what

| Who | As first designed | After the proposed fixes |
|---|---|---|
| Relay (ETHnym by default) | Both IPs, the dapp's origin, one topic reused for weeks, message sizes (which reveal sign vs send, and approve vs reject), the wake URL's host (which names the wallet vendor) | Both IPs and timing; in privacy mode, neither IP |
| Push service | Device token, the topic and message id on every wake, the relay's host (which can name the dapp) | Device token, timing, the host of a shared relay |
| Apple and Google | "The ETHnym app got a push at time t" | Same; unavoidable on iOS unless push is off |
| Dapp | Address, when the user answers, wallet name and version | Address, when the user answers |
| Scripts on the dapp's page | The `tryst:` URI (a bearer pairing key) | Same, limited by a short expiry and single use |
| Network observer | The relay's host, message sizes, timing | Padded sizes |
| Wallet's RPC (rpc.zxstim.com by default) | Address and IP seconds after each delivery; with simulation, the transaction before signing | Joinable with the relay's logs only if the two share logs (decision 1) |
| Lock screen and other apps | Notification text | Generic text |

## Proposed fixes: wire format

These change the protocol, so settle them before the spec is frozen.

1. **Hide the dapp's origin from the relay.** *(Decided in principle; the method is proposed.)* The relay has no use for the origin: there's no projectId, and a script outside a browser can fake it anyway.
   - Relays reply `Access-Control-Allow-Origin: *`, without credentials.
   - The dapp library runs its transport in a sandboxed iframe (an opaque origin) and sends no referrer, so the relay sees `Origin: null`.
   - If the dapp's content security policy blocks the iframe, fall back to the normal origin and say so.
2. **The wake call carries nothing.** Sending `{topic, message id}` gives the push service the session's identity, and the topic is the mailbox's read key. Instead:
   - The relay POSTs an empty body to the wake URL.
   - The URL holds a token sealed to the push service, containing the device token and an expiry, and random for each topic.
   - The push service keeps no state and can't link two topics to one device.
   - The device maps the token back to its topic.
3. **Separate the read key from the topic, and keep both out of URLs.** `EventSource` can't send headers, so it forces the key into the URL, where proxies and access logs record it.
   - Read through fetch streaming, which every current browser supports, with the key in a header.
   - Keep `EventSource` as the last fallback.
4. **Pad messages to fixed size buckets,** and pad each reply to its request's bucket, so the relay can't tell sign from send, or approve from reject.
5. **Reveal addresses only after the key exchange.** The key in the QR code is a bearer secret: screen shares, live streams and scripts on the page can all read it.
   - The approval that lists the accounts is encrypted with keys from the X25519 exchange, not the QR key.
   - Each pairing is used once and never reused.
6. **Same-device links put the pairing data in the URL fragment.** If the app isn't installed and the link opens ETHnym's fallback page, the browser never sends the fragment to the server.
7. **The dapp library talks to nothing but the relay.**
   - No remote wallet list, fonts, icons or telemetry. WalletConnect's modal fetches its wallet list from Reown.
   - Read-only RPC calls use the dapp's own endpoints (wagmi passes them in) and never an ETHnym default.

## Proposed fixes: deployment and wallet behaviour

8. **Publish a page per service saying what it sees,** for the relay, the push service and the RPC.
9. **Relay storage and logs:**
   - Messages in memory, or `bun:sqlite` with `secure_delete`; Redis with persistence off.
   - No access logs. `Bun.serve` writes none, but a Caddy or nginx proxy in front would.
   - Rate limiting on IP hashes, salted with a daily salt kept only in memory.
   - No TLS-terminating CDN in front of the default relay, unless that is disclosed, since it would see everything the relay sees.
10. **Rotate session topics per time period** (topic = H(key, period)), and keep default sessions short. A leaked database or a subpoena of stored data then can't link weeks of traffic. Live IP logging still could.
11. **Wallet behaviour:**
    - **Don't fetch dapp icons.** A fetch tells the dapp's server the user's IP and that the request arrived. Phishing defence already prefers showing the domain.
    - **Match scam lists locally,** against a downloaded copy of MetaMask's eth-phishing-detect list. Never look up one domain at a time.
    - **Simulate transactions through the user's own RPC** (`eth_call` / `eth_simulateV1`). Never use a third-party simulation API, which would see every transaction, including the rejected ones.
    - **Send a generic User-Agent from the native apps.** URLSession's default names the app, its version and the Darwin build.
    - **Share only the account the user picks,** and send as little wallet metadata to the dapp as possible, with no version.
12. **Register wake URLs only on relays in the wallet's own relay list.** Sessions on other relays work only while the app is open.
13. **Run several default relays, by different operators.**

## Privacy mode

**Decided:** it ships at launch. What that commits to:

- **OHTTP (RFC 9458) for sending and polling.**
  - The Tryst relay sees the encrypted request but not the IP. A separate OHTTP relay sees the IP but nothing else.
  - **Open:** who runs the OHTTP relay. It must not be ETHnym, or it hides nothing. Cloudflare and Fastly sell this service, or a partner could run one.
  - OHTTP carries one request and one response at a time, so there's no SSE stream. Privacy mode uses long polling and one-shot polling, and is slower.
  - Relays publish their OHTTP key configuration (RFC 9540).
- **Tor.**
  - The relay gets a `.onion` address.
  - Ordinary browsers can't reach `.onion` addresses (only Tor Browser can), so dapps use OHTTP.
  - **Open:** whether the launch offers the `.onion` address only to clients that already have Tor (Tor Browser, and the CLI through a local Tor), or builds Tor (Arti) into the mobile apps. Proposed: the former, with built-in Tor later.
- **Abuse control.** The relay sees no client IPs, so per-IP limits move to the OHTTP relay, plus proof-of-work per message. Tor onion services have proof-of-work built in.
- **Push.** Off by default on iOS in privacy mode, because Apple sees push timing. On Android, UnifiedPush where available.
- **Origin verification.** The companion extension works in privacy mode. The passkey path goes through a tunnel run by Apple or Google, so in privacy mode it is off or carries a warning (see [origin.md](origin.md)).
- **Padding** is mandatory.

## Does anything undercut "no backend"?

No dependency does, only defaults:

- **Web wallet.** Stays backend-free if it gets requests only while it's open, with no Web Push. The relay is a pipe the dapp picked, like an RPC. The README wording needs updating, to something like "no server holds your keys or reads your requests; relays carry only sealed messages, and you choose them".
- **Extension.** Dapps in the same browser connect through EIP-6963 injection, with no relay.
- **CLI.** Uses one-shot polling, with no push.
- **Mobile.** The push service is the only ETHnym server needed, and only to wake the app. Every flow works without it.
- **Dapp.** Works with any relay. The default relay concentrates metadata but isn't a dependency (fixes 8 and 13).

## What remains

These leaks remain after the fixes:

- **Outside privacy mode, the relay sees both IPs and timing.** That links the user's laptop to their phone, and their open sessions to each other.
- **Apple and Google see push timing.** Governments ask for push metadata: after Senator Wyden's December 2023 letter, Apple began requiring a judge's order.
- **The dapp sees the address and when the user answers.**
- **A verified origin proves which site made a request, not that the site is honest.** In December 2023, the compromised Ledger Connect Kit script ran on real dapp domains, so clear signing and simulation still matter.
