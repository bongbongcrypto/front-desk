# Session runner

Runs the owner's X Layer mainnet session from GitHub Actions: headless Chrome opens the built owner console and the
built note page, unchanged, and clicks their rows in order. A small signer in Node answers the page's wallet calls,
so no browser wallet is used and the key never enters the page. The owner stores the key once and starts each phase
with one command.

| File | What |
|---|---|
| `sign.mjs` | the signer: an EIP-1193 provider for one account, its checks before signing, legacy EIP-155 signing, the ledger |
| `rules.mjs` | what each step may send: target, function selector and value, from the console's own build config |
| `session.mjs` | the driver: Chrome over CDP, the wallet bridge, the phases, resume, screenshots, results |
| `report.mjs` | spend per phase at the price paid and at the mainnet price now; duplicate, nonce and budget checks |
| `scan.mjs` | the leak scan of every file the run wrote, and the upload gate that copies the clean files alone |
| `state.mjs` | no key, no browser: the console's fd-config, the note page config, the price of the rest of the session, the ledger rebuilt from transaction hashes |
| `run-phase.sh` | the step that holds the key: one phase, then the leak scan of its state even when the session was killed |
| `test-guards.mjs` | the signer's refusals on a fork, and the TAP-10 site key against the TapeKit reference module |
| `restore.sh` | downloads the saved state of an earlier run: on mainnet only from a dispatched run of this workflow file on `main`, and only for a phase that may follow it |

## The owner commands

Run in Windows PowerShell from any folder. Nothing here was run by the agent.

1. Store the key in the `mainnet` Environment just before a phase (the command asks for the value; paste the key and
   press Enter). Use `--env mainnet`: a repository secret is readable by every workflow on every branch, and the
   mainnet workflow's first job fails when it finds one.

```
gh secret set XLAYER_DEMO_PRIVATE_KEY --env mainnet --repo bongbongcrypto/front-desk
```

2. Start a phase (the example is the preflight; change `phase`, `spend_cap_wei` and `resume_run_id` per the table;
   session1 also takes `-f site_key=derive` or `-f site_key=0x<public key>`, see "The site key"):

```
gh workflow run mainnet-session.yml --repo bongbongcrypto/front-desk --ref main -f phase=preflight -f expected_address=0xYOUR_ADDRESS -f spend_cap_wei=260000000000000000 -f confirm="run on X Layer mainnet"
```

3. When the run has ended, delete the key from the Environment until the next phase:

```
gh secret delete XLAYER_DEMO_PRIVATE_KEY --env mainnet --repo bongbongcrypto/front-desk
```

The run id to resume from is the number in the URL of the previous phase's run, or the first column of
`gh run list --repo bongbongcrypto/front-desk --workflow mainnet-session.yml`. Add `-f resume_run_id=<that number>`.
`session_budget_wei` defaults to 260000000000000000 (0.26 OKB) for the whole session over all runs.
`max_gas_price_wei` defaults to 200000000 (0.2 gwei, 5 x the price the runner paid on 2026-12-06): the most a
replacement of a waiting transaction may pay a gas unit (see "Resume").

The workflow file must be on `main` first (GitHub runs `workflow_dispatch` from the default branch).

Who can read the key. The `mainnet` Environment admits `main` alone, and that rule is enforced on this repository:
a probe job naming the environment from another branch was rejected before any runner started (run 47555693672,
"Branch ... is not allowed to deploy to mainnet due to environment protection rules"). The Environment has no
required reviewer and `main` has no branch protection on this plan, so anyone who can push to `main` or start a
workflow with the owner's GitHub credential could add a workflow that reads the key, and the `confirm` text is a
fixed string, not a control. That is why the key is stored only for the minutes of a phase (steps 1 and 3) and the
account holds no more than the session needs (0.26 OKB). Adding the owner as a required reviewer of the Environment,
if the plan allows it, makes every phase wait for a click in the Actions tab before the key is read.

The key must belong to a fresh account: no transaction ever sent from it on X Layer (nonce 0), and the derived
visitor likewise. The runner explains every nonce by its own ledger; preflight stops on an account that has sent
before.

## Phases

