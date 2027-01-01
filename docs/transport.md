# Transport and relay

## Mailboxes

**Decided.**

- There is one mailbox per topic: an append-only log with a time limit.
- Messages get sequential ids, which serve as cursors.
- Delivery is at-least-once, and receivers drop duplicates by id.
- An optional ack deletes a message early.

## Sending and reading

**Decided.** HTTP only, no WebSockets.

- **Send:** a POST with a message id the sender picks, so a retry can't create a duplicate.
- **Read:** SSE over several topics at once, resuming with `Last-Event-ID`.
- **Fallbacks:**
  1. Long poll, holding the request for about 25 s.
  2. One-shot poll: after a push wake, on tab focus, and in the CLI.

**Rule:** hold a connection only while someone is waiting for an answer or looking at the screen. The dapp drops its stream when the tab is hidden, and the wallet streams only while it's in the foreground.

**Known costs:**

- Long polling has overhead, so SSE comes first.
- `EventSource` can't send headers, so the topic doubles as the access key, and POSTs are signed. The alternative is SSE read through fetch streaming.
- It needs HTTP/2.
- Proxies that buffer responses need heartbeats.
- One stream covering several topics links those topics to one client.

**Proposed changes** (see [privacy.md](privacy.md#proposed-fixes-wire-format)):

- Separate the read key from the topic, and keep both out of URLs.
- Read through fetch streaming, with the key in a header; `EventSource` is only the last fallback.
- Pad every message to a fixed size bucket.
- Rotate session topics per time period.
- Make every request a standalone POST, so it can travel over OHTTP in privacy mode.

## Relay hosting

**Decided.**

- **Software:** a minimal Bun server with no framework: `Bun.serve` routes, `bun:sqlite` on one machine, and Bun's built-in Redis client for several machines.
- **No accounts and no projectId.** Abuse is handled by limits per IP and per topic, plus caps on message size, storage time and message count.
- **End-to-end encryption,** so relays can't read or change requests.

**Proposed** (see [privacy.md](privacy.md#proposed-fixes-deployment-and-wallet-behaviour)):

- Messages in memory, or `bun:sqlite` with `secure_delete`; Redis with persistence off.
- No access logs, including from any proxy in front.
- Rate limiting on IP hashes, salted with a daily salt kept only in memory.
- No TLS-terminating CDN in front of the default relay, unless that is disclosed.
- In privacy mode, per-IP limits move to the OHTTP relay, plus proof-of-work.

## Who picks the relay

**Decided.**

- **Anyone can host a relay.**
- **The dapp picks the pairing relay.** It goes in the QR code.
- **Sessions can move** to a relay the dapp or the wallet chooses.
- **ETHnym runs a public default relay** and its own push service. The relay runs separately from the RPC (rpc.zxstim.com).
- **Dapps can switch relays in one line.** wagmi passes connector options into `init()`, so a `relayUrl` option moves a dapp on the drop-in path off ETHnym's default relay.

**Proposed:** several default relays run by different operators, with the dapp library choosing among them, so that ETHnym doesn't become the point where all the metadata collects.

## Waking the mobile wallet

**Decided** (option A):

1. The wallet registers an opaque wake URL for each topic.
2. When a message flagged "needs the user" arrives, the relay POSTs `{topic, message id}` to that URL.
3. The wallet vendor's own push service (ETHnym runs one) sends a visible APNs or FCM notification, marked time-sensitive on iOS.
4. The device fetches and decrypts the content itself, in an iOS Notification Service Extension or an Android push handler. Apple, Google and the push service see no content.

Around that:

- **Android without Google services:** UnifiedPush.
- **While the app is open,** the SSE stream makes the request sheet appear over any screen.
- **On the same device,** universal links do the job and no push is needed.
- **The dapp never calls the push service,** so the push service never learns which dapps a user visits. That holds only if the push service also doesn't learn the relay's host or the topic (see below).

**Proposed changes** (see [privacy.md](privacy.md#proposed-fixes-wire-format)):

- **Empty wake body.** The relay POSTs nothing: no topic and no message id.
- **Sealed wake URL.** The URL holds a token sealed to the push service, containing the device token and an expiry, and random for each topic.
  - The push service keeps no state.
  - Nobody can link two topics' wake URLs to one device.
  - The device maps the token back to its topic and polls from its cursor.
- **Trusted relays only.** The wallet registers wake URLs only on relays in its own relay list, so a relay run by a dapp can't reveal that dapp to the push service.
- **Push spam.** The push service rate-limits per device token, because a leaked wake URL could be used to send repeated notifications.
- **Web Push as the wake interface.** Use RFC 8030, with payloads encrypted per RFC 8291. UnifiedPush endpoints accept it, so Android users could point the relay straight at their own push distributor. ETHnym's push service would offer the same interface in front of APNs and FCM.
- **Every flow works without push.** Without it, the app gets requests only while it's open.
