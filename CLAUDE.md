# CLAUDE.md

Tryst: an open protocol for connecting dapps to wallets across devices, to replace WalletConnect. This repo has the design (`docs/`), and a prototype: core, relay, dapp library, wallet library, a terminal test wallet, and `deploy/`: a script per place to deploy to, with a dapp's page and a wallet's page. See README.md for how to run it. **It's an unaudited prototype: test networks only, no published package, no real money.**

## Commands

```sh
bun install
bun run test                       # all tests, in parallel; no network
bun test test/pairing.test.ts      # one file
bun run typecheck                  # TypeScript 7 (tsc), under Bun
bun run lint                       # oxlint, type-aware, under Bun (tools/lint/oxlint.ts)
bun run vectors                    # rewrites docs/vectors.json
bun run relay | wallet | try       # the programs, see README.md
bun run deploy:local               # docs/deploy.md; also deploy:cloudflare and deploy:check <url>
```

Use Bun only. Never run Node, npm or npx.

## Rules

- **Run `bun run lint` before saying you're done.** An edit hook lints each file you change. Fix the root cause. Never add `oxlint-disable` comments, or loosen `.oxlintrc.json`, without asking.
- **No unsafe `as` casts.** The cast budget (`tools/lint/cast-budget.ts`) is empty: parse with a zod schema or narrow with a type guard.
- **Decisions are the user's.** Docs label things Decided, Proposed, Open or Unverified. Never mark something Decided yourself. What the code had to choose goes in `docs/prototype-choices.md`.
- **The spec is the product.** A change to the protocol changes `docs/spec.md`, the vectors, and the second implementation in `test/vectors.test.ts`, together. Swift and Kotlin get written from the spec alone.
- **Clean-room.** Never copy from, read for copying, or depend on `@walletconnect/*` or `@reown/*` (`docs/compatibility.md`). wagmi, RainbowKit, ConnectKit and latrine are MIT, and fine to learn from.
- **Cryptography comes from noble,** never from us. Every key has one job and its own label (`src/core/keys.ts`), and the spec's table says which. The ChaCha20 in `test/vectors.test.ts` is a check, not something to use.
- **The relay is hostile.** It may drop, delay, repeat, reorder or swap anything. Nothing it says is trusted, and each attack has a test (the table in `docs/spec.md`).
- **The relay learns nothing it doesn't need.** Keys go in request bodies, never in URLs or headers. No logs, and no dapp origin.
- **Layers.** `src/core` is shared and runs anywhere. `dapp`, `wallet` and `relay` import only from `core`, and the relay can't import what opens messages.
- **Never sign twice, and never guess.** A request is marked as approved before it's signed. If it's unclear whether something was sent, the answer is `OUTCOME_UNKNOWN`, and an error with a `requestId` means "check first". What the relay says is never a reason to tell the dapp that nothing was sent.
- **One bad peer mustn't stop the others.** Keep only what was checked, cap what's kept and what's read, and never let one message, dapp or relay throw or wait in a way that holds up the rest.
- **A session isn't the user's until the digits are typed.** Dapp code may not use the accounts of one with `confirmed: false`, and a wallet may not say "connected" before `ready`.
- **A shared mailbox is never cleaned up by a reader.** Wallets delete only from their own sessions' mailboxes.
- **Clean outside text.** What comes from a dapp goes through `plainText()` or `plainLines()` before it's shown. Addresses and data are always shown in full.
- **Errors name no server.** RPC and relay details stay out of what's sent to the other side.
- **The test wallet stays a test wallet:** Anvil's published accounts, an RPC on this computer, and Anvil only. The wallet's page (`deploy/pages/wallet`) makes its own key, and only knows Base Sepolia.
- **Deploying is the user's call.** `deploy:cloudflare` changes what's public. Run it only when they've asked for that. Use `--domain` only with a name they gave, and check first that it has no DNS record: an existing one is replaced without asking.
- **ethmetal-cli uses `src/dapp`** as `docs/cli-integration.md` says. Change them together, and tell its session.

## What enforces each rule

| Rule | Enforced by |
| --- | --- |
| Lint clean before done | `.claude/hooks/lint-edited.ts` (each edit), `lint-on-stop.ts` (each turn), CI |
| No unsafe `as` casts | `typescript/no-unsafe-type-assertion` and the empty cast budget |
| Layers; clean-room imports | `no-restricted-imports` per folder in `.oxlintrc.json` |
| Vectors match the code and the spec | `test/vectors.test.ts` |
| Never told "nothing was sent" when something may have been | `test/promises.test.ts` |
| One bad peer can't stop the others | `test/exhaustion.test.ts` |
| A hostile relay; attacks on pairing | `test/hostile-relay.test.ts`, `core.test.ts`, `pairing.test.ts` |
| The whole path, with real programs | `test/anvil.test.ts` (CI fails without Anvil) |
| The deployed pages work in Safari's engine | `test/deploy.test.ts` (macOS, with Anvil) |
| Slow tests share one time limit | `agent/test-time-limit`: `SLOW_TEST_MS` (`test/helpers.ts`) |
| Works on Linux, macOS and Windows | CI runs on all three |
| Labels in the docs; what counts as a choice | Judgment |
