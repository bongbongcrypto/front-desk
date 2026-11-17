# Front Desk: contract specification

Status: draft for the first build (2026-11-17). Nothing is deployed. Chain: X Layer mainnet (chain id 196) only;
TapeOut has no testnet, so every test runs on a fork of mainnet inside GitHub Actions with throwaway keys.

## 1. What the desk is

The desk is one small contract, not upgradeable, that holds one TapeOut circuit NFT whose container is opened.
TapeSend only lets "the current holder of an opened circuit on a registered processor" write for a container, and
the hub accepts a contract as that holder. The desk uses this to pass on a note that a visitor's browser has
already sealed to a site owner's TapeSend key, so a visitor with an ordinary wallet and no circuit can write to a
DeWEB site whose holder switched the desk on.

Every delivered note:

- lands in the site's own TapeSend inbox (`hub.send`), with the desk's container as `from`;
- carries postage paid by the visitor in OKB (at least the site's floor), split between the site and the desk;
- leaves a receipt in the desk, keyed by the site and the note's index in the site's inbox.

The desk never reads, stores or checks the content. It cannot open a note: it has no key and can never publish one
(the hub refuses keys for contract holders).

## 2. Fixed parameters (set once in the constructor, never changed)

| Name | Meaning | Allowed values |
|---|---|---|
| `hub` | TapeSend / DeWEB hub proxy | a contract |
| `owner` | the desk operator: withdraws the desk share, can retire the desk | not zero. Not transferable |
| `deskCircuits`, `deskTokenId` | the circuit the desk holds | a genuine processor (code hash equals `hub.circuitCodehash()` and `factory.isCPU`) |
| `deskShareBps` | the desk's share of each postage, in basis points | 0 to 5,000 (`MAX_DESK_SHARE_BPS`) |
| `minPostage` | lowest floor a site may set, in wei | 1 wei to 1 OKB (`MAX_POSTAGE`) |
| `rateInterval` | seconds a sender must wait between two notes | 0 (off) to 86,400 |

The deployer only pays gas: `owner` is a constructor argument, so the account that deploys need not be the account
that operates the desk.

Proposed mainnet values (owner decides at deploy time): `deskShareBps` 2,000 (20%), `minPostage` 0.0005 OKB
(500,000,000,000,000 wei), `rateInterval` 60 seconds.

## 3. Units and rounding

- All amounts are native OKB in wei (18 decimals). No token is used.
- Postage is `msg.value`: at least the site's floor, at most `MAX_POSTAGE` = 1 OKB = 10^18 wei (stored as `uint96`).
  Paying more than the floor is allowed; all of it is split. The floor guards the site against cheap spam; the cap
  guards the visitor against a mistyped amount.
- `deskShare = postage * deskShareBps / 10_000`, rounded **down**. `siteShare = postage - deskShare`, so the
  rounding remainder always goes to the **site**.
- The desk holds exactly what it owes: at every point
  `address(desk).balance == deskBalance + sum(siteBalance[site])`. The desk has no `receive` function, so plain
  transfers are refused; only coin forced in without a call (a `selfdestruct` beneficiary) could make the balance
  larger, and that excess is not withdrawable by anyone.

## 4. Who can do what

A site is identified by its TapeSend endpoint `site` = `uint32(0) ‖ uint64(196) ‖ container address`, the same id
the hub uses for the inbox. The endpoint is always derived on chain from `(circuits, tokenId)` through the hub, never
taken from the caller.

| Action | Who | Checks, in order | Effect |
|---|---|---|---|
| `switchOn(circuits, tokenId, floor)` | the site circuit's current holder | lock free; not retired; `circuits` is a genuine processor; container opened; caller is `ownerOf(tokenId)`; `minPostage <= floor <= MAX_POSTAGE` | site on, floor set, the caller recorded as the holder who switched on |
| `switchOff(site)` | the site circuit's current holder | lock free; site known; caller is `ownerOf` now | site off. Allowed after retire |
| `submit(site, ref, payload)` with `msg.value` | anyone | lock free; not retired; the desk holds its circuit; site known; site on; site's `ownerOf` still equals the holder who switched on; `floor <= msg.value <= MAX_POSTAGE`; the sender's rate limit | shares credited, sender's time recorded, then `hub.send(deskCircuits, deskTokenId, site, ref, payload)`, then receipt stored |
| `withdrawSite(site, to)` | the site circuit's **current** holder | lock free; site known; caller is `ownerOf` now; `to` not zero; balance not zero | balance set to zero, then sent to `to` |
| `withdrawDesk(to)` | `owner` | lock free; `to` not zero; balance not zero | balance set to zero, then sent to `to` |
| `retire(to)` | `owner` | lock free; not retired; the desk holds its circuit; `to` not zero | retired for good, then the desk's circuit is moved to `to` with `transferFrom` |
| receive the desk circuit | the circuit contract, through `safeTransferFrom` | the NFT is exactly `(deskCircuits, deskTokenId)`; not retired | accepted |

`ref` and `payload` are passed to the hub unchanged. The browser binds `ref` into the sealed context, so the desk
must not change it.

### 4.1 When the site's NFT is sold

- The switch does not pass to the buyer. `submit` refuses with `SiteHolderChanged` until the new holder calls
  `switchOn` again. Reason: notes are sealed to the key bound to the holder, and the new holder never agreed to the
  floor or to desk mail.
- The site's unpaid share follows the NFT: only the current holder can withdraw it. The former holder cannot.

### 4.2 Retire

`retire` is final. After it, `submit` and `switchOn` refuse with `DeskRetired`. Balances already credited stay
withdrawable by the same rules. The desk's circuit goes back to the address the owner names, so a new desk can be
deployed and given the same circuit for the cost of gas.

## 5. Refusals and their errors

| Situation | Error |
|---|---|
| A constructor address is zero | `ZeroAddress()` |
| `hub` has no code | `NotAContract()` |
| `deskShareBps > 5_000` | `ShareTooHigh(bps, max)` |
| `minPostage == 0` or `> MAX_POSTAGE` | `BadMinPostage(minPostage)` |
| `rateInterval > 86_400` | `IntervalTooLong(interval, max)` |
| The circuit contract is not a genuine processor | `NotCPU()` |
| The site's container is not opened | `NotOpened()` |
| Caller is not the site circuit's current holder | `NotSiteHolder()` |
| Caller is not `owner` | `NotOwner()` |
| Floor below `minPostage` at switch-on | `PostageBelowMinimum(floor, minPostage)` |
| Floor above `MAX_POSTAGE` at switch-on, or `msg.value` above `MAX_POSTAGE` at submit | `PostageTooHigh(amount, max)` |
| Site never switched on (unknown endpoint) | `UnknownSite()` |
| Site switched off | `SiteOff()` |
| Site NFT changed hands since switch-on | `SiteHolderChanged()` |
| `msg.value` below the site's floor | `PostageTooLow(sent, floor)` |
| Sender wrote less than `rateInterval` seconds ago | `RateLimited(nextAllowedAt)` |
| The desk does not hold its circuit (before it arrives) | `DeskNotReady()` |
| Desk retired | `DeskRetired()` |
| Nothing to withdraw | `NothingToWithdraw()` |
| Native transfer to `to` failed | `TransferFailed()` |
| A function is re-entered while another holds the lock | `Reentrancy()` |
| Wrong NFT sent to the desk with `safeTransferFrom` | `WrongNFT()` |
| The hub refuses the note (empty, larger than 16,000 bytes, bad endpoint, hub-side checks) | the hub's own error, passed through unchanged (for example `PayloadTooLarge(size, max)`) |

A refused call changes nothing and returns the postage (the whole transaction reverts).

## 6. Rate limit

One note per sender address per `rateInterval` seconds, across all sites. A sender's first note is never limited.
`lastSentAt[sender]` is updated only by a successful `submit`. The postage is the main brake; the rate limit stops a
single address from flooding one inbox within a block.

## 7. Receipts and what a reader can check

- `receiptOf(site, inboxIndex)` returns the sender, time, postage and site share of the note at that index of that
  site's inbox; the desk share is `postage - siteShare`.
- The hub's entry at `inboxAt(site, inboxIndex)` has `from` = the desk's container and `digest` =
  `keccak256(ref ‖ keccak256(payload))`. A reader matches the digest with what the browser sealed.
- `deliveries` counts notes delivered. The hub's `outboxPage(deskContainer, …)` lists every delivery's site and
  index, so all receipts can be read with view calls, without scanning event logs.
- The sender recorded in the receipt is the address that paid. Any address written inside the sealed text is only a
  claim by the visitor.

## 8. Trust and safety

- The hub is upgradeable by one plain account. The desk treats it as untrusted: all state is written before the hub
  call, every state-changing function holds one lock, and the receipt write after the call happens under the lock.
- Payments out are pull only, with the balance set to zero before the transfer.
- The desk's own circuit is accepted only through `safeTransferFrom` of the exact NFT. Other NFTs sent with
  `safeTransferFrom` are refused. An NFT forced in with plain `transferFrom` is not recoverable (no sweep function).
- No admin can change the split, the minimum, the rate, the hub or the owner, and no admin can touch site balances.
- Not upgradeable, no `selfdestruct`, no `delegatecall`.

## 9. Sealing format used by the browser (TAP-10, format v2)

The browser seals with X25519, HKDF-SHA256 and XChaCha20-Poly1305 in the standard TAP-10 v2 layout:

- context `T = "TAP-10/X/v2" ‖ to endpoint ‖ from endpoint ‖ ref ‖ hub`, with `to` = the site's endpoint,
  `from` = the **desk's container** endpoint (not the desk contract), chain id 196, `hub` = the hub proxy;
- 1 to 16 key slots, each `fingerprint(8) ‖ wrapped content key(48)`;
- content: TAP-10 section 6 JSON `{"v":1,"kind":"message","subject"?,"body","ts"?}`. The body carries the visitor's
  address, the reply contact if given, and the text, because every desk note reaches the owner from one sender.

The module lives in `web/seal.js` and is tested in CI against the pinned TapeKit reference module
(`send/module` at commit `37c617e7e332787c8a32a81e4d7d05a28a06c156`) with the reference vectors and cross-opening
in both directions.

## 10. Limits

- Payload at most 16,000 bytes (the hub's limit).
- One desk serves any number of sites. Every desk note in a site's inbox has the same `from`; the official client
  marks such notes "indirect", and muting the desk mutes all of them.
- The desk cannot prove who wrote a note, only who paid for it.
