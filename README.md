# Front Desk

A visitor with an ordinary X Layer wallet writes an encrypted note on a DeWEB site, and the site's owner finds it in
their own TapeSend inbox.

Work in progress. Nothing is deployed yet. Built for X Layer Build X: TapeOut Accelerate.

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
| `web/src/console.html`, `web/src/console.js`, `web/src/console-abi.js`, `web/src/console-recognise.js` | the owner console (not deployed yet): the owner's session steps on X Layer, one click and one wallet signature per transaction (the file step takes one click per 24,000-byte chunk). Session 1 has 15 rows and 13 sends: both NAND transistors bought in one purchase (row 4 reads that purchase and sends nothing), two circuits taped out and opened, the site key, the desk deployed and read back, the hand-over, the switch-on, the consent message, three postages at the site's floor for the visitor, and the two withdrawals of the site and desk shares; row 13 is the visitor's note, sent from the note page by the visitor account written in the console, which step 12 funds. Session 2 binds the gateway name and publishes the site files. Before each send it reads the fee and the state on both X Layer nodes (nodes that answer must agree, a silent node does not block, and nothing is sent when no node answers), checks the call with `eth_call`, and refuses a send when the planned spend from that step on is over the 0.35 OKB cap (the cap check uses one node's gas price and balance); after the send it compares the balance change with the receipt and never resends. The browser keeps the transaction hashes, the nonce of each and the hashes set aside after a cancel: public facts, nothing secret. `web/build.mjs --page console` builds it into one self-contained file, `web/dist/console.html`, with its code and configuration inside; it is to be served from the project's own pages, never through the DeWEB gateway and never on chain |
| `web/build.mjs` | builds each page into one self-contained HTML file (same inputs, same bytes), prints its size and sha256, and refuses a page config whose site is set without a site endpoint, or with a link that is not https |
| `k1/` | the fork check: seal with `web/seal.js`, deliver through the desk on a fork, open with the TapeKit reference module |
| `ci/setup.sh` | pinned toolchain, every download checked against its publisher's sha256 |
| `ci/check-deploy-inputs.sh`, `ci/mutants.py`, `ci/k1-removal.sh` | deploy input checks (checksummed addresses); the removal tests of the unit suite and of K1 |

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
- `deploy-desk`: manual mainnet deployment, never run automatically.

A site holder who sells, lends or deposits the site NFT should withdraw the site's share first: the unpaid share goes
to whoever holds the NFT when it is withdrawn.

## Prior art and what it builds on

- TapeOut, DeWEB and TapeSend (TAP-10) by the TapeOut community; the TapeKit reference module `send/module` (MIT) is
  used in CI as the reference the browser module is checked against, at a pinned commit.
- `@noble/curves`, `@noble/ciphers`, `@noble/hashes` (MIT) for the primitives; Foundry and forge-std for tests.
- Related approaches: TAP-14 channels, relays that send on a user's behalf, and apps that run a second delivery path
  next to TapeSend. Front Desk keeps delivery inside the protocol's own inbox and key.

## Licence

MIT
