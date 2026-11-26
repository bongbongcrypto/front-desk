#!/usr/bin/env bash
# Mutant builds of the owner console. Each mutant takes out one guard of web/src/console.js or of the file named as its
# fifth argument (one substitution that must match exactly once) and is built with the same config and artifact as the real console into
# web/dist/console-mutants/<id>.html. web/test/console-journey.mjs runs each one at its probe's point, inside an anvil
# snapshot, before the real console, and fails unless the probe catches it with its own message. The unit mutants (the
# l1Fee term of the expected balance drop, and the round 3 recognition rules) each take out one guard, and the named
# unit test in console.test.mjs must fail with its own assertion message. Every file is restored after every mutant.
# GitHub Actions only.
#   ARTIFACT=out/FrontDesk.sol/FrontDesk.json bash web/test/console-mutant.sh
set -euo pipefail

ART="${ARTIFACT:?}"
CFG=web/console.config.json
DIR=web/dist/console-mutants
OUT=web/test/out/console-mutant
mkdir -p "$DIR" "$OUT"
FILES=(web/src/console.js web/src/console-abi.js web/src/console-recognise.js)
keep() { echo "$RUNNER_TEMP/console-mutant-orig.$(echo "$1" | tr / _)"; }
for f in "${FILES[@]}"; do cp "$f" "$(keep "$f")"; done
restore() { for f in "${FILES[@]}"; do cp "$(keep "$f")" "$f"; done; }
trap restore EXIT
note() { echo "$1" | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"; }
BUILT=0

# mutate FILE OLD NEW: OLD must occur exactly once in FILE
mutate() {
  python3 -I - "$@" <<'PY'
import pathlib, sys
p = pathlib.Path(sys.argv[1])
s = p.read_text()
old, new = sys.argv[2], sys.argv[3]
n = s.count(old)
if n != 1:
    sys.exit(f"mutant substitution matched {n} times in {p}, expected exactly once: {old}")
s = s.replace(old, new)
p.write_text(s)
print(f"mutated {p}: {old.strip()[:90]}")
PY
}

real_sha=$(node -e 'const fs=require("fs");console.log(require("crypto").createHash("sha256").update(fs.readFileSync("web/dist/console.html")).digest("hex"))')

# build ID PROBE OLD NEW [FILE]: a console build with one guard taken out, caught in the journey by PROBE
build() {
  local id=$1 probe=$2
  mutate "${5:-web/src/console.js}" "$3" "$4"
  node web/build.mjs --page console --config "$CFG" --artifact "$ART" --out "$DIR/$id.html" > /dev/null
  restore
  local sha
  sha=$(cut -d' ' -f1 "$DIR/$id.html.sha256")
  [[ "$sha" != "$real_sha" ]] || { echo "mutant $id builds the same bytes as the real console"; exit 1; }
  rm -f "$DIR/$id.html.sha256" "$DIR/$id.html.manifest.json"
  BUILT=$((BUILT + 1))
  note "console mutant $id built (sha256 $sha), for probe $probe"
}

build balance fee-one-wei-over \
  '  if (drop !== exp.drop) { // guard: the balance equation' '  if (false) { // mutant: the balance equation taken out'
build sim sim-refused,t11-before \
  "    await rpc.call('eth_call', [txFor(draft, snap, false), 'latest']); // guard: the call is checked with eth_call before the wallet" '    // mutant: no eth_call before the wallet'
build readback ctor-swap \
  '  if (bad.length) { // guard: read-back' '  if (false) { // mutant: read-back taken out'
build held second-click-mint \
  'if (desk && own >= 1n) return' 'if (false) return'
build opened second-click-open \
  "if (desk && pre.opened === 'true') return" 'if (false) return'
build pending reload-pending,withdraw-pending \
  "    if (S.pending.length) throw new Stop('pending-blocks'" "    if (false) throw new Stop('pending-blocks'"
build lock storage-cleared \
  'if (lk) throw' 'if (false) throw'
build node-value node-fee-forged \
  'else if (v !== want[name]) differs.push(' 'else if (false) differs.push('
build node-unreadable node-unreadable \
  '} else differs.push(`an answer that could not be read' '} else if (false) differs.push(`an answer that could not be read'
build node-revert node-revert \
  'if (e instanceof RevertError) differs.push(`a refusal to answer' 'if (e instanceof RevertError); else if (false) differs.push(`a refusal to answer'
build disagree-silent node-disagree-silent \
  'if (!differs.length) continue;' 'continue;'
build zero node-all-silent \
  'if (confirmed === 0) {' 'if (false) {'
build silent-blocks node-one-silent,share-silent \
  'silent.push(node.host);' "throw new Stop('node-unconfirmed', 'mutant: a node that does not answer blocks the step');"
# review round 1: C3 NAND id, C6 connect lock, C7 storage failure, C2 polled receipt, C1 saved receipts, C5 funded
# visitor
build node-nand node-nand-forged \
  "['nandId', rUint(T, SEL.NAND)], // guard" "['nandId', async () => S.nandId.toString()], // mutant"
build connect-busy click-during-connect \
  "document.body.dataset.wallet = 'connected'; // guard" "document.body.dataset.wallet = 'connected'; S.busy = false; // mutant"
build store-fails storage-write-fails \
  "try { saveHash(hash, cv.accountNonce); } catch (e) { halt('stopped'" "saveHash(hash, cv.accountNonce); if (false) { halt('stopped'"
build receipt-key receipt-forged-once \
  'if (receiptKey(receipt) !== values.receipt) halt(' 'if (false) halt('
build receipt-nodes deploy-receipt-forged \
  'if (confirm.length) await onNodes(confirm, keys); // guard' '// mutant: saved receipts from one node; // guard'
build fund-held fund-visitor-held \
  'if (BigInt(pre.visitorBalance) >= value || BigInt(pre.visitorNonce) > 0n) return' 'if (false) return'
# review round 2: the recovery gate (the round 1 rule back: paid steps locked by the holdings, roles in tape-out order),
# the lock of a step the chain cannot show, bind done from the chain, the inputs of bind, file, fund and withdraw-site
# from the confirmed reads, and the wallet read again before the send
build recovery recover-after-6,recover-after-9,recover-after-bind \
  'const R = recovery(c); // guard: recovery' 'const R = { ids: S.tapeIds.slice(0, 2), V: verifiedOf(S.tapeIds.slice(0, 2), true), lock: (id) => (STEP[id].paid ? holdingsLock(c) : null), text: holdingsLock(c) }; // mutant'
build recover-unshown consent-hash-lost \
  'if (!complete && !SHOWN.has(id) && !V[id]) return' 'if (false) return'
build bind-chain bind-hash-lost \
  "if (pre.isLive === 'true' && pre.paid === 'true') { // guard: bind is done from the chain" "if (okTxs('bind').length && pre.isLive === 'true') { // mutant"
build bind-input bind-container-forged \
  "callData('bind', utf8(name), v.container, BigInt(months))" "callData('bind', utf8(name), S.chain.siteContainer, BigInt(months))"
build file-input file-container-forged \
  'const C = v.container; // guard: the file container is the confirmed one' 'const C = S.chain.siteContainer; // mutant'
build fund-input fund-endpoint-forged \
  "callData('accepting', await siteEpRead(r))" "callData('accepting', S.chain.siteEp)"
build withdraw-input withdraw-endpoint-forged \
  "callData('withdrawSite', v.siteEp, A)" "callData('withdrawSite', S.chain.siteEp, A)"
build wallet-chain wallet-chain-changed \
  "if (chain !== CHAIN_HEX) throw new Stop('wrong-network'" "if (false) throw new Stop('wrong-network'"
build wallet-account wallet-account-changed \
  "if (!Array.isArray(accounts) || lower(accounts[0] || '') !== snap.account) throw" 'if (false) throw'
build gate-facts gate-facts-one-host \
  '  const facts = factReads(snap); // guard: the facts of the recovery gate are confirmed on every node' '  const facts = { reads: [], expected: {} }; // mutant: the gate facts from one host'
# review round 2 Codex pass: D1 a null answer for a saved hash read as silence, D3 an unresolved desk read-back read as
# "no desk", D2 a consent to another endpoint verified as step 11
build saved-null deploy-receipt-null \
  "throw new Error('this node answers null for this saved transaction or its receipt'); // guard: a null answer for a saved hash is a disagreement" "throw new RpcError(0, 'mutant: a null answer read as a node that did not answer');"
build desk-unread desk-readback-disagrees \
  '  if (S.deskUnread) return' '  if (false) return'
build consent-endpoint consent-elsewhere \
  't.tid === siteId && t.ep === S.deskEp' 't.tid === siteId'
# review round 3: switch-on done from siteOf, the funding recipient, the hand-over tie (the honest node silent in its
# probe, so the node rule gives no credit)
build switch-done switch-on-again \
  'if (pre.siteOf === target) { // guard: switch-on is done from siteOf' 'if (false) { // mutant'
build fund-recipient fund-elsewhere \
  "Boolean(visitor) && txs.some((t) => t.ok && t.kind === 'fund' && t.to === lower(visitor))" "txs.some((t) => t.ok && t.kind === 'fund')" \
  web/src/console-recognise.js
build desk-tie desk-twin-silent \
  "typeof nonce === 'bigint' && lower(address) === createAddress(account, nonce)" 'true'
# review round 3 Codex pass: E3 a null receipt right after a send read as a node that did not answer, E1 the kept nonce
# of a saved hash changed by a pending body from one host
build fresh-null receipt-null-fresh \
  "throw new Error('this node answers null for the receipt of the sent transaction'); // guard: a null fresh receipt is a disagreement" "throw new RpcError(0, 'mutant: a null fresh receipt read as a node that did not answer');"
build pending-nonce pending-nonce-forged \
  '      // guard: the kept nonce stays the one every node confirmed at the send or the paste; a pending body one host gave never changes it' \
  '      try { const n = hexQty(tx.nonce).toString(); if (savedNonces()[h] !== n) saveHash(h, n); } catch {} // mutant'
# round 4: the cancel exit on the fork needs the nonce kept with the hash at the send (the E1 source of the kept nonce)
build kept-nonce cancel-exit \
  'try { saveHash(hash, cv.accountNonce); }' 'try { saveHash(hash); }'
# round 5: T1 and T2 the counts with a complete history (both ways), T3 an opening by anyone in the verified steps and
# in the history, F3 a null deploy body read as a node that did not answer
build count-always nand-sent-before-1,nand-sent-between-3-4,circuit-sent-in,nand-cleared-after-5 \
  '  if (complete) return null; // guard: a token the complete history does not explain' '  // mutant: the counts lock with a complete history too; was: a token the complete history does not explain'
build count-never foreign-nand-cleared,storage-cleared-counts,recover-after-6-counts \
  '  if (complete) return null; // guard: a token the complete history does not explain' '  return null; // mutant: the counts never lock; was: a token the complete history does not explain'
build open-verified stranger-opens-desk \
  "(okTxs('open').some((t) => t.tid === id) || opened(id) === true)" "okTxs('open').some((t) => t.tid === id)"
build open-history stranger-opens-site \
  "if ((p === 2 || p === 4) && t.kind !== 'open' && opened(p === 2 ? d : s) === true) p++;" '// mutant: no opening by anyone stands in (history)' \
  web/src/console-recognise.js
build body-null deploy-body-null \
  "throw new Error('this node answers null for the body of the sent deploy'); // guard: a null deploy body is a disagreement" "throw new RpcError(0, 'mutant: a null deploy body read as a node that did not answer');"
# round 5 Codex pass: G1 an opening the nodes disagree on in the refresh, G2 a null answer then no answer read as a
# node that did not answer (the bounded retries after a send, and a saved body before its receipt)
build opened-split opening-split \
  '  if (c.openedSplit) return' '  if (false) return'
build null-silent receipt-null-silent,deploy-null-silent \
  'if (seenNull && (e instanceof RpcDownError || e instanceof RpcError)) return new Error(' 'if (false) return new Error('
build saved-body saved-body-silent \
  '  if (tx === null || tx === undefined) return savedKey(tx, null); // guard: a null saved body is a disagreement before its receipt is asked' '  // mutant: the receipt is asked after a null body'
# round 6: T11 both NAND transistors in step 1 (the per-circuit purchase back; the count by purchase transactions), T13
# the withdrawal rows by share (done from the saved withdrawal alone; the share from one host; a share the nodes
# disagreed on in the click's refresh; session 2 waiting on the withdrawal rows)
build per-circuit t11-after \
  'const units = desk ? 2n : 0n; // guard: step 1 buys both NAND transistors and step 4 buys none' 'const units = 1n; // mutant: one NAND transistor per circuit, step 4 buys again'
build units units-decide \
  "const bought = okTxs('mint').reduce((a, t) => a + t.units, 0n); // guard: units bought, not purchase transactions" "const bought = BigInt(okTxs('mint').length); // mutant: purchase transactions, not units"
build share-first t13-tokens \
  "if (sh.value > 0n) return st('ready'" "if (okTxs(id).some((t) => t.to === S.desk)) return st('done', 'Withdrawn.', 0n); if (sh.value > 0n) return st('ready'"
build share-nodes share-disagree \
  "const { values } = await onNodes([['share', read]], null); // guard: the share is read on every node" 'const values = { share: await read(rpc) }; // mutant: the share from one host'
build share-split share-null-silent \
  "if (sh && sh.split) throw new Stop('node-disagrees'" "if (false) throw new Stop('node-disagrees'"
build later-wait later-free \
  "for (const id of ['withdraw-site', 'withdraw-desk', 'bind', 'file']) PRE[id] = CORE;" "for (const id of ['withdraw-site', 'withdraw-desk']) PRE[id] = CORE; for (const id of ['bind', 'file']) PRE[id] = [...CORE, 'withdraw-site', 'withdraw-desk']; // mutant"
# round 6b: a failed transaction counted as its step (H1, a step 1 reverted on chain by a buy-out mined ahead of it)
build ok-filter step1-reverted \
  'const okTxs = (kind) => S.txs.filter((t) => t.ok && t.kind === kind);' 'const okTxs = (kind) => S.txs.filter((t) => t.kind === kind); // mutant: a failed transaction counts as its step'
note "console mutants: $BUILT built into $DIR"

# unit ID FILE TEST OLD NEW SAYS: one guard taken out of FILE; the unit test named TEST must fail with SAYS
unit() {
  local id=$1 file=$2 name=$3 says=$6
  echo "::group::mutant $id (unit test)"
  mutate "$file" "$4" "$5"
  if node --test --test-reporter=tap --test-name-pattern="$name" web/test/console.test.mjs > "$OUT/$id.log" 2>&1; then
    cat "$OUT/$id.log"; echo "mutant $id: the unit test passed with its guard taken out: the check does not bite"; exit 1
  fi
  grep -q "not ok .*$name" "$OUT/$id.log" || { cat "$OUT/$id.log"; echo "mutant $id: the run failed, but not on the named test"; exit 1; }
  grep -F -q -- "$says" "$OUT/$id.log" || { cat "$OUT/$id.log"; echo "mutant $id: the named test failed, but not with: $says"; exit 1; }
  restore
  note "console mutant $id caught by the unit test '$name': $(grep -F -m1 -- "$says" "$OUT/$id.log" | sed 's/^ *//')"
  echo "::endgroup::"
}

# the l1Fee term of the expected balance drop
unit l1-fee web/src/console-abi.js 'l1Fee above 0 is in the expected drop' 'BigInt(value) + gas + l1 - BigInt(received)' 'BigInt(value) + gas - BigInt(received)' 'the l1Fee of a fake receipt is part of the expected balance drop'
# review round 3: the recognition rules
unit bind-valued web/src/console-recognise.js 'a bind with a fee above 0 is recognised' 'if (to === lower(f.binding) && s === SEL.bind) {' 'if (to === lower(f.binding) && s === SEL.bind && value === 0n) {' 'a bind that paid a fee is the console bind'
unit history-order web/src/console-recognise.js 'a history out of order or with an unrecognised transaction fixes no role' "if (!later) return no; // guard: the steps stand in the console's order" 'if (!later) continue; // mutant' 'a history out of order is not complete'
unit history-nonces web/src/console-recognise.js 'a history out of order or with an unrecognised transaction fixes no role' 'if (BigInt(byNonce.length) !== nonce || byNonce.some((t, i) => t.nonce !== BigInt(i))) return no; // guard: every nonce once' '// mutant: the nonces are not counted' 'a transaction outside the saved list leaves the history incomplete'
unit cancel-noop web/src/console-recognise.js 'a wallet cancel closes the history' "if (to === A) return value === 0n ? out('cancel') : null; // guard: a wallet cancel is a no-op" 'if (to === A) return null; // mutant' 'a self-transfer of 0 with empty calldata is a wallet cancel'
unit lost-forget web/src/console-recognise.js 'a lost hash is set aside once its nonce is used' "known[h] === 'true' && nonces[h] !== undefined && BigInt(accountNonce) > BigInt(nonces[h])" "known[h] === 'true'" 'a hash whose nonce is not used yet is kept'
# round 4 (E4): the contiguous and unique nonce check alone, with the count check kept
unit nonce-each web/src/console-recognise.js 'an equal count with a repeated or a skipped nonce is not complete' ' || byNonce.some((t, i) => t.nonce !== BigInt(i))' '' 'a repeated nonce with an equal count is not complete'
# round 5: an opening no node reports stands in for nothing (T3), and recognition reads no implementation pin
unit open-circuit web/src/console-recognise.js 'an absent or failed opening never changes the desk role' 'opened(p === 2 ? d : s) === true' 'true' 'an absent opening that no node reports stands in for nothing'
unit pin-free web/src/console-recognise.js 'recognition is the same with a changed implementation pin' '  const A = lower(f.account);' "  if (f.hubImplementation && lower(f.hubImplementation) !== '0x' + 'c1'.repeat(20)) return null; const A = lower(f.account);" 'recognised the same with a changed implementation pin'
# round 6b: the two round 6 unit tests, each with the guard it checks taken out
unit mint-units web/src/console-recognise.js 'step 1 buys both NAND transistors in one purchase' "return out('mint', { units: uintAt(1) });" "return out('mint', { units: 1n }); // mutant" 'a purchase of 2 NAND transistors is step 1 with its 2 units'
unit withdraw-to-desk web/src/console-recognise.js 'withdrawals after step 12 come in any number and any order' " && (!t.kind.startsWith('withdraw') || t.to === desk)" '' 'a withdrawal from another desk is not'
note "console unit mutants: 11 caught"
