# Tryst

An open, privacy-first protocol for connecting dapps to wallets on another device. The dapp shows a code, the wallet scans it, and from then on the dapp can ask the wallet to sign and send. A relay carries the messages and can't read them. Anyone can run one, with no accounts and no project id.

> **This is a prototype, and nobody has audited it.** Don't use it with real money. It's for test accounts and test networks only, and the protocol will change.

## Try it

You need [Bun](https://bun.sh) and [Foundry](https://getfoundry.sh)'s Anvil. After `bun install`, run each of these in its own terminal:

```sh
anvil --chain-id 8453     # a test chain on this computer
bun run relay             # the relay, at http://127.0.0.1:8787
bun run wallet            # a wallet in the terminal, with Anvil's test accounts
bun run try               # a small dapp
```

1. Copy the `tryst:` code from the last one into the wallet, and answer `yes 1`.
2. The wallet shows 4 digits. Type them in the dapp.
3. The dapp asks for a signature, then to send 0.01 test ETH. Answer each with `yes` or `no` and its number.

The digits make sure it's your wallet that was connected, not one of someone who saw the code ([why](docs/pairing-check.md)).

## Try it with a phone

`deploy/` puts a relay and two pages online: a dapp, and a wallet that opens in the phone's browser. You scan a code, type 4 digits, and approve a signature and a payment on a test network. There are several places to deploy to, this computer and Cloudflare among them: see [docs/deploy.md](docs/deploy.md).

## What's here

| Folder | What it is |
|---|---|
| [docs/spec.md](docs/spec.md) | The protocol, with [test vectors](docs/vectors.json). The rest of the design is in [docs/](docs/README.md) |
| `src/core` | What both sides share: codes, keys, sealing, mailboxes, messages |
| `src/dapp` | The dapp's library, an EIP-1193 provider, and QR codes for terminals |
| `src/wallet` | The wallet's library. It never sees a key: your code signs |
| `src/relay` | The relay, as a Bun server and as a Cloudflare Worker |
| `src/test-wallet` | The terminal wallet. It sends only to an Anvil on this computer |
| `deploy` | A script for each place to deploy to, and the two pages |

## Development

```sh
bun run test          # no network. The whole path needs Anvil, and is skipped without it
bun run typecheck
bun run lint
bun run vectors       # after a change to the protocol: rewrites docs/vectors.json
```

## Licence

None yet, so for now you may read this code but not use it.
