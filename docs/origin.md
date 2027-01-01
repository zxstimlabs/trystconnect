# Dapp identity and origin

## The problem

- **A QR code is a bearer token.** Whoever scans it joins the session, and whoever creates it can claim any name.
- **Keys in front-end code are public,** and a script outside a browser can fake the `Origin` header. Proposals signed by a server or a domain therefore give phishers a borrowed tick, which is worse than no check.
- **Split the problem in two:**
  - *Origin:* which site created the session.
  - *Reputation:* whether that site is the real one.

  A registry only helps with reputation, and only once the origin is proven.

**Decided:**

- No vendor or registry "verified" badge.
- The relay doesn't learn the origin (see [privacy.md](privacy.md#proposed-fixes-wire-format), fix 1).
- The wallet must be able to verify the origin.

These goals don't conflict. The relay sees `Origin: null`. The wallet gets the origin inside the encrypted channel, along with proof of it.

## What counts as proof

**Only the user's own browser can vouch for a page's origin,** and its statement must cover the dapp's session key.

- **Anything a server or the dapp signs fails.** A phisher can fetch a signature from the real site, and a headless browser can say anything.
- **It has to be the user's own browser,** close to the phone or under the user's control. Otherwise a phisher runs the real site in their own browser and passes its QR code along.
- **The proof covers the dapp's session public key,** and every later message is encrypted with keys derived from it, so the origin holds for the whole session.

## Options

### A. ETHnym extension, same device

The browser tells the extension which origin is calling. This works today.

### B. Companion extension

**Proposed as the launch path.** A keyless extension, paired once with the phone wallet.

**How it works:**

- It announces itself through EIP-6963 as an injected provider, labelled something like "ETHnym (phone)".
- On connect, the extension signs "origin O made a proposal with key K" with its pairing key. The browser supplies O, and the phone checks the signature.

**Benefits:**

- Any wagmi, RainbowKit or ConnectKit dapp finds it like any other extension wallet, without the WalletConnect-style drop-in package.
- No QR code after the first pairing: the phone rings through push.
- It works in every desktop browser and needs no Bluetooth.
- No Apple or Google servers are in the path.
- **It's the only option that works over OHTTP or Tor,** so it fits privacy mode.

**Costs:**

- Users have to install it, and it goes through extension store review.
- A compromised extension could vouch for anything, though it would be the user's own.

**Open:**

- Should it be a "keys on my phone" mode of the existing ETHnym extension, or a separate extension?
- If a QR code is scanned while an extension is paired, the wallet should give the unverified session a stronger warning.

### C. Passkey ceremony

**Open; research spike.** Nothing to install on the desktop. It uses the browser's standard passkey API (WebAuthn).

**How it works:**

- The dapp library asks the browser to create or use a passkey for the dapp's own domain. The challenge is a hash of the dapp's session key.
- The browser enforces that the passkey's domain matches the page. It records the real origin in the client data it hashes.
- Through the cross-device flow (a QR code plus Bluetooth), the phone wallet, acting as a passkey provider, receives the domain and the client-data hash.
- The dapp sends the client data itself through Tryst. The wallet checks it against the hash and reads the origin and the challenge.
- The per-site passkey doubles as "your connection to uniswap.org" for next time.
- The pairing data might ride in the ceremony's user fields, so that only one QR code is needed. The spike should check this.

**Costs:**

- The user has to turn ETHnym on as a passkey provider in the phone's settings.
- The desktop needs Bluetooth.
- A "Create a passkey for uniswap.org?" dialog is confusing in a wallet flow.
- The QR code must be scanned with the phone's own camera, not the wallet's scanner.
- The cross-device tunnel is run by Apple or Google and sees both IPs and timing, which conflicts with privacy mode.
- Coverage: Firefox on Linux, and desktops without Bluetooth, can't use it.

**Unverified:** whether iOS 17+ and Android 14+ pass these cross-device requests to third-party passkey providers. Both platforms allow third-party providers, but no source found so far says whether the QR path reaches them.

### D. Digital Credentials API

