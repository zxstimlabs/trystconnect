# Overview

## The problem

WalletConnect connects dapps to wallets on other devices, but:

- **It's bloated.** The protocol itself is small. [latrine](https://github.com/hazae41/latrine), an MIT WalletConnect v2 client, is about 2,100 lines. The bloat is in the SDK and AppKit.
- **It locks you in through its infrastructure.** Every dapp needs a projectId. The relay, push (echo.walletconnect.com), Verify (verify.walletconnect.org), telemetry (pulse.walletconnect.org) and the default RPC (rpc.walletconnect.org) are all Reown's.
- **It costs money.** Reown's licence meters RPC calls and charges above 500 monthly active users.
- **It's no longer open source.** From 2.21.9 the packages use Reown's restrictive "Community License" (see [compatibility.md](compatibility.md#licence)).

## Goals

- **An open protocol** that any wallet or dapp can implement, with a neutral name.
- **Privacy first,** in line with ETHnym's mission: self-custody, with keys and activity staying on the device, and no backend the user depends on (see [privacy.md](privacy.md)).
- **No accounts or projectId.** Anyone can host a relay.
- **A drop-in for dapps.** wagmi, RainbowKit and ConnectKit dapps switch by aliasing `@walletconnect/ethereum-provider`, with little or no code change (see [compatibility.md](compatibility.md)).
- **ETHnym's wallets first:** web, browser extension, Swift (iOS and macOS), Android and the CLI.

## Scope

**Decided.** EVM only, limited to the chains ETHnym supports:

| Chain | Id |
|---|---|
| Ethereum | 1 |
| Arbitrum One | 42161 |
| Base | 8453 |
| Sepolia | 11155111 |
| Arbitrum Sepolia | 421614 |
| Base Sepolia | 84532 |

- The wallet uses a fixed asset list, so `wallet_watchAsset` is dropped.
- `wallet_switchEthereumChain` switches only among these six chains.
- `wallet_addEthereumChain` acts as a switch for these six and is rejected for any other chain.

## Methods

**Decided.** Taken from WalletConnect 2.21.1's surface.

**Tier 1**

- Connect, approve, disconnect
- `eth_requestAccounts`, `eth_accounts`
- `personal_sign`
- `eth_signTypedData_v4`
- `eth_sendTransaction`
- `wallet_switchEthereumChain`, `wallet_addEthereumChain` (within the scope above)
- Events: `accountsChanged`, `chainChanged`

**Tier 2**

- EIP-5792: `wallet_getCapabilities`, `wallet_sendCalls`, `wallet_getCallsStatus`, `wallet_showCallsStatus`
- Connect and sign in in one step
- Session extend and update

**Dropped**

- `eth_sign`, `eth_signTransaction`, `eth_sendRawTransaction`
- EIP-2255 permissions
- `registerOnboarding`, `scanQRCode`
- `wallet_watchAsset`

**Read-only calls never go to the wallet.** They go to the dapp's own RPC. WalletConnect sends them to rpc.walletconnect.org by default, and those are the metered calls in Reown's licence.

## The five parts

1. **Protocol spec and test vectors.** This is the real product; the Swift and Kotlin libraries get built from it.
2. **Relay.** Knows only topics and encrypted bytes (see [transport.md](transport.md)).
3. **Push service.** One per wallet vendor, run privately. It wakes the vendor's mobile apps.
4. **Dapp library:**
   - an EIP-1193 provider
   - a native wagmi connector
   - a RainbowKit wallet entry
   - a WalletConnect-compatible drop-in with its own QR modal
5. **Wallet library.** TypeScript, plus Swift and Kotlin.

## How devices connect

- **Desktop dapp, phone wallet:** the dapp shows a QR code holding a `tryst:` URI. The URI names the pairing relay and carries the pairing key.
- **Same phone:** universal links (iOS) and app links (Android), with no push.
- **Same browser:** the ETHnym extension injects a provider and is found through EIP-6963. No relay is involved.
- **Desktop browser, keys on the phone:** **Proposed**, a companion extension (see [origin.md](origin.md#b-companion-extension)).
