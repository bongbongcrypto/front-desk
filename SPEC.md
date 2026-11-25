# Front Desk: contract specification

Status: draft, revised after the security reviews of 2026-11-17. Nothing is deployed. Chain: X Layer mainnet (chain id
196) only. TapeOut has no testnet: the unit, attack, fuzz and invariant tests run against mock contracts on every push
to `main`, and K1 runs against the real hub on a fork of mainnet inside GitHub Actions, with throwaway keys.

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
| `owner` | the desk operator: withdraws the desk share, can retire the desk | not zero. Not transferable (see below) |
| `deskCircuits`, `deskTokenId` | the circuit the desk holds | a genuine processor (see below) |
| `circuitCodeLength`, `circuitCodePrefixLength`, `circuitCodePrefix` | the hub's processor code rule: exact runtime code length, and keccak256 of the code's first `circuitCodePrefixLength` bytes | each equal to the hub's getter of the same name at deploy; `0 < circuitCodePrefixLength <= circuitCodeLength` |
| `deskShareBps` | the desk's share of each postage, in basis points | 0 to 5,000 (`MAX_DESK_SHARE_BPS`) |
| `minPostage` | lowest floor a site may set, in wei | 1 wei to 1 OKB (`MAX_POSTAGE`) |
| `rateInterval` | seconds a sender must wait between two notes | 0 (off) to 86,400 |

A **genuine processor** is a contract whose runtime code is exactly `circuitCodeLength` bytes long, whose first
`circuitCodePrefixLength` bytes hash (keccak256) to `circuitCodePrefix`, and which the hub's `factory()` reports as
`isCPU`. The bytes after the prefix are compiler metadata and may differ, so processors built from the same source by
another compile are accepted, as the hub itself accepts them (hub implementation of 2026-11-18). The rule is fixed at
deploy; the factory is read from the hub on every check. The deploy script pins the values it was checked against:
code length 295, prefix length 242, prefix hash `0xf5c0b3bfe077f68ecc401f4a93a1ad3dcb509597dd58981e2a0c662f0f29dc6c`.

The deployer only pays gas: `owner` is a constructor argument, so the account that deploys need not be the account
that operates the desk.

`owner` cannot be changed. If its key is lost, the desk keeps serving sites and every site balance stays withdrawable,
but the desk's own circuit (about 0.08 OKB to open) and the unwithdrawn desk share are locked for good. A transfer
function would not help in that case, since it needs the lost key. A mistyped owner is stopped before deployment: the
deploy workflow requires the owner address in its EIP-55 checksummed form, and the deployed desk's `owner()` is checked
against it; the circuit's holder reads `owner()` on the explorer before sending the circuit to the desk.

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
| `switchOn(circuits, tokenId, floor)` | the site circuit's current holder | lock free; not retired; `circuits` is a genuine processor; container opened; caller is both `ownerOf(tokenId)` and the hub's `keyFor(...).current`; the hub reports a usable key for the site (`keyFor(...).usable`); `minPostage <= floor <= MAX_POSTAGE`; the site is not already bound to another `(circuits, tokenId)` | site on, floor set, the caller recorded as the holder who switched on. The first switch-on binds the site to its `(circuits, tokenId)` for good |
| `switchOff(site)` | the site circuit's current holder | lock free; site known; caller is `ownerOf` now | site off. Allowed after retire |
| `submit(site, ref, payload, siteKey)` with `msg.value` | anyone | lock free; not retired; the desk holds its circuit; site known; site on; site's `ownerOf` still equals the holder who switched on; `siteKey` is the site's usable key now (`keyFor(...).usable` and `.key == siteKey`); `floor <= msg.value <= MAX_POSTAGE`; the sender's rate limit; the same note (same site and hub digest) was not delivered before | note marked delivered, shares credited, sender's time recorded, then `hub.send(deskCircuits, deskTokenId, site, ref, payload)`, then receipt stored |
| `withdrawSite(site, to)` | the site circuit's **current** holder | lock free; site known; caller is `ownerOf` now; `to` not zero; balance not zero | balance set to zero, then sent to `to` |
| `withdrawDesk(to)` | `owner` | lock free; `to` not zero; balance not zero | balance set to zero, then sent to `to` |
| `retire(to)` | `owner` | lock free; not retired; the desk holds its circuit; `to` not zero | retired for good, then the desk's circuit is moved to `to` with `transferFrom` |
| receive the desk circuit | the circuit contract, through `safeTransferFrom` | the NFT is exactly `(deskCircuits, deskTokenId)`; not retired | accepted |

`ref` and `payload` are passed to the hub unchanged. The browser binds `ref` into the sealed context, so the desk
must not change it. In the hub, `ref` is the id of the message a note replies to, 0 if none; the browser sends 0, or
the id of a real message when the visitor replies, and never any other value.

