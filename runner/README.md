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
| `test-guards.mjs` | the signer's refusals on a fork, and the TAP-10 site key against the TapeKit reference module |
| `restore.sh` | downloads the saved state of an earlier run |

## The two owner commands

Run in Windows PowerShell from any folder. Nothing here was run by the agent.

1. Store the key once, in the `mainnet` Environment (the command asks for the value; paste the key and press Enter):

```
gh secret set XLAYER_DEMO_PRIVATE_KEY --env mainnet --repo bongbongcrypto/front-desk
```

2. Start a phase (the example is the preflight; change `phase`, `spend_cap_wei` and `resume_run_id` per the table):

```
gh workflow run mainnet-session.yml --repo bongbongcrypto/front-desk --ref main -f phase=preflight -f expected_address=0xYOUR_ADDRESS -f spend_cap_wei=260000000000000000 -f confirm="run on X Layer mainnet"
```

The run id to resume from is the number in the URL of the previous phase's run, or the first column of
`gh run list --repo bongbongcrypto/front-desk --workflow mainnet-session.yml`. Add `-f resume_run_id=<that number>`.

The workflow file must be on `main` first (GitHub runs `workflow_dispatch` from the default branch). The `mainnet`
Environment admits `main` alone; it has no required reviewer, so the dispatch command is the approval. Adding the
owner as a required reviewer makes every phase wait for a click in the Actions tab before the key is read.

The key must belong to a fresh account: no transaction ever sent from it on X Layer (nonce 0), and the derived
visitor likewise. The runner explains every nonce by its own ledger; preflight stops on an account that has sent
before.

## Phases

Each phase stops at the first row that is neither done nor ready after its click, prints that row's line, and exits 2.
A signer refusal exits 3. A row already done is not clicked again.

Spends are from the green rehearsal (a fork of mainnet at its latest block): fees and transfers, plus gas used priced
at the mainnet rule of the day it ran (eth_gasPrice 20000001 wei plus the base fee, 40000001 wei a gas unit). The
console checks each fee on the chain again before it is sent.

| Phase | What it does | Sends | Spends | `spend_cap_wei` | Resume from |
|---|---|---|---|---|---|
| `preflight` | the key gives `expected_address`; both X Layer hosts answer chain 196 to the runner and to the page with nothing in between; the balance covers the cap; the nonce equals the ledger; console row 1 is ready and `mint(NAND, 2)` passes `eth_call` | nothing | 0 | the balance the next phases need, 260000000000000000 | none |
| `session1` | console rows 1 to 9: two NAND transistors in one purchase, two circuits taped out and opened, the site key, the desk deployed and read back, the hand-over | 8 transactions | 0.16328 OKB in fees (0.00068 + 2 x 0.0013 + 2 x 0.08) plus 3.53 million gas, 0.16342 OKB | 200000000000000000 | preflight |
| `note` | rows 10 to 12 (switch-on, consent message, the visitor funded with 3 x 0.0005 OKB); then the note page built in the job for the new desk and site; the visitor sends one note from it; row 13 must read done | 3 owner transactions, 1 visitor transaction | 0.0015 OKB to the visitor plus 0.36 million gas, 0.00151 OKB; the visitor pays the 0.0005 OKB postage and 0.40 million gas from it | 10000000000000000 | session1 |
| `withdraw` | rows 14 and 15: the site share and the desk share back to the owner | 2 transactions | 0.08 million gas, under 0.00001 OKB; 0.0005 OKB comes back | 10000000000000000 | note |
| `session2` | row B, the gateway name for 1 month (monthly fee 0 when the rehearsal read it), then row F, the note page published in 24,000-byte chunks and read back | 1 + one per chunk: 6 for the 114,213-byte page in 5 chunks | 25.9 million gas, 0.00104 OKB | 30000000000000000 | withdraw |

The owner's whole session came to 0.16598 OKB at the mainnet price of the day; the rehearsal fails above 0.234 OKB
(0.26 less 10 %). Gas used is the fork's; the mainnet price is read when the report runs.

