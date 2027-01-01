# Drop-in compatibility

## Goal

Dapps that use wagmi, RainbowKit or ConnectKit should switch to Tryst by aliasing `@walletconnect/ethereum-provider` to the Tryst package in `package.json` overrides, with little or no code change. A native wagmi connector and a RainbowKit wallet entry come alongside it for dapps that opt in.

## The contract

This is what wagmi, RainbowKit and ConnectKit touch on `@walletconnect/ethereum-provider`. It comes from earlier research, so recheck it against the sources when building.

- **`static init(opts)`** must restore a saved session before it resolves, because wagmi's `isAuthorized` reads `provider.accounts`.
- **`connect({ optionalChains, pairingTopic? })`** emits `display_uri`, and resolves when the wallet approves.
- **Methods:** `enable()`, `disconnect()`, `request()`.
- **Properties:** `accounts`, `chainId`, `session.namespaces.eip155.accounts` (in CAIP-10 format), `events.setMaxListeners`.
- **Listeners:** `on`, `once` and `removeListener`.
  - RainbowKit calls `provider.once('display_uri')` directly.
  - ConnectKit listens for `message` on `connector.emitter`.
- **Events:** `connect`, `disconnect`, `session_delete`, `accountsChanged`, `chainChanged`.
- **Errors wagmi matches by regex:** `/(user rejected|connection request reset)/i`, and `/No matching key/i` on disconnect.
- **`showQrModal: true`** must show the package's own modal.
- **ConnectKit specifics:** it reads `provider.rpc.projectId`, and its QR code only works for the connector id `walletConnect`.
- **Option names must stay compatible,** because wagmi derives its parameter types from `init()`.

## Tryst additions

- **`relayUrl` option.** wagmi passes connector options into `init()`, so this one option moves a dapp off ETHnym's default relay.
- **Read-only RPC.** Use the RPC map the dapp passes in (wagmi builds it from the dapp's transports), or a fixed public default per chain. Never an ETHnym default, and never a metered gateway.
- **No network calls except to the relay** (see [privacy.md](privacy.md#proposed-fixes-wire-format), fix 7).

## Licence

**Decided:**

- **Clean-room.** Never copy code from, or depend on, any `@walletconnect/*` or `@reown/*` package.
  - Versions up to 2.21.8 are Apache-2.0.
  - From 2.21.9 (20 August 2025), they use Reown's "WalletConnect Community License". It assigns derivative works to Reown, requires connecting to Reown's gateway, and charges above 500 monthly active users.
- **Learn the interface from the callers.** Use the source of wagmi, RainbowKit and ConnectKit (all MIT) and latrine (MIT). Reproduce only the surface those callers touch.
- **Keep the "WalletConnect" name out of user-facing UI.** The `walletConnect` connector id is only a technical identifier.
- **Get a legal review** before publishing an API-compatible package.

## References

- [wagmi's WalletConnect connector](https://github.com/wevm/wagmi/blob/main/packages/connectors/src/walletConnect.ts)
- [RainbowKit](https://github.com/rainbow-me/rainbowkit)
- [ConnectKit](https://github.com/family/connectkit)
- [latrine](https://github.com/hazae41/latrine), an MIT WalletConnect v2 client