`siteKey` is the key the browser sealed to, read from `accepting(site)` (or the hub's `keyFor`) just before sealing.
If the site changed hands and was switched on again, or its holder published another key, between sealing and
inclusion, `submit` refuses with `SiteKeyChanged` and charges nothing; the visitor seals again to the new key.

### 4.1 When the site's NFT is sold

- The switch does not pass to the buyer. `submit` refuses with `SiteHolderChanged` while the current holder differs
  from the holder who switched on, until the new holder publishes a key and calls `switchOn` again. Reason: notes are
  sealed to the key bound to the holder, and the new holder never agreed to the floor or to desk mail. The desk
  compares addresses only: if the NFT comes back to the holder who switched on (A to B to A), the earlier switch-on
  of A applies again, and notes go through only while the key of A is still the site's usable key.
- The site's unpaid share follows the NFT: only the current holder can withdraw it. The former holder cannot. Anyone
  who holds the NFT even for one transaction (a buyer, an escrow, a lending pool, a flash loan) can withdraw it, so a
  holder withdraws before selling, lending or depositing the NFT. (Crediting each holder who earned it instead is
  still under consideration before the deployment.)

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
| The code rule given at deploy is empty (`circuitCodePrefixLength == 0`) or longer than the code | `BadCodeRule()` |
| The code rule given at deploy differs from the hub's getters | `CodeRuleMismatch()` |
| The circuit contract is not a genuine processor | `NotCPU()` |
| The site's container is not opened | `NotOpened()` |
| Caller is not the site circuit's current holder (by the NFT or by the hub) | `NotSiteHolder()` |
| The site has no usable TapeSend key at switch-on | `NoUsableKey()` |
| The site is already bound to another `(circuits, tokenId)` | `SiteBound()` |
| Caller is not `owner` | `NotOwner()` |
| Floor below `minPostage` at switch-on | `PostageBelowMinimum(floor, minPostage)` |
| Floor above `MAX_POSTAGE` at switch-on, or `msg.value` above `MAX_POSTAGE` at submit | `PostageTooHigh(amount, max)` |
| Site never switched on (unknown endpoint) | `UnknownSite()` |
| Site switched off | `SiteOff()` |
| Site NFT is held by someone other than the holder who switched on | `SiteHolderChanged()` |
| `siteKey` is not the site's usable key now | `SiteKeyChanged()` |
| The same note (site and hub digest) was already delivered | `DuplicateNote()` |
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
  claim by the visitor. The reader shows "from 0x..." only when the receipt's sender equals the address claimed in
  the opened text, and otherwise labels the note "payer differs from the claimed sender". (Checked in K1, and by
  the demo inbox of the note page, `web/src/app.js`, which opens desk notes with the published demo key and runs this
  check; a page built without a demo key has no demo inbox, and its notes open in the site owner's TapeSend inbox.)
- Copies: every payload is public in the hub's `Sent` log. The desk delivers a note (same site, `ref` and payload)
  once: `delivered(site, digest)` is set on delivery and a copy is refused with `DuplicateNote`, whoever pays. A copy
  sent ahead of the visitor's own transaction makes the visitor's transaction revert (postage returned); the visitor
  seals again. A desk deployed later with the same circuit has the same `from`, so it would accept a copy of an old
  note; the payer check above shows such a copy as "payer differs".

## 8. Trust and safety

- The hub is upgradeable by one plain account. All state is written before the hub call, every state-changing
  function holds one lock, and the receipt write after the call happens under the lock. The desk still relies on the
  hub for three answers: a site's endpoint (`accountOf`, `endpointOf`), whether a processor is genuine (the code
  rule read from the hub once at deploy, and `factory` on every check), and a site's key and opened state (`keyFor`). A hub upgraded to lie can therefore:
  refuse or censor notes; give visitors a wrong key to seal to; and bind a site that was never switched on to a wrong
  circuit, so that visitors who pay that site pay the wrong holder. It cannot move money that is already credited:
  a site is bound to its `(circuits, tokenId)` once (`SiteBound`), and withdrawals read the holder from the circuit
  NFT itself, whose beacon has no owner. Every K1 run and every deploy checks that the hub runs the implementation the
  build was checked against (`0xf6b86f44bd039bacc8d3670971d556202d579261`, live since block 76,218,561) and that its
  code rule getters return the pinned values. If a later hub changes its rule, the desk keeps its own: a processor
  the desk's rule refuses cannot be switched on, and one the hub refuses is left to the hub's own checks in `keyFor` and `send`.
- Payments out are pull only, with the balance set to zero before the transfer.
- `safeTransferFrom` into the desk is accepted only for the exact desk NFT, and only before retire. The desk circuit
  sent with a plain `transferFrom` also makes the desk ready (the desk checks `ownerOf`, not how the NFT arrived).
  Any other NFT forced in with plain `transferFrom` is not recoverable (no sweep function).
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
- Gas: `submit` of a 410-byte note used about 452,600 execution gas on the fork (K1), about 0.000009 OKB at 0.02 gwei.
- One desk serves any number of sites. Every desk note in a site's inbox has the same `from`; the official client
  marks such notes "indirect", and muting the desk mutes all of them.
- The desk cannot prove who wrote a note, only who paid for it.
