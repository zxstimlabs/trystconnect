# Deploying

A relay is small, and anyone can run one. There are several places to put it, and each has its own script in `deploy/`. Two pages go with it, to show that it works: a dapp's, and a wallet's for a phone.

> The pages and the relay are an unaudited prototype. The wallet's page makes its key in the browser, and only knows Base Sepolia, a test network. Never send real money to it.

| Where | How | State |
|---|---|---|
| This computer | `bun run deploy:local` | Works. Anvil stands in for Base Sepolia |
| Cloudflare | `bun run deploy:cloudflare` | Works, on a free account |
| Your own server | `startRelay({ hostname, port })` in `src/relay` | The relay runs anywhere Bun does, but there's no script yet. It has no HTTPS of its own, and behind a proxy it takes every client for one address, so they would share one limit. Both need solving first |

Check any relay from outside, wherever it runs:

```sh
bun run deploy:check https://relay.example
```

It makes a connection over streams, holds a long poll, sends the largest message, and tries what a relay must refuse.

## This computer

```sh
anvil --chain-id 84532
bun run deploy:local
```

It prints three addresses. Open the dapp's, and use its "Open the wallet in a new tab" link: a phone can't reach this computer. To try a payment, give the wallet's account some of Anvil's ETH:

```sh
cast rpc anvil_setBalance <the account> 0xde0b6b3a7640000
```

## Cloudflare

You need Cloudflare's `cf` command, logged in (`cf auth login`), and your account's `workers.dev` name:

```sh
bun run deploy:cloudflare --subdomain <yours> --dry-run   # uploads nothing
bun run deploy:cloudflare --subdomain <yours>
```

It makes or updates three Workers, and touches nothing else unless you pass `--domain`. Add `relay`, `wallet` or `dapp` to deploy only that one.

To give the relay a name of your own, add `--domain relay=tryst.example.com`. The domain has to be on the same account. **If that name already has a DNS record, it's replaced without asking,** so look first. Cloudflare adds the record and the certificate, and the `workers.dev` address keeps working. The pages can have one too (`dapp=`, `wallet=`). Pass the same names each time: the pages are built with them.

Your domain's own settings then apply to the relay. Anything that challenges or blocks bots also blocks wallets and programs, so run `deploy:check` against the new name.

| Worker | What it is |
|---|---|
| `tryst-relay` | The relay. All requests go to one Durable Object, which holds the mailboxes |
| `tryst-wallet` | The wallet's page. It has its own address so that the dapp's page can't read its key |
| `tryst-dapp` | The dapp's page |

What's different there:

- **Messages are only in the object's memory.** Cloudflare can restore what an object stored for 30 days, even after it's deleted, so nothing is stored. When nobody has used the relay for a while, or it's deployed again, waiting messages are lost. Both sides send theirs again. After a deploy that restart can come late (28 seconds, when measured), so a `deploy:check` in the first minute may fail once.
- **Cloudflare can see who uses it:** IP addresses, times, and in a browser the site's address. It can't read messages. [privacy.md](privacy.md) proposes to have nothing like this in front of the default relay, unless that's disclosed. The page says so.
- **Logs are off,** for all three.
- **An open read keeps its place up to 15 seconds after the client has left.** Cloudflare only notices when the next heartbeat can't be written. An address has 32 places.
- **What the free plan allows:** 100,000 requests a day, and one object awake for about the whole day. An open page keeps it awake. After that the relay stops answering until the next day.

To take it down, delete the three Workers: `cf workers delete tryst-relay`, and so on. Then check that the DNS record of a name of your own is gone too.

## How it was checked

- `test/worker.test.ts` runs the Worker's code under Bun, including an object that sleeps and forgets while a request waits.
- `test/deploy.test.ts` runs both built pages in Safari's engine, with a relay and Anvil: scanning, wrong and right digits, a signature, a payment, a refusal, a reload, and disconnecting. It needs macOS and Anvil, and is skipped elsewhere.
- By hand, on 2027-01-01: `deploy:check` against the built Worker on Cloudflare's own runtime (workerd), and against the deployed relay, under its `workers.dev` address and under a name of its own. The deployed pages went through everything in Safari's engine but the payment, because the account had no test ETH. Apple's scanner read the QR code from a picture of the page.
- **Not checked:** a real phone, Android, Chrome and Firefox, or many people at once.
