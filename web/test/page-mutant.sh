#!/usr/bin/env bash
# Mutant runs of the page. Each mutant replaces one guard (or the few guards that back each other up) with text that
# removes it, builds the page from the mutated source, and runs the probe written for that guard, which must fail with
# its own message. A substitution that matches nothing (or more than once) fails the run, and the source is restored
# after every mutant. GitHub Actions only; runs on the fork the journeys used, after them. The fork-block mutant
# restarts anvil, so it runs last and the removal test starts a fresh fork after it.
set -euo pipefail

OUT=web/test/out/mutant
mkdir -p "$OUT"
FILES=(web/src/app.js web/src/checker.js web/src/rpc.js web/test/journey.mjs web/test/anvil-start.sh)
keep() { echo "$RUNNER_TEMP/mutant-orig.$(echo "$1" | tr / _)"; }
for f in "${FILES[@]}"; do cp "$f" "$(keep "$f")"; done
restore() { for f in "${FILES[@]}"; do cp "$(keep "$f")" "$f"; done; }
trap restore EXIT
note() { echo "$1" | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"; }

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
  note "page mutant $id: caught by $probe"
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

# item 7 (T10): a node that answers another chain at load (the page's own check; the rpc layer still refuses the node,
# so the mutated page ends in another state than rpc-wrong-chain)
page_mutant load-chain index "$CFG" '' rpc-wrong-chain-at-load rpc-wrong-chain-at-load '^ended in (?!rpc-wrong-chain)' web/src/app.js \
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
echo "::group::mutant rpc-chain (unit test)"
mutate web/src/rpc.js 'const wrong = String(id).toLowerCase() !== expect; // guard: a node on another chain is not read from' 'const wrong = false; // mutant'
if node --test --test-reporter=tap --test-name-pattern='fails over to must answer chain' web/test/page.test.mjs > "$OUT/rpc-chain.log" 2>&1; then
  cat "$OUT/rpc-chain.log"
  echo "mutant rpc-chain: the unit test passed with the chain check taken out: the check does not bite"
  exit 1
fi
grep -q 'not ok .*fails over to must answer chain' "$OUT/rpc-chain.log" || { cat "$OUT/rpc-chain.log"; echo "mutant rpc-chain: the run failed, but not on the chain test"; exit 1; }
grep -E 'not ok|Missing expected rejection|AssertionError' "$OUT/rpc-chain.log" | head -5
restore
note "page mutant rpc-chain: caught by the unit test 'rpc: a node the call fails over to must answer chain 0xc4 before it is read'"
echo "::endgroup::"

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
note "page mutant fork-block: caught by the eth_blockNumber check in anvil-start.sh"
echo "::endgroup::"
note "page mutants: 13 of 13 caught"