Each phase stops at the first row that is neither done nor ready after its click, prints that row's line, and exits 2.
A signer refusal exits 3. A row already done is not clicked again. Before its first row, every sending phase (and
preflight) prices the rest of the session: every fee read from the chain now (the purchase, both tape-outs, both
openings, one month of the name, the visitor's funding) plus the console's gas ceiling for each remaining row and file
chunk at the runner's gas price. It stops, sending nothing, when that is above the balance or above what is left of
`session_budget_wei`; a fee that rose on the day stops the session before a half-built state, not in the middle.

Spends are from the green rehearsal (a fork of mainnet at its latest block): fees and transfers, plus gas used priced
at the mainnet rule of the day it ran (eth_gasPrice 20000001 wei plus the base fee, 40000001 wei a gas unit). The
console checks each fee on the chain again before it is sent.

| Phase | What it does | Sends | Spends | `spend_cap_wei` | Resume from |
|---|---|---|---|---|---|
| `preflight` | the key gives `expected_address`; both X Layer hosts answer chain 196 to the runner and to the page with nothing in between; the balance covers the cap; the nonce equals the ledger; the rest of the session fits the balance and the budget; console row 1 is ready and `mint(NAND, 2)` passes `eth_call`. A saved transaction that never reached the chain is reported and not sent: preflight stops and names the phase to run | nothing | 0 | the balance the next phases need, 260000000000000000 | none, or any phase |
| `session1` | console rows 1 to 9: two NAND transistors in one purchase, two circuits taped out and opened, the site key, the desk deployed and read back, the hand-over | 8 transactions | 0.16328 OKB in fees (0.00068 + 2 x 0.0013 + 2 x 0.08) plus 3.53 million gas, 0.16342 OKB | 200000000000000000 | preflight |
| `note` | rows 10 to 12 (switch-on, consent message, the visitor funded with 3 x 0.0005 OKB); then the note page built in the job for the new desk and site; the visitor sends one note from it, unless its own note is already mined with status 1 (a note mined with status 0 delivered nothing, and the next note run sends a new one at the next nonce within the visitor's cap); row 13 must read done | 3 owner transactions, 1 visitor transaction | 0.0015 OKB to the visitor plus 0.36 million gas, 0.00151 OKB; the visitor pays the 0.0005 OKB postage and 0.40 million gas from it | 10000000000000000 | session1 |
| `withdraw` | rows 14 and 15: the site share and the desk share back to the owner | 2 transactions | 0.08 million gas, under 0.00001 OKB; 0.0005 OKB comes back | 10000000000000000 | note |
| `session2` | row B, the gateway name for 1 month (monthly fee 0 when the rehearsal read it), then row F, the note page published in 24,000-byte chunks and read back | 1 + one per chunk: 6 for the 114,213-byte page in 5 chunks | 25.9 million gas, 0.00104 OKB | 30000000000000000 | withdraw |
| `rebuild` | after a lost runner (no state uploaded): the owner gives `rebuild_hashes`, the owner's and the visitor's transaction hashes of the lost run (from its job log lines "signed step ... hash", or from the explorer page of the address); each must be mined, sent by the owner or the visitor and recognised by the console's own rules as one of its rows; the ledger then must explain the chain nonce of both accounts. The next phase resumes from this run and pastes the transactions into the console | nothing | 0 | any, e.g. 1 | the last run that uploaded a state, or none |

The rows' values must equal the fee the contract asks for when each is signed (units x mintPrice + protocolFee,
TAPEOUT_FEE, the opener's FEE, months x monthlyFee); the caps above sum to 0.25 OKB, and the session budget (0.26 OKB
by default) bounds all runs together whatever caps are given. The budget is a dispatch input and is not kept in the
state, so a later dispatch with a higher value raises it; the account's balance stays the last bound. The visitor's
postage is bounded by the visitor's own cap and budget (0.002 OKB), not by a fee read from the desk.

The owner's whole session came to 0.16598 OKB at the mainnet price of the day; the rehearsal fails above 0.234 OKB
(0.26 less 10 %). Gas used is the fork's; the mainnet price is read when the report runs.

The visitor is a second account derived from the owner key inside the job (keccak256 of a fixed label and the key), so
the owner keeps one secret and the visitor holds no circuit. The checklist's visitor is a second account in the same
wallet; this is that account, made without a wallet. Its address is printed in every log; what it keeps after the
note (about 0.001 OKB) stays there.

The visitor's note is sent from the note page as the runner serves it to its own Chrome, at a local address inside
the job, before the page is published. It proves the page, the desk and the chain together; it does not prove the
page as hosted (the DeWEB gateway or an https mirror), and the visitor key exists only inside the job, so it cannot
be used for the owner's recording. After session2 the owner sends the recorded note from the hosted page with an
account held in a wallet, and checks there that the page is the published one (its sha256 is `notePageSha256` in
`results.json`). How the gateway serves a file was not established here (the TapeKit gateway is described as a
Service Worker, so a plain fetch of its address may not return the file's bytes), so no phase compares the gateway
address with the file.

### The site key

Row 7 publishes the site's TapeSend key, and the console never replaces it afterwards. session1 stops at row 7
unless the dispatch gives `site_key`:

- `site_key=derive`: the runner derives the key the TAP-10 way. The owner key signs the TAP-10 key text for the site
  circuit (personal_sign, RFC 6979) inside the job, and the key pair comes from that signature; the same wallet gives
  the same key in any TAP-10 client. The text itself says "Only sign this on www.tapesend.com or in the official
  TapeSend app"; choosing `derive` is choosing to sign it here. The signature stays in memory and the leak scan
  searches every file for it.
- `site_key=0x<64 hex digits>`: a public key made elsewhere (for example in a TapeSend client); nothing is signed.

The choice is kept in the state (`site-key.json`) and a later run cannot change it.

The session split follows the task that asked for this runner: session 1 ends at the hand-over (row 9). The owner
checklist runs rows 1 to 12 before the note page is rebuilt; rows 10 to 12 here open the `note` phase instead. Nothing
in rows 10 to 12 needs the rebuilt page, so either split sends the same transactions.

## What the signer refuses

Before it signs: another chain on the node or in the request; a request outside a row click; a second transaction in
one click; a target, selector or value the row does not send (`rules.mjs`; the desk is the address of the owner's own
deploy, the visitor the derived account); a paid row whose value is not the fee the chain asks for at that moment;
a contract creation outside row 8, or a second one while the first is waiting or succeeded (a reverted deploy does
not block a new one, nor a rejected one the node does not know); a waiting transaction of the account; a rejected
transaction the node does not know at another nonce or of another step than the one being clicked; a chain nonce other
than the ledger's nonce count (a
transaction the runner did not sign; a count below the ledger is read again for up to 30 s, since a load-balanced
node can answer from a block behind); this run's spend plus this transaction's value and gas limit over
`spend_cap_wei`; the spend of every run of the session plus this transaction over `session_budget_wei`. It signs a
legacy transaction at eth_gasPrice plus the base fee, with the node's gas estimate plus 30 %, and checks that the
signature recovers to the account.

Spend is counted once per nonce: the mined transaction of a nonce, or while none of it is mined the largest reserve
(value plus gas limit times price) among the transactions signed for it, since only one of them can be mined. A run's
cap counts what it signed and what it broadcast again, whichever run signed it first.

A broadcast the node answers with an error is marked rejected, never "not sent": every later reconcile looks it up
again, and it is live again (and counted) as soon as the chain knows it. While the node does not know it, a sending
phase broadcasts its bytes again at the start (they can be mined once), and the same step may sign a new
transaction of the same nonce in its place; the rejected one stays in the ledger and counted (once, with its nonce)
until a transaction of that nonce is mined, so it is recognised if it lands. A rejected transaction is not waited
for, so it can be mined after the page read the chain (a rebroadcast the node took but answered with an error): when
the signer's reconcile at a click finds a rejected transaction mined or known again, it refuses that click (exit 3)
instead of signing at the next nonce, and the next run of the phase records it and pastes it into the console. The
note phase reads the visitor's receipts again just before it decides whether a note was delivered.

## Resume

After each row the run saves the console's localStorage (the saved transaction hashes and nonces), the ledger, the
results and the screenshots. Every signed transaction is written to the ledger before it is broadcast. A run started
with `resume_run_id` restores that state; then a ledger transaction the node does not know is sent again as the same
signed bytes (it can be mined once) by a sending phase, after the chain id, the run's cap and the session budget are
checked (preflight and rebuild never send it; they stop and name the phase to run), the run waits until every ledger
transaction is mined, and a mined one the console never saved is pasted into the console's recovery field. The
console's own rules then decide each row from the chain.

A transaction the chain holds but does not mine (a base fee above its price) is not left for ever: after 3 minutes of
waiting in the run, a sending phase signs the same transaction (same nonce, row, target, value, calldata and gas
limit, read from its own signed bytes) at a higher price, the price rule now and at least 25 % over every price signed
for that nonce, and waits again, at most 3 times. It is refused above `max_gas_price_wei`, over the run's cap or the
session budget (the nonce counted once) or the balance, and the run stops and says why. Both stay in the ledger; the
one that is mined is kept and the other is marked replaced. The console sets aside a saved hash that no node knows
once the account nonce is past it, and the runner pastes the mined replacement. preflight and rebuild never replace.

The state is uploaded whatever way the session ends: `run-phase.sh` runs the session, and when the session process
was killed before it wrote its leak-scan result (out of memory, SIGKILL) it scans the state in the same step, so the
gate has a result and the ledger is uploaded; a gate that leaves the ledger out fails. On mainnet, `restore.sh`
accepts a state only from a run of `.github/workflows/mainnet-session.yml` on `main` started by `workflow_dispatch`
in this repository, and only when its last phase may come before the one starting (a preflight run on a session
keeps the phase it found, so the next phase can resume from it); the state's console file must
carry the same fd-config as the console built from main in this job (and the same bytes, unless
`accept_console_sha` names it), since it sets what the signer allows; its localStorage is parsed as data. A runner
lost outright uploads nothing; the `rebuild` phase then makes the ledger from the transaction hashes.

## Output

- `runner-state`: the console file, its localStorage, the ledger, the results, the note page and its config.
- `runner-evidence`: a 1280-wide screenshot after each row, `results.json` (desk address, circuits, site key, every
  transaction with block, gas and fee), the session log.

Both pass the leak scan first: every file is searched for the key, the visitor key, the TAP-10 signature and the
site key secret, as hex, raw bytes and base64. A file written after the scan is left out.

## Rehearsal

`.github/workflows/rehearsal.yml` runs every phase through `run-phase.sh` on an anvil fork of X Layer at the latest
block with a throwaway key funded with exactly 0.26 OKB. It kills the driver three times in session 1 (after row 3,
between signing and broadcasting row 6, after broadcasting row 8) and checks that `run-phase.sh` scanned each killed
state; runs preflight on the unsent row 6 and checks it holds it; resumes session1, which resends row 6 once and
stops at row 7 without a site key decision; resumes once through the same artifact download; sends the visitor's
note with too little gas so it is mined with status 0 and checks that the next note run sends a new one at nonce 1
that is delivered; checks that
`restore.sh` refuses another workflow file, a run off `main` and a phase out of order, and that mainnet mode refuses
a state console with another fd-config or other bytes; reruns every phase to show nothing is sent twice; rebuilds
the whole ledger from its hashes alone and resumes session2 from it with an empty console store; tests each refusal
(cap, session budget, fee, allow-list, reverted deploy, a rejected broadcast that was mined, resend held by a
read-only or capped signer); on scratch accounts derived from the throwaway key: a resend counts against the cap of
the run that sends it, a rejected deploy the node never knew is replaced by a new deploy of the same nonce, two
rejected transfers of one nonce reserve once and the next run sends the bytes again, a rejected transfer whose
rebroadcast the node took but answered with an error is mined before the next click and that click is refused (the
nonce stays at 1) while the run after it signs, and with mining switched off a
waiting transfer is not replaced by a read-only signer, before the wait, above the ceiling or over the cap, and is
replaced once at a higher price otherwise; prints the spend per phase at the fork's gas price and at the mainnet
price, fails when the session does not fit in 0.26 OKB less 10 %, and scans every log and artifact for the key. It
parses every inline `run:` block of the mainnet workflow with `bash -n` (Actions expressions replaced by a
placeholder). Its first step fails when the key is a repository secret, as the mainnet workflow's first job does.

## Not verified

- No phase has run on mainnet. The mainnet workflow has never run; it needs a merge to main.
- The fork's gas price is not the mainnet price; the mainnet column of the report uses the gas the fork used.
- The in-page check that both real hosts answer the page directly runs on mainnet alone (the rehearsal reroutes them
  to the fork).
- The rehearsal resumes from one artifact of its own run; the mainnet chain of runs (preflight, then each phase from
  the run before) has not run. The file, branch, event and repository checks of `restore.sh` are bitten by the
  refusals and passed (the accept side) by the run metadata of the latest dispatched run on `main` of this
  repository, which then fails at its missing artifact; no state has been restored from a real mainnet phase.
- A base fee above the runner's price is not rehearsed: the fork mines at its own price. The replacement is tested
  with mining switched off, on a scratch transfer, not on a console row; the console's handling of a replaced
  hash (set aside, the replacement pasted) is read from its code, not run.
- The failed visitor note is made by signing it with 90 % of the gas estimate (out of gas), not by a desk refusal.
  The fork prices gas at about 35 x mainnet, so the rehearsal gives the visitor back the failed note's gas before
  the retry; on mainnet that gas is about 0.00002 OKB of the visitor's 0.0015 OKB. A retry the visitor's balance cannot
  pay is refused by the signer.
- A step killed together with its shell (the job lost, or killed after the cancel grace period) writes no scan result
  and uploads nothing; the `rebuild` phase is the way back. On mainnet the hashes come from the job log or the
  explorer by hand; the rehearsal gives them from its own ledger.
- The hosted note page (gateway or mirror) is not exercised by any phase; see the note above.
- The note phase's second read of the visitor's receipts before it decides (a rejected note mined since the start
  counts as delivered) is not rehearsed: no fault mode makes a visitor note rejected-then-mined. The signer's refusal
  of a click after such a landing is tested on a scratch transfer, not on a console row or the note page.
- The GitHub job log itself is masked by Actions; the leak scan covers the files the session writes and the copies
  of its output in the rehearsal, not the job log as GitHub stores it.