The visitor is a second account derived from the owner key inside the job (keccak256 of a fixed label and the key), so
the owner keeps one secret and the visitor holds no circuit. The checklist's visitor is a second account in the same
wallet; this is that account, made without a wallet. Its address is printed in every log; what it keeps after the
note (about 0.001 OKB) stays there.

The site key published at row 7 is the site's TapeSend key derived the TAP-10 way: the owner key signs the TAP-10
key text for the site circuit (personal_sign, RFC 6979), and the key pair comes from that signature. The same wallet
gives the same key in any TAP-10 client. The key text says to sign it on www.tapesend.com or in the official app;
the runner signs it inside the job and keeps the signature in memory. Whether to publish this key is the owner's
decision.

The session split follows the task that asked for this runner: session 1 ends at the hand-over (row 9). The owner
checklist runs rows 1 to 12 before the note page is rebuilt; rows 10 to 12 here open the `note` phase instead. Nothing
in rows 10 to 12 needs the rebuilt page, so either split sends the same transactions.

## What the signer refuses

Before it signs: another chain on the node or in the request; a request outside a row click; a second transaction in
one click; a target, selector or value the row does not send (`rules.mjs`; the desk is the address of the owner's own
deploy, the visitor the derived account); a contract creation outside row 8 or a second one; a waiting transaction
of the account; a chain nonce other than the ledger count (a transaction the runner did not sign; a count below the
ledger is read again for up to 30 s, since a load-balanced node can answer from a block behind); this run's spend
plus this transaction's value and gas limit over `spend_cap_wei`. It signs a legacy transaction at eth_gasPrice plus
the base fee, with the node's gas estimate plus 30 %, and checks that the signature recovers to the account.

## Resume

After each row the run saves the console's localStorage (the saved transaction hashes and nonces), the ledger, the
results and the screenshots. Every signed transaction is written to the ledger before it is broadcast. A run started
with `resume_run_id` restores that state; then a ledger transaction the node does not know is sent again as the same
signed bytes (it can be mined once), the run waits until every ledger transaction is mined, and a mined one the
console never saved is pasted into the console's recovery field. The console's own rules then decide each row from
the chain.

## Output

- `runner-state`: the console file, its localStorage, the ledger, the results, the note page and its config.
- `runner-evidence`: a 1280-wide screenshot after each row, `results.json` (desk address, circuits, site key, every
  transaction with block, gas and fee), the session log.

Both pass the leak scan first: every file is searched for the key, the visitor key, the TAP-10 signature and the
site key secret, as hex, raw bytes and base64. A file written after the scan is left out.

## Rehearsal

`.github/workflows/rehearsal.yml` runs every phase on an anvil fork of X Layer at the latest block with a throwaway key
funded with exactly 0.26 OKB. It also kills the driver twice in session 1 and resumes once through the same artifact
download, reruns every phase to show nothing is sent twice, tests each refusal, prints the spend per phase at the
fork's gas price and at the mainnet price, fails when the session does not fit in 0.26 OKB less 10 %, and scans every
log and artifact for the key.

## Not verified

- No phase has run on mainnet. The mainnet workflow has never run; it needs a merge to main.
- The fork's gas price is not the mainnet price; the mainnet column of the report uses the gas the fork used.
- The in-page check that both real hosts answer the page directly runs on mainnet alone (the rehearsal reroutes them
  to the fork).
- The rehearsal resumes from one artifact of its own run; the mainnet chain of runs (preflight, then each phase from
  the run before, with the workflow-name check in `restore.sh`) has not run.
- A runner that is lost outright (not cancelled or timed out, which end the session and scan) uploads no state. The
  next run then finds a chain nonce its ledger does not explain and refuses to sign; it never sends twice, but it
  needs the owner to look.
- The GitHub job log itself is masked by Actions; the leak scan covers the files the session writes and the copies
  of its output in the rehearsal, not the job log as GitHub stores it.