**Parked.** It was designed for this exact shape: the browser sets the origin, draws the cross-device QR code and lets the user choose the wallet. Chrome has had it since version 141, and Android wallets can register for it through Credential Manager.

It doesn't fit Tryst yet:

- It only carries identity-credential protocols (OpenID4VP and ISO mobile documents), so Tryst would have to be wrapped in one.
- On iOS, providers need identity-document entitlements (mobile documents, or verifiable credentials such as the EU's digital ID), which a wallet session doesn't fit.
- Safari supports only mobile documents for now.

Worth watching.

### E. Same phone

- **Android:** Credential Manager tells a provider which web origin a browser is showing, so the passkey path works without the tunnel.
- **iOS:** universal links carry no origin. Options are ETHnym's extension built for Safari on iOS (as in B), or the passkey path.

### F. No proof

The wallet shows the domain the dapp claims, marked "not verified", together with the checks below.

## Dapps outside a browser

**Proposed.** The options above are about pages in a browser. A CLI, a desktop app or a script has no origin, and nothing that could vouch for one: any program can say anything about itself.

- **It says so.** Its proposal has `kind: "program"` and a name. It can't claim an origin.
- **The wallet shows it as "Not verified", always,** with words that don't look like a site: *A program calling itself "ETHmetal CLI"*. A program named `uniswap.org` still reads as a program.
- **The advice is about what the person did:** "Go on only if you started this". They ran the command a moment ago, or they didn't.
- **A phisher can lie about the kind.** A page could say it's a program. It gains nothing: both are "Not verified", and the wallet's checks of the request itself are the same.
- **What protects the user is the request,** shown in full, decoded and simulated. That matters more here than for sites, because there's no domain to look at.

**Idea for later:** a program could keep a key of its own and sign its proposals with it. The wallet could then say "the same program as last time", or "you haven't connected this one before". That's continuity, not identity, and must be worded that way. The cost is that the wallet could link a program's connections, which it mostly can already.

## Recommendation

**Proposed:**

- **Launch with A, B and F.**
- **Run the passkey spike,** and add C as the no-install option if third-party providers receive the requests.
- **Park D.**
- **Wallet display:** "Verified by your browser" or "Not verified". Never a vendor badge.

## Passkey spike

The spike needs two devices (an iPhone and an Android phone) and a desktop with Bluetooth, about a day. It should answer:

1. **Does each phone pass the cross-device requests to a third-party provider?** On iOS 17+ through a credential provider extension; on Android 14+ through Credential Manager. Test both creating a passkey and using one.
2. **What does the provider receive?** The passkey's domain, the client-data hash, the user id and name? Is anything cut short?
3. **Can the pairing data fit in the user fields,** so that only one QR code is needed?
4. **What does the browser show,** in Chrome, Safari and Edge, and how many steps does it take? Does the `hints: ["hybrid"]` option skip the choice of where to save the passkey?
5. **Who runs the tunnel** when ETHnym is the provider, and what does it see?
6. **On Android, same device:** does the provider get the calling origin from Chrome?

## Wallet-side defences

**Decided.** These apply whatever the verification path:

- Show the domain, not the dapp's name or icon. Don't fetch icons at all (a privacy reason too).
- Flag lookalike and punycode domains.
- Warn on the first connection to a domain.
- Check open scam lists, such as MetaMask's eth-phishing-detect, matched locally.
- Simulate transactions through the user's own RPC, and decode approvals, Permit2 and typed data into plain words.

## Sources

- [Passkey support on Android and Chrome (Google)](https://developers.google.com/identity/passkeys/supported-environments)
- [Android reference (passkeys.dev)](https://passkeys.dev/docs/reference/android/)
- [Digital Credentials API shipped (Chrome for Developers)](https://developer.chrome.com/blog/digital-credentials-api-shipped)
- [Digital Credentials API: Chrome, Safari and Firefox (Corbado)](https://www.corbado.com/blog/digital-credentials-api)
- [IdentityDocumentServices (Apple)](https://developer.apple.com/documentation/identitydocumentservices.md)
- [Verifiable credential provider entitlement (Apple)](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.developer.identity-document-services.document-provider.verifiable-credential-types.md)
