# Tryst design

Tryst (URI scheme `tryst:`) is an open, privacy-first protocol for connecting dapps to wallets across devices. It replaces WalletConnect. ETHnym's wallets are the first to speak it, and the name is neutral so that other wallets can adopt it.

**Status:** a working prototype of the core: pairing, sessions, signing and sending, with a relay, a dapp library and a wallet library. Nobody has audited it. The design isn't settled: what the prototype chose for itself is in [prototype-choices.md](prototype-choices.md).

| Doc | What's in it |
|---|---|
| [overview.md](overview.md) | The problem, goals, scope, methods and the five parts |
| [transport.md](transport.md) | Mailboxes, the HTTP transport, relay hosting, waking the mobile wallet |
| [privacy.md](privacy.md) | Who learns what, the fixes, privacy mode, the "no backend" check |
| [origin.md](origin.md) | Dapp identity: hiding the origin from the relay and verifying it for the wallet |
| [compatibility.md](compatibility.md) | The drop-in replacement for `@walletconnect/ethereum-provider`, and the licence rules |
| [spec.md](spec.md) | The protocol as the prototype does it, version 0, with test vectors in [vectors.json](vectors.json) |
| [prototype-choices.md](prototype-choices.md) | What the prototype chose where the design was open. **For the user to confirm** |
| [pairing-check.md](pairing-check.md) | Proposal: the person types 4 digits, so a stranger can't take their place |
| [deploy.md](deploy.md) | Where a relay can be deployed, and the two pages that show it working |
| [cli-integration.md](cli-integration.md) | The interface that ETHmetal's CLI uses |

Each item carries a label:

- **Decided**: chosen, don't reopen without a reason.
- **Proposed**: recommended, not yet decided.
- **Open**: needs a decision or research.
- **Unverified**: a fact to check before relying on it.

## Decision log

| Date | Decision | Where |
|---|---|---|
| 2026-12-07 | EVM only, on six chains: Ethereum, Arbitrum One, Base and their Sepolia testnets | [overview](overview.md#scope) |
| 2026-12-07 | Method tiers: what's supported, what's dropped | [overview](overview.md#methods) |
| 2026-12-07 | HTTP transport: POST to send, SSE to read, long poll and one-shot poll as fallbacks. No WebSockets | [transport](transport.md) |
| 2026-12-07 | Mobile wake-up through an opaque wake URL and the wallet vendor's own push service | [transport](transport.md#waking-the-mobile-wallet) |
| 2026-12-07 | Relay is a minimal Bun server. No accounts, no projectId. Anyone can host one | [transport](transport.md#relay-hosting) |
| 2026-12-07 | No vendor or registry "verified" badge | [origin](origin.md) |
| 2026-12-07 | The trystconnect relay runs separately from the RPC (rpc.zxstim.com) | [privacy](privacy.md#decided) |
| 2026-12-07 | Hide the dapp's origin from the relay, but let the wallet verify it | [privacy](privacy.md#decided), [origin](origin.md) |
| 2026-12-07 | Privacy mode ships at launch | [privacy](privacy.md#privacy-mode) |
| 2026-12-07 | Generic notification text by default; details are opt-in | [privacy](privacy.md#decided) |

## Open decisions

1. Is the companion extension the launch path for a verified origin? ([origin](origin.md#recommendation))
2. Who runs the OHTTP relay at launch: a commercial service or a partner? ([privacy](privacy.md#privacy-mode))
3. Tor at launch: a `.onion` address only for clients that already have Tor, or Tor built into the mobile apps? ([privacy](privacy.md#privacy-mode))
4. Does the push service also run separately from the relay? ([privacy](privacy.md#decided))
5. The privacy review's proposed fixes, which haven't been ruled on yet. ([privacy](privacy.md#proposed-fixes-wire-format)) The prototype builds the wire-format ones that apply outside a browser.
6. The prototype's own choices. ([prototype-choices](prototype-choices.md))

## Next steps

1. Settle the open decisions.
2. Run the passkey spike ([origin](origin.md#passkey-spike)).
3. Settle [the spec](spec.md) for version 1, and have it reviewed by someone who does this for a living. The Swift and Kotlin libraries get built from it.
4. Later, a proof of concept of the drop-in package, plus RainbowKit and ConnectKit test apps.
