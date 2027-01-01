# Checking that it's the user's own wallet

**Status: Proposed.** The prototype works this way. The decision is the user's.

## The problem

The first wallet to answer a code gets the connection. Someone who sees the QR code, on a shared screen or a stream, can answer it before its owner does. The dapp then takes their account as the user's.

They can't take anything from the user's wallet this way. But whatever the dapp then pays to "your address", or shows about it, is theirs.

## The proposal

1. The person scans the code and approves in their wallet. The wallet says "Waiting for the dapp to confirm", not "Connected".
2. The dapp takes the first answer. It shows that wallet's address in full, and asks for the digits the wallet shows.
3. **The wallet that was taken shows 4 digits. The person types them in the dapp.** Until then the dapp asks the wallet for nothing and uses its address for nothing.
4. Every other wallet that answered says "NOT connected: it took another wallet's answer". It never shows digits.

If a stranger answered first, their digits are on their own screen. The user has none to type, and their wallet tells them why. Three wrong tries end the session.

This happens once per connection, so about once a week with 7-day sessions.

## Why typing, not comparing

With two numbers to compare, people press "yes" without looking. Digits that have to be typed can't be skipped. It also works for a CLI, and for an agent that has to ask its person.

## Why 4 digits are enough

Digits taken from the session keys alone would be weak against someone who sits between the two, showing the user their own code and answering the real one themselves. They'd have keys for both connections, and could try new ones until both showed the same digits. With 4 digits that takes about 10,000 tries, which is no time at all.

So each side commits before it can know the digits:

1. The dapp picks a random value and puts its **hash** in the proposal. It can't change the value later.
2. The wallet answers with its key. It can't change the key later.
3. The dapp takes one answer, and only then reveals the value, in `ready`. The wallet checks it against the hash.
4. Both work out the digits from the session keys and the value.

Nobody can try combinations, on either side or in between. What's left is one lucky guess in 10,000 for each code the user scans. A wallet refuses codes that last longer than 10 minutes, so nobody can collect its answers and try them against many of a dapp's codes. The exact steps are in [spec.md](spec.md#pairing).

## What it doesn't cover

- **Someone who gets the user to type the wrong digits,** by reading theirs out on a call, for example. The wallet's text says where to type them, and the dapp shows the address in full.
- **A dishonest dapp.** The digits show that the two ends are the same pair, not who the dapp is. That's [origin.md](origin.md).
- **Being stopped.** Anyone with the code can still answer first, or spoil it. The user has to make a new one.

## Alternatives

| Option | Why not |
|---|---|
| Show the address and ask "is this yours?" | Few people know their address by sight, and an address can be made to look like another. Kept as well, not instead |
| Compare digits and press yes | Too easy to skip |
| 6 digits | One guess in a million instead of 10,000. More to type, and each guess costs an attacker a code that the user has to scan |
| The wallet scans, then the dapp shows a second QR code to scan | Two scans, and it doesn't work for a CLI on the same computer as the wallet |
| Nothing | Leaves the problem |

## For the user to decide

1. **Is one more step per connection worth it?** Recommended: yes, for every connection made from a code on a screen.
2. **What about a link on the same phone?** No screen shows that code, so the risk is smaller, and typing digits from one app into another is awkward. Recommended: decide it with the mobile wallets. Until then, always ask.
3. **What about RainbowKit?** It draws its own QR code from `display_uri` and has no place to type digits, so the drop-in package would have to show its own small window after the scan. Recommended: do that, and look at it again when the package is built. It means the swap isn't invisible to those dapps.
