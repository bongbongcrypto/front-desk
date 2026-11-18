#!/usr/bin/env bash
# Removal test of K1 itself (plan section 3, ecosystem integration): with the desk's hub.send call taken out, K1 on the
# fork must fail, and fail on the inbox check, not on anything else (RPC error, compile error, missing input). Runs in
# k1.yml after the unchanged K1 has passed. Never on a key-bearing machine.
set -euo pipefail

SRC=contracts/src/FrontDesk.sol
CALL='inboxIndex = hub.send(deskCircuits, deskTokenId, site, ref, payload);'
WANT='one new inbox entry'

n=$(grep -cF "$CALL" "$SRC" || true)
[[ "$n" == 1 ]] || { echo "expected the hub.send line exactly once in $SRC, found $n"; exit 1; }
cp "$SRC" "$RUNNER_TEMP/FrontDesk.sol.orig"
restore() { cp "$RUNNER_TEMP/FrontDesk.sol.orig" "$SRC"; }
trap restore EXIT
python3 - "$SRC" "$CALL" <<'PY'
import pathlib, sys
p, old = pathlib.Path(sys.argv[1]), sys.argv[2]
s = p.read_text()
assert s.count(old) == 1
p.write_text(s.replace(old, "inboxIndex = 0; // removal test: hub.send taken out"))
PY
grep -qF 'removal test: hub.send taken out' "$SRC" || { echo "mutation not applied"; exit 1; }
! grep -qF "$CALL" "$SRC" || { echo "hub.send still present"; exit 1; }

# the mutated desk must still compile, so a failure below is a test failure
forge build >/dev/null

block_args=()
[[ "${FORK_BLOCK:?}" == latest ]] || block_args=(--fork-block-number "$FORK_BLOCK")
set +e
out=$(forge test --match-path 'contracts/test/fork/K1.fork.t.sol' --fork-url "${RPC:?}" "${block_args[@]}" \
  --fork-retries 5 --fork-retry-backoff 2000 -vv 2>&1)
rc=$?
set -e
echo "$out"
if [[ $rc -eq 0 ]]; then
  echo "K1 PASSED with hub.send taken out: the check does not bite"
  exit 1
fi
if [[ "$out" != *"$WANT"* ]]; then
  echo "K1 failed, but not on '$WANT': not counted as caught"
  exit 1
fi
echo "K1 removal test: with hub.send taken out, K1 fails on '$WANT' (caught)" | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
