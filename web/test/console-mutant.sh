#!/usr/bin/env bash
# Mutant builds of the owner console. Each mutant takes out one guard of web/src/console.js (one substitution that must
# match exactly once) and is built with the same config and artifact as the real console into
# web/dist/console-mutants/<id>.html. web/test/console-journey.mjs runs each one at its probe's point, inside an anvil
# snapshot, before the real console, and fails unless the probe catches it with its own message. The l1Fee mutant
# takes the l1Fee term out of the expected balance drop, and its unit test in console.test.mjs must fail with its own
# assertion message. Every file is restored after every mutant. GitHub Actions only.
#   ARTIFACT=out/FrontDesk.sol/FrontDesk.json bash web/test/console-mutant.sh
set -euo pipefail

ART="${ARTIFACT:?}"
CFG=web/console.config.json
DIR=web/dist/console-mutants
OUT=web/test/out/console-mutant
mkdir -p "$DIR" "$OUT"
FILES=(web/src/console.js web/src/console-abi.js)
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

# build ID PROBE OLD NEW: a console build with one guard taken out, caught in the journey by PROBE
build() {
  local id=$1 probe=$2
  mutate web/src/console.js "$3" "$4"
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
build sim sim-refused \
  "    await rpc.call('eth_call', [txFor(plan, false), 'latest']); // guard: the call is checked with eth_call before the wallet" '    // mutant: no eth_call before the wallet'
build readback ctor-swap \
  '  if (bad.length) { // guard: read-back' '  if (false) { // mutant: read-back taken out'
build held second-click-mint \
  'if (desk && BigInt(pre.nand) >= 1n) return' 'if (false) return'
build opened second-click-open \
  "if (desk && pre.opened === 'true') return" 'if (false) return'
build pending reload-pending \
  "    if (pend) throw new Stop('pending-blocks'" "    if (false) throw new Stop('pending-blocks'"
build lock storage-cleared \
  'if (STEP[id].paid && S.lock) throw' 'if (false) throw'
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
build silent-blocks node-one-silent \
  'silent.push(node.host);' "throw new Stop('node-unconfirmed', 'mutant: a node that does not answer blocks the step');"
# review round: C3 NAND id, C6 connect lock, C7 storage failure, C2 polled receipt, C1 saved receipts, C4 pasted
# role, C5 funded visitor
build node-nand node-nand-forged \
  "['nandId', rUint(T, SEL.NAND)], // guard" "['nandId', async () => S.nandId.toString()], // mutant"
build connect-busy click-during-connect \
  "document.body.dataset.wallet = 'connected'; // guard" "document.body.dataset.wallet = 'connected'; S.busy = false; // mutant"
build store-fails storage-write-fails \
  "try { saveHash(hash); } catch (e) { halt('stopped'" "saveHash(hash); if (false) { halt('stopped'"
build receipt-key receipt-forged-once \
  'if (receiptKey(receipt) !== values.receipt) halt(' 'if (false) halt('
build receipt-nodes deploy-receipt-forged \
  'if (confirm.length) await onNodes(confirm, keys); // guard' '// mutant: saved receipts from one node; // guard'
build pasted-role pasted-site-id \
  'S.ids = ids.slice(0, 2); // guard' 'for (const p of S.pasted) if (!ids.includes(p)) ids.push(p); S.ids = ids.slice(0, 2); // mutant'
build fund-held fund-hash-lost \
  'if (BigInt(pre.visitorBalance) >= value || BigInt(pre.visitorNonce) > 0n) return' 'if (false) return'
note "console mutants: $BUILT built into $DIR"

# the l1Fee term of the expected balance drop: its unit test must fail with its own assertion message
echo "::group::mutant l1-fee (unit test)"
python3 -I - web/src/console-abi.js 'BigInt(value) + gas + l1 - BigInt(received)' 'BigInt(value) + gas - BigInt(received)' <<'PY'
import pathlib, sys
p = pathlib.Path(sys.argv[1]); s = p.read_text()
if s.count(sys.argv[2]) != 1: sys.exit('l1-fee mutant: substitution did not match exactly once')
p.write_text(s.replace(sys.argv[2], sys.argv[3])); print('mutated', p)
PY
if node --test --test-reporter=tap --test-name-pattern='l1Fee above 0 is in the expected drop' web/test/console.test.mjs > "$OUT/l1-fee.log" 2>&1; then
  cat "$OUT/l1-fee.log"; echo "mutant l1-fee: the unit test passed with the l1Fee term taken out: the check does not bite"; exit 1
fi
SAYS='the l1Fee of a fake receipt is part of the expected balance drop'
grep -q 'not ok .*l1Fee above 0 is in the expected drop' "$OUT/l1-fee.log" || { cat "$OUT/l1-fee.log"; echo "mutant l1-fee: the run failed, but not on the named test"; exit 1; }
grep -F -q -- "$SAYS" "$OUT/l1-fee.log" || { cat "$OUT/l1-fee.log"; echo "mutant l1-fee: the named test failed, but not with: $SAYS"; exit 1; }
restore
note "console mutant l1-fee caught by the unit test 'l1Fee above 0 is in the expected drop': $(grep -F -m1 -- "$SAYS" "$OUT/l1-fee.log" | sed 's/^ *//')"
echo "::endgroup::"
