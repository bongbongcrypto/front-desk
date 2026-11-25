#!/usr/bin/env bash
# Mutant runs of the page. Each mutant makes one or more substitutions in one file, builds the page from the mutated
# source where the file is page code, and runs the probe or unit test named for it, which must fail with its own
# message. Most mutants take out one guard. Some take out a few checks that back each other up, because each one alone
# stops the send: network (3 checks) and account-connect (2). Some change the test or the harness instead of the page:
# claim changes the journey's direct sender, fork-block changes anvil-start.sh. A substitution that matches nothing
# (or more than once) fails the run, and every file is restored after every mutant. GitHub Actions only; runs on the
# fork the journeys used, after them. The fork-block mutant restarts anvil, so it runs last and the removal test
# starts a fresh fork after it.
set -euo pipefail

OUT=web/test/out/mutant
mkdir -p "$OUT"
FILES=(web/src/app.js web/src/checker.js web/src/rpc.js web/src/abi.js web/test/journey.mjs web/test/anvil-start.sh)
keep() { echo "$RUNNER_TEMP/mutant-orig.$(echo "$1" | tr / _)"; }
for f in "${FILES[@]}"; do cp "$f" "$(keep "$f")"; done
restore() { for f in "${FILES[@]}"; do cp "$(keep "$f")" "$f"; done; }
trap restore EXIT
note() { echo "$1" | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"; }
CAUGHT=0

# mutate FILE OLD NEW [OLD NEW ...]: each OLD must occur exactly once in FILE
mutate() {
  python3 -I - "$@" <<'PY'
import pathlib, sys
p = pathlib.Path(sys.argv[1])
s = p.read_text()
a = sys.argv[2:]
if not a or len(a) % 2:
    sys.exit("mutate: need OLD NEW pairs")
for old, new in zip(a[0::2], a[1::2]):
    n = s.count(old)
    if n != 1:
        sys.exit(f"mutant substitution matched {n} times in {p}, expected exactly once: {old}")
    s = s.replace(old, new)
    if old in s:
        sys.exit(f"mutation not applied in {p}: {old}")
p.write_text(s)
print(f"mutated {p}: {len(a) // 2} substitution(s)")
PY
}

# page_mutant ID PAGE CONFIG CHECK RUN PROBE DETAIL FILE OLD NEW [OLD NEW ...]
#   PAGE index|checker, CHECK the journey mode ('' for the note page), RUN the steps to run (RUN_ONE), PROBE the one that
#   must fail, DETAIL a pattern its failure message must match
page_mutant() {
  local id=$1 page=$2 config=$3 check=$4 run=$5 probe=$6 detail=$7 file=$8
  shift 8
  echo "::group::mutant $id ($probe)"
  mutate "$file" "$@"
  local html
  if [[ "$page" == checker ]]; then
    html=web/dist/mutant-$id/checker.html
    node web/build.mjs --page checker --config "$config" --out "$html" > /dev/null
  else
    html=web/dist/mutant-$id/index.html
    node web/build.mjs --config "$config" --out "$html" > /dev/null
  fi
  CHECK="$check" RUN_ONE="$run" EXPECT="fail-at:$probe" EXPECT_DETAIL="$detail" SHOTS=0 OUT="$OUT/$id" PAGE="$html" node web/test/journey.mjs
  restore
  CAUGHT=$((CAUGHT + 1))
  note "page mutant $id: caught by $probe"
  echo "::endgroup::"
}

# unit_mutant ID FILE TEST_PATTERN OLD NEW: the unit test named by TEST_PATTERN in page.test.mjs must fail on the mutant.
# With UNIT_SAYS set, its failure must also print that assertion message, which is logged as the caught line.
unit_mutant() {
  local id=$1 file=$2 pattern=$3
  shift 3
  echo "::group::mutant $id (unit test)"
  mutate "$file" "$@"
  if node --test --test-reporter=tap --test-name-pattern="$pattern" web/test/page.test.mjs > "$OUT/$id.log" 2>&1; then
    cat "$OUT/$id.log"
    echo "mutant $id: the unit test passed with the guard taken out: the check does not bite"
    exit 1
  fi
  grep -q "not ok .*$pattern" "$OUT/$id.log" || { cat "$OUT/$id.log"; echo "mutant $id: the run failed, but not on the named test"; exit 1; }
  grep -E 'not ok|Missing expected rejection|AssertionError' "$OUT/$id.log" | head -5
  if [[ -n "${UNIT_SAYS:-}" ]]; then
    grep -F -q -- "$UNIT_SAYS" "$OUT/$id.log" || { cat "$OUT/$id.log"; echo "mutant $id: the named test failed, but not with: $UNIT_SAYS"; exit 1; }
    note "mutant $id caught line: $(grep -F -m1 -- "$UNIT_SAYS" "$OUT/$id.log" | sed 's/^ *//')"
  fi
  restore
  CAUGHT=$((CAUGHT + 1))
  note "page mutant $id: caught by the unit test '$pattern'"
  echo "::endgroup::"
}

CFG=web/test/out/page.config.json
NODEMO=web/test/out/page.nodemo.config.json

# T1 (earlier round): the receipt's digest comparison
page_mutant digest index "$CFG" '' digest-forged digest-forged 'with match "yes"' web/src/app.js \
  'digestMatches(sealed.digest, stored)' 'true /* mutant */'

# item 1: the checker keeps the old site after a bad name, or after a name edit
page_mutant bad-name checker "$CFG" checker checker-bad-name-clears-switch checker-bad-name-clears-switch 'stayed ready after a check of 4\.9\.12' web/src/checker.js \
  '  S.target = S.ready = null; // guard: a new check clears the old site' '  // mutant: the old site is kept'
page_mutant name-send checker "$CFG" checker checker-name-set-before-send checker-name-set-before-send 'was requested for' web/src/checker.js \
  '    if (!nameNow.ok || nameNow.name !== ready.target.name) { // guard: the switch-on is for the site in the name field' '    if (false) { // mutant'
page_mutant name-edit checker "$CFG" checker checker-name-edit-clears-switch checker-name-edit-clears-switch 'could still be sent' web/src/checker.js \
  "  \$('name').addEventListener('input', () => { S.target = S.ready = null; buttons(); }); // guard: a name edit clears the old site" '  // mutant: a name edit keeps the old site'

# item 7 (T10): a node that answers another chain at load (the page's own check). The rpc layer still refuses the node:
# the page's eth_chainId gets the forged 0x1, then each of the two nodes is asked its chain before the next read and
# answers 0x1 too, so the mutated page ends in rpc-down after exactly 3 forged answers, having read nothing else. A
# plain network failure gives fewer forged answers, so it does not count as caught.
page_mutant load-chain index "$CFG" '' rpc-wrong-chain-at-load rpc-wrong-chain-at-load '^ended in rpc-down; forged chain-id answers 3; methods read after the chain id: none;' web/src/app.js \
  '    if (lower(chain) !== CHAIN_HEX) {' '    if (false) { // mutant'

# item 2: a new wallet choice keeps the old connection
page_mutant wallet-pick index "$CFG" '' wallet-pick-change wallet-pick-change 'was kept after wallet B was picked' web/src/app.js \
  "\$('wallet-pick').addEventListener('change', dropConnection); // guard: a new wallet choice drops the connection" '// mutant: the wallet choice is not watched'

# item 3: demo copy and the demo inbox on a page without a demo key
page_mutant no-demo index "$NODEMO" no-demo no-demo no-demo 'demo copy on a page without a demo key' web/src/app.js \
  "if (!DEMO_SECRET) for (const el of document.querySelectorAll('[data-demo]')) el.remove(); // guard: no demo copy without a demo key" '// mutant: demo copy kept'

# item 5: the claim check, with the direct sender swapped for one that holds a circuit (the desk); the page is unchanged
page_mutant claim index "$CFG" '' send,product-claim product-claim 'did not revert NotHolder' web/test/journey.mjs \
  'const DIRECT_FROM = FORK.visitor; // the sender of the direct hub.send below' 'const DIRECT_FROM = FORK.desk; // mutant: a sender that holds the desk circuit'

# item 7: the network checks of a send (all three, since each one alone stops the send)
page_mutant network index "$CFG" '' wrong-network wrong-network 'was requested with the wallet on chain 1' web/src/app.js \
  '    return await ensureChain(S.provider);' '    await ensureChain(S.provider); return true; // mutant' \
  '    if (!(await ensureChain(S.provider))) return;' '    await ensureChain(S.provider); // mutant' \
  '  if (chain !== CHAIN_HEX) {' '  if (false) { // mutant'

# item 7: an account change between connect and send (both account checks), and during the desk check (the last one)
page_mutant account-connect index "$CFG" '' account-changed-after-connect account-changed-after-connect 'asked to send from the old account' web/src/app.js \
  '    if (lower(now[0]) !== S.account) {' '    if (false) { // mutant' \
  "  if (!Array.isArray(accounts) || lower(accounts[0] || '') !== lower(sealed.from)) {" '  if (false) { // mutant'
page_mutant account-send index "$CFG" '' account-changed-before-send account-changed-before-send 'was requested after the wallet moved' web/src/app.js \
  "  if (!Array.isArray(accounts) || lower(accounts[0] || '') !== lower(sealed.from)) {" '  if (false) { // mutant'

# item 7: rpc.js reads from a node on another chain after a failover (unit test)
unit_mutant rpc-chain web/src/rpc.js 'fails over to must answer chain' \
  'const wrong = String(id).toLowerCase() !== expect; // guard: a node on another chain is not read from' 'const wrong = false; // mutant'

# review round 2, test strength: guards that had no probe that fails without them
unit_mutant rpc-recheck web/src/rpc.js 'asked its chain again' \
  "        if (expect && method !== 'eth_chainId' && (k > 0 || !checked.has(i))) await chainOk(i, url);" \
  "        if (expect && method !== 'eth_chainId' && !checked.has(i)) await chainOk(i, url); // mutant"
page_mutant site-token index "$CFG" '' site-token-forged site-token-forged '^ended in ready with seal enabled' web/src/app.js \
  '    else if (lower(site.circuits) !== lower(CFG.site.circuits) || site.tokenId !== BigInt(CFG.site.tokenId)) {' '    else if (false) { // mutant'
page_mutant wallet-lock index "$CFG" '' inputs-locked-while-sending inputs-locked-while-sending 'while the wallet was asked to send: wallet-pick$' web/src/app.js \
  "  for (const id of ['note', 'reply', 'postage', 'wallet-pick']) \$(id).disabled = S.busy;" "  for (const id of ['note', 'reply', 'postage']) \$(id).disabled = S.busy; // mutant"
page_mutant receipt-to index "$CFG" '' receipt-to-another-contract receipt-to-another-contract '^ended in included on a receipt to another contract' web/src/app.js \
  "  if (lower(r.to || '') !== lower(CFG.desk)) return 'the receipt names another contract than the desk.';" '  // mutant: the receipt to is not compared'
page_mutant receipt-from index "$CFG" '' receipt-from-another-sender receipt-from-another-sender '^ended in included on a receipt from another sender' web/src/app.js \
  "  if (lower(r.from || '') !== lower(send.sealed.from)) return 'the receipt names another sender than this wallet.';" '  // mutant: the receipt from is not compared'
page_mutant delivered-payer index "$CFG" '' delivered-payer-forged delivered-payer-forged '^ended in included with match "yes" while the Delivered record names payer' web/src/app.js \
  '  const sameDelivery = d.postage === sealed.value && lower(d.sender) === lower(sealed.from);' '  const sameDelivery = true; // mutant'
page_mutant delivered-emitter index "$CFG" '' delivered-emitter-forged delivered-emitter-forged '^ended in included with match "yes" while the Delivered record came from' web/src/app.js \
  '    if (lower(l.address) !== lower(CFG.desk)) continue;' '    // mutant: a Delivered log from any contract'
page_mutant inbox-sender index "$CFG" '' inbox-sender-forged inbox-sender-forged '^ended in included with match "yes" while the inbox entry names sender' web/src/app.js \
  '  const fromDesk = entry && lower(entry.from) === lower(S.deskContainer);' '  const fromDesk = !!entry; // mutant'
page_mutant inbox-payer index "$CFG" '' inbox-payer-forged inbox-payer-forged '^the claim line shows payer "matches"' web/src/app.js \
  '  if (claimed && lower(claimed) === lower(rc.sender)) {' '  if (claimed) { // mutant'
page_mutant checker-floor-send checker "$CFG" checker checker-floor-set-before-send checker-floor-set-before-send 'eth_sendTransaction was requested for the checked floor' web/src/checker.js \
  '    if (fieldFloor !== ready.floor) {' '    if (false) { // mutant'
page_mutant checker-account-send checker "$CFG" checker checker-account-changed-before-send checker-account-changed-before-send 'eth_sendTransaction was requested after the wallet moved' web/src/checker.js \
  "    if (!Array.isArray(accounts) || lower(accounts[0] || '') !== ready.account) {" '    if (false) { // mutant'

# review round 2 fixes: the cross-node checks, the desk receipt, the derived endpoint, the lock after a switch-on
# review round 3: the node rule before a send. Every node that answers must agree (key, floor, implementation); a
# node that does not answer is named and does not block; no answer at all stops the send
page_mutant node-key index "$CFG" '' node-key-forged node-key-forged '^ended in rejected; eth_sendTransaction was requested' web/src/app.js \
  '        if (lower(acc.key) !== lower(sealed.key)) differs.push(`site key ${acc.key}`); // guard: node key' '        // mutant: the node key is not compared'
page_mutant node-floor index "$CFG" '' node-floor-forged node-floor-forged '^ended in rejected; eth_sendTransaction was requested' web/src/app.js \
  '        if (acc.floor !== sealed.floor || acc.floor !== S.floor) differs.push(`floor ${okb(acc.floor)}`); // guard: node floor' '        // mutant: the node floor is not compared'
page_mutant node-impl index "$CFG" '' node-impl-forged node-impl-forged '^ended in rejected; eth_sendTransaction was requested' web/src/app.js \
  '      if (lower(impl) !== lower(CFG.hubImplementation)) differs.push(`hub implementation ${impl}`); // guard: node implementation' '      // mutant: the node implementation is not compared'
page_mutant node-count index "$CFG" '' node-one-silent node-one-silent '^ended in included; eth_sendTransaction was requested; the receipt says "Checked on 2 of 2 nodes"' web/src/app.js \
  '        silent.push(node.host); // guard: a node that does not answer is named and not counted' '        confirmed++; // mutant: a silent node counted as confirmed'
page_mutant node-silent-blocks index "$CFG" '' node-one-silent node-one-silent '^ended in node-unconfirmed; eth_sendTransaction was not requested' web/src/app.js \
  '        silent.push(node.host); // guard: a node that does not answer is named and not counted' "        setStatus('node-unconfirmed', 'mutant: a silent node blocks the send'); return false;"
page_mutant node-zero index "$CFG" '' node-all-silent node-all-silent '^ended in rejected; eth_sendTransaction was requested with no node answering' web/src/app.js \
  '  if (confirmed === 0) { // guard: at least one node confirms' '  if (false) { // mutant'
page_mutant desk-receipt index "$CFG" '' desk-receipt-forged desk-receipt-forged '^ended in included with match "yes" while the desk receipt names payer' web/src/app.js \
  '  if (lower(rc.sender) !== lower(sealed.from) || rc.postage !== sealed.value || rc.siteShare !== d.siteShare) { // guard: desk receipt equals this send' '  if (false) { // mutant'
page_mutant checker-endpoint checker "$CFG" checker checker-endpoint-forged checker-endpoint-forged 'the config block pins the forged endpoint' web/src/checker.js \
  '  if (lower(kf.endpoint) !== derived) { // guard: the endpoint is derived from the container' '  if (false) { // mutant'
page_mutant checker-nodes checker "$CFG" checker checker-node-forged-check checker-node-forged-check '^ended in switch-ok with switch-on enabled' web/src/checker.js \
  '    for (const node of NODES) { // guard: the switch-on check runs on every node that answers' '    for (const node of NODES.slice(0, 1)) { // mutant: the lying node alone'
# without the disagreement check the honest node's refusal still keeps switching on closed, but the screen gives that
# refusal (not-holder) and does not say the nodes disagree
page_mutant checker-disagree checker "$CFG" checker checker-node-forged-check checker-node-forged-check '^ended in not-holder with switch-on disabled' web/src/checker.js \
  '    if (split) { // guard: the nodes that answer give the same result' '    if (false) { // mutant'
page_mutant checker-silent-name checker "$CFG" checker checker-one-silent checker-one-silent 'refused by CORS: .*Checked on 1 of 2 nodes\. Send it' web/src/checker.js \
  'silent.push(node.host); // guard: a checker node that does not answer is named and not counted' '; // mutant: a silent node is not named'
page_mutant checker-silent-blocks checker "$CFG" checker checker-one-silent checker-one-silent '^ended in node-unconfirmed with switch-on disabled' web/src/checker.js \
  'silent.push(node.host); // guard: a checker node that does not answer is named and not counted' "{ setStatus('node-unconfirmed', 'mutant: a silent node blocks the check'); return; }"
page_mutant checker-node-zero checker "$CFG" checker checker-all-silent checker-all-silent '^ended in switch-ok with switch-on enabled with no node answering' web/src/checker.js \
  '    if (!answers.length) { // guard: at least one node runs the switch-on check' '    if (false) { // mutant'

# review round 3, A3: the decodeSent refusals in abi.js (unit tests), and the 500-log cap of the demo inbox
UNIT_SAYS='a declared 16,001-byte payload inside data at the size limit was decoded' unit_mutant sent-length web/src/abi.js 'declared 16,001-byte payload is refused' \
  '  if (len > MAX_SENT_PAYLOAD) throw' '  if (false) throw'
UNIT_SAYS='a Sent log with 2 MiB of data was decoded' unit_mutant sent-size web/src/abi.js '2 MiB of data is refused' \
  "typeof log.data !== 'string' || log.data.length > 2 + 2 * MAX_SENT_DATA)" "typeof log.data !== 'string')"
page_mutant log-cap index "$CFG" '' inbox-log-cap inbox-log-cap '^the note opened from an answer of 501 logs' web/src/app.js \
  '  if (Array.isArray(logs) && logs.length > MAX_BLOCK_LOGS) throw' '  if (false) throw'
page_mutant checker-busy checker "$CFG" checker checker-busy-after-send checker-busy-after-send 'enabled while the check after the switch-on ran' web/src/checker.js \
  '    // still busy: Check and the name field stay locked until the check below and the read-back end' '    S.busy = false; // mutant'
page_mutant checker-readback checker "$CFG" checker checker-readback-forged checker-readback-forged '^ended in switched-on while the desk read back the site for another token' web/src/checker.js \
  '    if (!same || !site.on || site.floor !== ready.floor || lower(site.holder) !== ready.account) { // guard: read-back is this site' '    if (!site || !site.on || site.floor !== ready.floor || lower(site.holder) !== ready.account) { // mutant'

# review round 3, third review: what one node or a wallet change could still let through before a send or a switch-on
page_mutant node-accepting index "$CFG" '' node-closed-forged node-closed-forged '^ended in rejected; eth_sendTransaction was requested' web/src/app.js \
  "        if (!acc.ok) differs.push('the desk closed for this site'); // guard: node accepting" '        // mutant: the node accepting flag is not read'
page_mutant node-desk-endpoint index "$CFG" '' node-desk-endpoint-forged node-desk-endpoint-forged '^ended in rejected; eth_sendTransaction was requested' web/src/app.js \
  '        if (lower(dEp) !== lower(sealed.deskFrom)) differs.push(`desk endpoint ${dEp}`); // guard: node desk endpoint' '        // mutant: the node desk endpoint is not compared'
# the wallet read put back before the node check, as it was
page_mutant wallet-after-nodes index "$CFG" '' account-changed-during-node-check account-changed-during-node-check '^ended in rejected; eth_sendTransaction was requested after the wallet moved' web/src/app.js \
  '  const checkedOn = await nodesAgree(sealed);
  if (!checkedOn) return false;
  if (!(await walletUnchanged(sealed))) return false; // guard: the wallet is read again after the node answers' \
  '  if (!(await walletUnchanged(sealed))) return false; // mutant: the wallet is read before the nodes answer
  const checkedOn = await nodesAgree(sealed);
  if (!checkedOn) return false;'
page_mutant checker-impl-nodes checker "$CFG" checker checker-node-impl-forged checker-node-impl-forged '^ended in switch-ok with switch-on enabled while' web/src/checker.js \
  "    if (!(await implOnNodes())) return; // guard: each node's implementation before the check" '    // mutant: the implementation is not asked of each node before the check'
page_mutant checker-impl-nodes-send checker "$CFG" checker checker-node-impl-forged-before-send checker-node-impl-forged-before-send '^ended in rejected; eth_sendTransaction was requested while' web/src/checker.js \
  "    if (!(await implOnNodes())) return; // guard: each node's implementation before the send" '    // mutant: the implementation is not asked of each node before the send'

# review round 3, B3: a revert or an answer that cannot be read, from a node that did answer, is a disagreement. In
# each probe the other node is silent, so it cannot mask the removed guard. The switch-on answer must be a 32-byte
# word equal to the site endpoint: without the unreadable check a null answer opens switching on; without the endpoint
# comparison another word does; an unreadable answer counted as silent leaves no node answering
page_mutant checker-switch-unreadable checker "$CFG" checker checker-node-null-check checker-node-null-check '^ended in switch-ok with switch-on enabled; eth_sendTransaction was requested; rpc\.xlayer\.tech answered the switchOn check with result null' web/src/checker.js \
  '    if (odd) { // guard: an unreadable switch-on answer is a disagreement' '    if (false) { // mutant'
page_mutant checker-switch-silent checker "$CFG" checker checker-node-null-check checker-node-null-check '^ended in node-unconfirmed with switch-on disabled; eth_sendTransaction was not requested; rpc\.xlayer\.tech answered the switchOn check with result null' web/src/checker.js \
  '        else answers.push({ host: node.host, result: null, revert: null, unreadable: e && e.message ? e.message : String(e) });' '        else silent.push(node.host); // mutant: an unreadable answer counted as silent'
page_mutant checker-switch-endpoint checker "$CFG" checker checker-node-other-word checker-node-other-word '^ended in switch-ok with switch-on enabled; eth_sendTransaction was requested; rpc\.xlayer\.tech answered the switchOn check with a 32-byte word' web/src/checker.js \
  'if (lower(r) !== want) throw' 'if (false) throw'
# implOnNodes: an unreadable implementation answer counted as silent. The check then runs on xlayerrpc.okx.com alone,
# which passes, and the send asks the wallet
page_mutant checker-impl-unreadable checker "$CFG" checker checker-node-impl-unreadable checker-node-impl-unreadable '^ended in switch-ok with switch-on enabled; eth_sendTransaction was requested; xlayerrpc\.okx\.com answered the hub implementation slot' web/src/checker.js \
  '      if (e instanceof RpcDownError || e instanceof RpcError) continue;' '      continue; // mutant: every implementation answer that throws counted as silent'
# nodesAgree: a revert to accepting(site), or an accepting answer that cannot be read, counted as a confirmation
page_mutant node-unreadable index "$CFG" '' node-accepting-unreadable node-accepting-unreadable '^ended in rejected; eth_sendTransaction was requested with an accepting answer that is not whole words' web/src/app.js \
  '      } else differs.push(`an answer that could not be read (${e && e.message ? e.message : String(e)})`); // guard: an unreadable node answer is a disagreement' '      } else; // mutant: an unreadable node answer counted as confirmed'
page_mutant node-revert index "$CFG" '' node-accepting-revert node-accepting-revert '^ended in rejected; eth_sendTransaction was requested with a revert to accepting' web/src/app.js \
  '      if (e instanceof RevertError) differs.push(`a refusal to read the site (${decodeRevert(e.data).name})`); // guard: a node revert is a disagreement' '      if (e instanceof RevertError); // mutant: a node revert counted as confirmed'

# review round 3b, C1: a node that disagreed and then did not answer a later read counted as silent. The other node
# confirms its own forged floor, so the wallet is asked
page_mutant node-disagree-silent index "$CFG" '' node-disagrees-then-silent node-disagrees-then-silent '^ended in rejected; eth_sendTransaction was requested \(value 0x[0-9a-f]+\) with a floor ten times the desk floor' web/src/app.js \
  '        if (!differs.length) continue; // guard: a node that disagreed and then went silent still disagrees' '        continue; // mutant: a later silent read drops the disagreement'

# item 7: a fork started at another block than the pinned one (restarts anvil, so last)
echo "::group::mutant fork-block (anvil-start.sh)"
mutate web/test/anvil-start.sh '--fork-block-number "$FORK_BLOCK"' '--fork-block-number "$((FORK_BLOCK - 1))"'
if bash web/test/anvil-start.sh > "$OUT/fork-block.log" 2>&1; then
  cat "$OUT/fork-block.log"
  echo "mutant fork-block: anvil-start.sh accepted a fork at another block: the check does not bite"
  exit 1
fi
grep -q 'not the pinned FORK_BLOCK' "$OUT/fork-block.log" || { cat "$OUT/fork-block.log"; echo "mutant fork-block: anvil-start.sh failed, but not on the block check"; exit 1; }
grep 'not the pinned FORK_BLOCK' "$OUT/fork-block.log"
restore
CAUGHT=$((CAUGHT + 1))
note "page mutant fork-block: caught by the eth_blockNumber check in anvil-start.sh"
echo "::endgroup::"
note "page mutants: $CAUGHT caught, each by its named probe or test (a mutant that is not caught stops this script)"
