# Front Desk

A DeWEB site has no server, so it has no return path from its visitors. Front Desk gives it one: a visitor with an
ordinary X Layer wallet and no circuit writes an encrypted note on the site, and the note becomes an entry in the
TapeSend inbox of the site's container, with a postage receipt on chain. One desk serves any number of sites, so any
TapeOut app whose container has a TapeSend key can take visitor mail through it. Which readers show X Layer mail
today is stated under "Reading notes today".

Built for X Layer Build X: TapeOut Accelerate. The desk is on X Layer mainnet (chain 196) at
[`0xCfB21FE27F4435fEF89E7695CD79Fd67Bf24d37a`](https://www.oklink.com/x-layer/evm/address/0xCfB21FE27F4435fEF89E7695CD79Fd67Bf24d37a). One sealed note went through it on 2026-12-05 (UTC), in
[this transaction](https://www.oklink.com/x-layer/evm/tx/0x54fc844274640e6776b159cd85a161b8217db0034eeff9101ed88ee947dcd5f6), sent by a test account of ours (OKLink has at times shown it as pending or not found; [ExplorerScan](https://x-layer.explorerscan.com/tx/0x54fc844274640e6776b159cd85a161b8217db0034eeff9101ed88ee947dcd5f6) reads it from public X Layer nodes). Every address and transaction is under
[Mainnet](#mainnet), and what that session did not prove is under [Not verified](#not-verified).

Demo site: the note page stored on chain under the name `10.2.12.tape` opens through the TapeKit gateway at
https://10-2-12.tapekit.org/ (for in-app browsers: https://10-2-12-open.tapekit.org/).

## Try it in one minute (no wallet)

1. Open https://10-2-12.tapekit.org/. The page first reads the desk and the hub from X Layer ("Reading X Layer."),
   which took 5 to 15 seconds in our tests. "Send note" stays inactive until that read is done. The form is ready
   when the page says the desk is accepting notes for this site.
2. Write a note and press "Seal and check". The browser seals the note and the desk checks it with `eth_call`.
   Nothing is sent and no wallet is needed. Sending needs a wallet on X Layer and OKB for the postage.
3. Under "Demo inbox", press "Refresh inbox", then "Open with the demo key" on note #0. That is the note sent on
   mainnet on 2026-12-05, and it opens in the page.
4. Check that note's transaction on [ExplorerScan](https://x-layer.explorerscan.com/tx/0x54fc844274640e6776b159cd85a161b8217db0034eeff9101ed88ee947dcd5f6), which reads public
   X Layer nodes, or on [OKLink](https://www.oklink.com/x-layer/evm/tx/0x54fc844274640e6776b159cd85a161b8217db0034eeff9101ed88ee947dcd5f6), which has at times shown it as pending
   or not found. Or ask a node:

```sh
curl -s https://rpc.xlayer.tech -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_getTransactionReceipt","params":["0x54fc844274640e6776b159cd85a161b8217db0034eeff9101ed88ee947dcd5f6"]}'
```

The receipt has `"status":"0x1"` and `"blockNumber":"0x4a22e76"` (block 77,737,590).

The page's line "A reader that accepts the current implementation: not found." means that no outside TapeSend reader
we know of lists X Layer notes under the hub as upgraded on 2026-11-18. That is why the demo inbox opens notes
itself. Details: [Reading notes today](#reading-notes-today).

## How it works

TapeSend lets the holder of a TapeOut circuit with an opened container write to an inbox, and nobody else.
The desk is a small contract (not upgradeable) that holds one such circuit. A site holder switches the desk on and sets a postage. The
visitor's browser seals the note to the site's TapeSend key in the standard TAP-10 format, and the desk passes it to
the TapeSend hub, which records it in the site's own inbox. The postage is split between the site and the desk and
withdrawn by pull. Full rules and every refusal: [SPEC.md](SPEC.md).

| Path | What |
|---|---|
| `contracts/src/FrontDesk.sol` | the desk |
| `contracts/test/` | unit, attack, fuzz and invariant tests; `fork/K1.fork.t.sol` runs against the real hub on a fork; `fork/Session1.fork.t.sol` rehearses the first mainnet session on a fork |
| `web/seal.js` | browser sealing (X25519, HKDF-SHA256, XChaCha20-Poly1305), TAP-10 v2 payloads |
| `web/src/` | the note page (`index.html`, `app.js`): seal a note in the browser, check it with the desk, send it from the visitor's wallet, show the receipt and the digest the hub stored; the demo inbox opens desk notes when the page has a demo key |
| `web/src/checker.html`, `web/src/checker.js` | the site checker: reads a site name on X Layer, shows what the site still needs, and lets the holder switch the desk on from their own wallet |
| `web/src/console.html`, `web/src/console.js`, `web/src/console-abi.js`, `web/src/console-recognise.js` | the owner console (the build used on mainnet is served from the project's pages, see [Mainnet](#mainnet)): the owner's session steps on X Layer, one click and one wallet signature per transaction (the file step takes one click per 24,000-byte chunk). Session 1 has 15 rows and 13 sends: both NAND transistors bought in one purchase (row 4 reads that purchase and sends nothing), two circuits taped out and opened, the site key, the desk deployed and read back, the hand-over, the switch-on, the consent message, three postages at the site's floor for the visitor, and the two withdrawals of the site and desk shares; row 13 is the visitor's note, sent from the note page by the visitor account written in the console, which step 12 funds. Session 2 binds the gateway name and publishes the site files. Before each send it reads the fee and the state on both X Layer nodes (nodes that answer must agree, a silent node does not block, and nothing is sent when no node answers), checks the call with `eth_call`, and refuses a send when the planned spend from that step on is over the 0.35 OKB cap (the cap check uses one node's gas price and balance); after the send it compares the balance change with the receipt and never resends. The browser keeps the transaction hashes, the nonce of each and the hashes set aside after a cancel: public facts, nothing secret. `web/build.mjs --page console` builds it into one self-contained file, `web/dist/console.html`, with its code and configuration inside; it is to be served from the project's own pages, never through the DeWEB gateway and never on chain |
| `web/build.mjs` | builds each page into one self-contained HTML file (same inputs, same bytes), prints its size and sha256, and refuses a page config whose site is set without a site endpoint, or with a link that is not https |
| `k1/` | the fork check: seal with `web/seal.js`, deliver through the desk on a fork, open with the TapeKit reference module |
| `runner/` | the session runner: drives the built console and the built note page in headless Chrome on GitHub Actions, with a signer in Node in place of a browser wallet; [runner/README.md](runner/README.md) |
| `ci/setup.sh` | pinned toolchain, every download checked against its publisher's sha256 |
| `ci/check-deploy-inputs.sh`, `ci/mutants.py`, `ci/k1-removal.sh` | deploy input checks (checksummed addresses); the removal tests of the unit suite and of K1 |

## Mainnet

One session on X Layer mainnet (chain 196) on 2026-12-05, from 21:17 to 22:27 UTC: 19 transactions from the owner
account and 1 from the visitor account, all with status 1.

| What | Value |
|---|---|
| Desk (`FrontDesk`, not upgradeable) | [`0xCfB21FE27F4435fEF89E7695CD79Fd67Bf24d37a`](https://www.oklink.com/x-layer/evm/address/0xCfB21FE27F4435fEF89E7695CD79Fd67Bf24d37a) |
| Desk circuit | #9, held by the desk since the hand-over |
| Demo site circuit | #10, container `0xb711269974d13399a7b600ef78b890d233626af0` |
| Site TapeSend key (public) | `0x5c43ea3f5d8ddf4cba463eeb966d00a80de9093018c9f1e9ad4f45c523d9da49` |
| Owner account | [`0xE5547E2d1c6F258d104b44d72DDf2b553c0CaCaE`](https://www.oklink.com/x-layer/evm/address/0xE5547E2d1c6F258d104b44d72DDf2b553c0CaCaE) |
| Visitor account (holds no circuit) | [`0xC16c8c0E43e0a2f407c7207d8054A293Ba742A8d`](https://www.oklink.com/x-layer/evm/address/0xC16c8c0E43e0a2f407c7207d8054A293Ba742A8d) |
| Gateway name | `10.2.12.tape` |
| Note page on chain | 114,188 bytes in 5 chunks, sha256 `fcdb085ba5ca421ecd80bbd7a387cfae3aedd0c340d4fcb0467c0f5a494d6acd` |
| Owner console used | sha256 `379758bb16653e3c61de4b771fc05576cd3eb2d8471367a78c4647ac7e3d8a91`, the same bytes as https://bongbongcrypto.github.io/front-desk-console/console.html (compared 2026-12-06) |

The 20 transactions, in order. Hashes, blocks and gas are the runner's `results.json`; each receipt was read again
from `rpc.xlayer.tech` on 2026-12-06 and agreed.

| # | Step | From | Transaction | Block | Gas used | What it shows |
|---|---|---|---|---|---|---|
| 1 | Buy two NAND transistors in one purchase | owner | [`0x4554b922...3f67`](https://www.oklink.com/x-layer/evm/tx/0x4554b92286254e5e262ab24e0846d4e3d9e8a2f5c66f82e40d7d700789a83f67) | 77736406 | 86,399 | the fee paid equals units x mint price plus the protocol fee |
| 2 | Tape out the desk circuit | owner | [`0xd209b8e6...3c4c`](https://www.oklink.com/x-layer/evm/tx/0xd209b8e61eb04722fb54abd1214412d460584c87e269e9cb4d12981b59ef3c4c) | 77736434 | 226,679 | circuit #9 exists |
| 3 | Open the desk circuit's container | owner | [`0xb0113b54...0cfe`](https://www.oklink.com/x-layer/evm/tx/0xb0113b54ac0d2a416a541e3abd2c783f9960be0fe82ac6cb31e23baa7a270cfe) | 77736471 | 167,256 | the desk circuit may write to TapeSend (0.08 OKB opening fee) |
| 4 | Tape out the demo site circuit | owner | [`0x2a5fcab5...b36f`](https://www.oklink.com/x-layer/evm/tx/0x2a5fcab5bbe140924a582c15b19020680eb583abc0665c069616d4bd3f06b36f) | 77736516 | 204,779 | circuit #10 exists |
| 5 | Open the site circuit's container | owner | [`0xbd9d4a94...29e7`](https://www.oklink.com/x-layer/evm/tx/0xbd9d4a94bb3731cd83292ff544544b3cad6f014507466c9e16994a7899f729e7) | 77736579 | 167,256 | site container `0xb711269974d13399a7b600ef78b890d233626af0` |
| 6 | Publish the site's TapeSend key | owner | [`0x38634ea8...e655`](https://www.oklink.com/x-layer/evm/tx/0x38634ea8b84ec6e356c803e39190adf77ec9208d19a31b16174ea2ec7b4de655) | 77736646 | 134,076 | notes can be sealed to the site |
| 7 | Deploy the desk | owner | [`0x84921758...c04d`](https://www.oklink.com/x-layer/evm/tx/0x849217584c255a196e50d689d0829dc0f31d5659fe556b802aac844e7d5ac04d) | 77736717 | 2,468,201 | desk `0xCfB21FE27F4435fEF89E7695CD79Fd67Bf24d37a`; its parameters read back by the console |
| 8 | Hand the desk circuit over to the desk | owner | [`0xd9c0da32...42d6`](https://www.oklink.com/x-layer/evm/tx/0xd9c0da32b63cd15d7fcfc4924ad064a5777670b4e98d1e8eb958a4d5c80442d6) | 77736853 | 74,291 | the desk holds circuit #9, so the contract and not our account has the right to write |
| 9 | Switch the desk on for the site | owner | [`0x47f54710...7d65`](https://www.oklink.com/x-layer/evm/tx/0x47f5471076826a5055beab36724c043114608b5f0cf48dfbdf2da867d5317d65) | 77737277 | 158,569 | the site accepts notes at a floor of 0.0005 OKB |
| 10 | Consent message from the site to the desk | owner | [`0x871fb5f3...d991`](https://www.oklink.com/x-layer/evm/tx/0x871fb5f38185e30cf8cd8181ffbf990fd22577afca8c6f087271dcbdc526d991) | 77737390 | 182,068 | entry 0 of the desk's inbox, sent from the site container |
| 11 | Fund the visitor account with 0.0015 OKB | owner | [`0x7f15cd6d...280d`](https://www.oklink.com/x-layer/evm/tx/0x7f15cd6d30f6f99bf745b4ed0864cd9cc5f9b6a261c7e6db4f73142aee45280d) | 77737517 | 21,000 | the visitor account holds OKB and no circuit |
| 12 | **The visitor's note**, 0.0005 OKB postage | visitor | [`0x54fc8442...d5f6`](https://www.oklink.com/x-layer/evm/tx/0x54fc844274640e6776b159cd85a161b8217db0034eeff9101ed88ee947dcd5f6) | 77737590 | 396,031 | entry 0 of the site's TapeSend inbox; the digest the hub stored equals the sealed note; receipt event from the desk |
| 13 | Withdraw the site's share | owner | [`0x410a95b4...64c3`](https://www.oklink.com/x-layer/evm/tx/0x410a95b442848f4895234d58ff81095859b8ce9316af7a81d6f452df582364c3) | 77739568 | 52,146 | 0.0004 OKB to the site holder |
| 14 | Withdraw the desk's share | owner | [`0x6c14c50c...69f6`](https://www.oklink.com/x-layer/evm/tx/0x6c14c50c7a005c0ffee53d3c9c0e36ad2a2eefd5969201dd4ee146c2535069f6) | 77739699 | 32,758 | 0.0001 OKB to the desk owner |
| 15 | Bind the gateway name | owner | [`0xa71356ac...eff0`](https://www.oklink.com/x-layer/evm/tx/0xa71356ac052e066d9fa243ce2dcb40b18cce0bf4ead52aa9d2f37a6777e1eff0) | 77739966 | 185,470 | `10.2.12.tape` is live for the site, paid until 2027-01-04 22:16:42 UTC |
| 16 | Publish the note page, chunk 1 of 5 | owner | [`0x74ab602b...06f8`](https://www.oklink.com/x-layer/evm/tx/0x74ab602b5f1c74ced4537139600240ce500c37112b9aa68d262dd9181a4c06f8) | 77740089 | 5,508,960 | 24,000 bytes stored |
| 17 | Publish the note page, chunk 2 of 5 | owner | [`0x1f3fa10b...ceba`](https://www.oklink.com/x-layer/evm/tx/0x1f3fa10bcd8fe164f68b55f5bb2a61aeaf3da451e26c975780b61dc20855ceba) | 77740213 | 5,366,459 | 24,000 bytes stored |
| 18 | Publish the note page, chunk 3 of 5 | owner | [`0xfbc5226b...9644`](https://www.oklink.com/x-layer/evm/tx/0xfbc5226b999697d55021a5d96949912b5e89a7d6a7cb93c7394f3edbb0c29644) | 77740340 | 5,366,459 | 24,000 bytes stored |
| 19 | Publish the note page, chunk 4 of 5 | owner | [`0x84aa1132...844f`](https://www.oklink.com/x-layer/evm/tx/0x84aa1132051461fb0d7dce5bb8f89852e781e5d91bd33a36c3911b64e825844f) | 77740474 | 5,366,459 | 24,000 bytes stored |
| 20 | Publish the note page, chunk 5 of 5 | owner | [`0x78f37a41...c437`](https://www.oklink.com/x-layer/evm/tx/0x78f37a41e9ed94163834571a762fdeccda0299cc1c3ad27ee99ceb30dd04c437) | 77740608 | 4,106,092 | all 114,188 bytes read back; sha256 equals the built file |

Postage split. The visitor paid 0.0005 OKB. The site's share was 0.0004 OKB and the desk's 0.0001 OKB, the 80/20
split the desk was deployed with, and each was withdrawn in its own transaction (13 and 14).

Cost. The protocol fees were 0.16328 OKB: 0.00068 for the transistors, 2 x 0.0013 for the tape-outs and 2 x 0.08
for the container openings. Gas for the owner's 19 transactions was 0.001195 OKB at 0.040000001 gwei, and the
visitor's note used 396,031 gas, 0.0000158 OKB. Together that is 0.16449 OKB. The owner account started with 0.26 OKB
and holds 0.094525 OKB; the visitor account keeps 0.000984 OKB of the 0.0015 OKB it was given.

Desk activity since deployment, read from the desk's event logs through block 77,772,187 (2026-12-06): one switch-on
(the demo site), one note, two withdrawals. No other site has switched the desk on.

### How the session was run

No browser wallet was used. A runner on GitHub Actions opened the built owner console and the built note page,
unchanged, in headless Chrome and clicked their rows in order; a signer in Node answered the pages' wallet calls
after checking each transaction against the row that asked for it (target, selector, value, a spend cap). The key
was a GitHub Environment secret for the time of the session. The project owner started each of the five runs by
hand: a preflight that sends nothing, then `session1` (transactions 1 to 8), `note` (9 to 12), `withdraw` (13, 14)
and `session2` (15 to 20). Each run resumed from the saved state of the one before. The runner, its refusals and its
fork rehearsal are described in [runner/README.md](runner/README.md).

The visitor account was derived from the owner key inside the job and funded by the owner, so it is our test account
and not an outside user. Its note was sent from the note page as the job served it to its own Chrome at a local
address, before the page was published in transactions 16 to 20. The run shows the page, the desk and the chain
working together. It does not show a note sent from the page as hosted.

The site key was derived in the job the TAP-10 way, by signing the TAP-10 key text with the owner key. That text
asks to be signed only on the TapeSend site or in the official app; we signed it in the runner instead.

The console's own numbering puts rows 1 to 15 in session 1 (see the path table). The runner split the same rows over
`session1`, `note` and `withdraw`, sent one note where the console funds three postages, and worked under a 0.26 OKB
session budget, below the console's 0.35 OKB cap.

### Not verified

- The hosted path. No note has been sent from the page as served by the DeWEB gateway or by any https host, and no
  mainnet transaction of the session was signed in a wallet extension. The on-chain file was read back through
  the registry and hashed. On 2026-12-06 the gateway served `10.2.12.tape` at https://10-2-12.tapekit.org/ and
  https://10-2-12-open.tapekit.org/ with the same 114,188 bytes and sha256, and the page showed the live desk
  counters and the delivered note in its demo inbox; sending from that origin and connecting a wallet extension
  there were not tried. The gateway is run by the TapeKit team, outside this project.
- An outside user or site. The owner, the visitor and the demo site are all ours. One note has been delivered.
- Reading outside our page. The note was opened by the note page's demo inbox inside the job. No outside reader we
  know of lists X Layer mail today (see "Reading notes today"; TapeKit `main` was still `ebf861b` on 2026-12-06).
- The session did not submit the desk's source to the explorer for verification. After the deploy the console read the desk's parameters back
  (owner, hub, circuit, share, floor, rate interval) and they matched its configuration; nobody has compared the
  deployed bytecode with a build of this repository.
- Refusals on mainnet. Copies, stale keys, the rate interval, a sale of the site NFT and the other refusals in
  [SPEC.md](SPEC.md) are tested on mock contracts and on a fork, not on mainnet.
- The runner's recovery paths. No transaction had to be resent or replaced at a higher price on mainnet, and no run
  was killed, so those paths have only run on a fork.
- The name is paid for one month (until 2027-01-04 UTC); nothing renews it.
- Demand has not been measured, and nobody outside the project has used the desk.

[runner/README.md](runner/README.md) has its own "Not verified" list, written before the session; where it says no
phase has run on mainnet, this section replaces it.

## Reading notes today

The TapeSend hub on X Layer was upgraded on 2026-11-18. The TapeKit reference reader (`apps/tapesend`, main `ebf861b`)
still pins the old hub implementation for chain 196, so it hides X Layer messages and does not unlock the key there.
The community readers we checked on 2026-11-25 pin the same implementation. Until they add the new one, a note sent
through the desk sits in the site's TapeSend inbox on chain, but no known outside reader lists it. The note page's
demo inbox opens desk notes itself with the page's own module, `web/seal.js`, which CI checks byte for byte against
the pinned reference module `send/module`; K1 and the page journey open their test notes with the reference module.

## Checks

- `ci` (every push to `main`): contract tests against mock contracts (unit, attack, fuzz, and invariant tests checked
  against an independent model of the rules) and the sealing module against the TapeKit reference module and its
  TAP-10 vectors, byte for byte.
- `k1` (when contracts, sealing or K1 change, or on demand): on a fork of X Layer mainnet, a desk holding a real opened
  circuit delivers a note from a wallet that holds no circuit into a real site inbox through the real hub; the
  reference module then opens the payload the hub logged.
  The receipt's payer must equal the visitor named in the sealed text, and a copy and a note sealed to a stale key are
  refused on the real hub. Then K1 runs again with the desk's `hub.send` taken out and must fail on the inbox
  check. Last, the first mainnet session is rehearsed on the same fork with a throwaway account funded with the
  0.35 OKB cap: two circuits bought, taped out and opened, the desk deployed and switched on, one note sent; every
  fee is read from the contract that charges it and checked against what left the account, and the deploy's gas
  allowance must cover the simulated deploy transaction. Also scheduled once a day against the latest block.
- `mutants` (when the contract changes, or on demand): every guard of the desk is taken out one at a time and the
  tests must fail each time.
- `page` (when `web/`, the contracts, `k1/config.json` or `ci/` change, on `main` and on the page branch): unit tests of
  the page code, the build twice with the same bytes, the shipped code against the TAP-10 vectors, and the visitor
  journey and the site checker in headless Chrome on a fork of X Layer mainnet, with a test wallet on an anvil dev
  account that holds no circuit. The built page is then published to SiteRegistry on the fork as the site holder
  (`web/test/publish.py`), read back the way the TapeKit kernel reads it, and must hash to the build's sha256; gas
  and cost are logged. Then each mutant in `web/test/page-mutant.sh` runs on its own: most take out one page guard (a
  chosen set, not every guard), two take out checks that back each other up (three network checks, two account
  checks), and two change the test or the fork start instead of the page. The probe or unit test named for each must
  fail with its own message. Last, the journey must fail on the inbox check with the desk's `hub.send` taken out.
  Before a note is sent, the note page reads the hub implementation, whether the desk accepts the site (with the
  site's key and floor) and the desk endpoint on both X Layer nodes (`rpc.xlayer.tech` and `xlayerrpc.okx.com`, from
  `web/site.config.json`); nodes that answer must agree, a silent node does not block, and nothing is sent when no node
  answers. The gas estimate comes from one node. The site checker reads the site through one node and simulates the
  switch-on on every node.
- `console` (pushes to `feat/console` that change the console, the page code, the contracts or `ci/`, or on demand):
  parse checks, the console unit tests (helpers, the l1 fee term with a fake receipt, the recognition rules, the desk
  address, the copy rules), the note page and the site checker built byte-identical to the merged page build, the
  Session1 rehearsal on a fork at block 76,800,000, the console's selectors, topics, calldata and desk address checked
  against `forge inspect` and `cast compute-address`, and the console built twice with the same bytes. Then the console
  journey runs in headless Chrome on an anvil fork of X Layer mainnet, with a test wallet on a throwaway owner account
  funded with exactly 0.35 OKB: session 1 (the 13 console sends, and the visitor's note sent by the harness) and
  session 2 (the gateway name, checked live, and the built page published and then replaced, each read back with the
  build's sha256). Each mutant in `web/test/console-mutant.sh` changes one console decision (most take out a guard;
  some add a stop, a lock or a wait the console must not have) and runs before the real console at its probe's point
  on the fork; the probe named for it must fail with its own message, and the real console must pass
  it. The unit mutants do the same for the unit tests. The DOM snapshot of every screenshot must be script-free.
- `rehearsal` (pushes to the runner's branch that change `runner/` or the two runner workflows, or on demand): every
  phase of the session runner on a fork of X Layer mainnet with a throwaway key, with the driver killed and resumed.
  Details: [runner/README.md](runner/README.md).
- `mainnet-session`: started by hand, one phase per run. It ran the session described under [Mainnet](#mainnet).
- `deploy-desk`: manual mainnet deployment, never run automatically. The mainnet desk was not deployed with it; the
  console's deploy row sent that transaction.

A site holder who sells, lends or deposits the site NFT should withdraw the site's share first: the unpaid share goes
to whoever holds the NFT when it is withdrawn.

## How it compares

Four messaging paths that accept a sender with no circuit. Dates are when each row was read. Whether a site visitor can reach a site holder through TapeRelay is not documented in what we read.

| | Who can send | Where the message lands | Cost to the sender | Status |
|---|---|---|---|---|
| TapeRelay | anyone, with no circuit or API key on the official nodes; a stranger gets one message through, then the recipient must approve the sender | its own inbox on relay nodes run by the TapeOut team; its guide has a 30-day retention text | free | test period (developer guide, read 2026-12-05) |
| TAP-14 inbox rooms | anyone who has the container's channel key record: "Anyone may post" | a room on the relays, or on the ChannelBus contract, that the record lists | set by the relay operator, can be zero | Draft; ChannelBus is deployed on BNB Smart Chain and not on X Layer (read 2026-11-25) |
| Voxro, Guest Express lane | a wallet with no container (its README) | an event of its own escrow contract, `GuestEnvelopeSent`, with no `hub.send` (its contract source, read 2026-12-05); read in its own app | a stake (its README: USDT0); its README says 95% goes to the recipient on a reply and the full stake is refunded when the reply window expires | its README says it launched on mainnet on 2026-11-21 and settled a paid ticket on 2026-11-25; we did not check that on chain |
| Front Desk | a wallet with no circuit, on a site whose holder switched the desk on | an entry in the TapeSend (TAP-10) hub inbox of the site's container, plus a receipt stored in the desk | postage in OKB, at least the site's floor, split between the site and the desk, plus gas | on X Layer mainnet since 2026-12-05; one note so far, from our own test account (see Mainnet) |

What Front Desk adds is the destination. The note is an entry in the protocol's own inbox, so it needs no relay
node and no server, and its storage does not depend on our page staying online. The inbox belongs to the site's container,
so entries and the unpaid share stay with the site NFT. After a sale the desk refuses new notes until the new
holder publishes a key and switches on again, and earlier notes stay sealed to the earlier holder's key (SPEC
4.1). What it costs: the visitor pays postage and gas where a relay message is free, every desk note reaches the
holder from one sender that the official client marks "indirect" (SPEC 10), and readers must accept the current
X Layer hub before a holder can open notes outside this page.

## Prior art and what it builds on

- TapeOut, DeWEB and TapeSend (TAP-10) by the TapeOut community; the TapeKit reference module `send/module` (MIT) is
  used in CI as the reference the browser module is checked against, at a pinned commit.
- `@noble/curves`, `@noble/ciphers`, `@noble/hashes` (MIT) for the primitives; Foundry and forge-std for tests.
- Related approaches, compared in "How it compares":
  - TapeRelay (TapeOut team, test period): free messages through relay nodes into its own inbox.
  - TAP-14 inbox rooms (Draft): anyone may post to a room on relays or on ChannelBus.
  - Voxro (github.com/mrnetwork0001/Voxro, built for this event according to its README): a paid inbox with escrow. Its README
    describes a "Guest Express lane" for senders with no container, a price set by a circuit, a refund when the
    recipient stays silent, Telegram alerts and a paid ticket settled on mainnet on 2026-11-25. Those are its README's claims;
    we did not check them on chain. In its contract source (read 2026-12-05) the guest message is an event of its
    own escrow contract and makes no `hub.send`.
  - Apps that run a second delivery path next to TapeSend.
  Front Desk keeps delivery inside the protocol's own TapeSend inbox and key, and uses no circuit logic: the circuit
  is the desk's right to write.

## Licence

MIT
