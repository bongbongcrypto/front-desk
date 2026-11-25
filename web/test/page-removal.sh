#!/usr/bin/env bash
# Removal test of the page journey (plan section 3): with the desk's hub.send call taken out (the same mutation as
# ci/k1-removal.sh), the journey on a fresh fork must fail, and fail on the inbox step, not before it. GitHub Actions
# only; runs after the unchanged journey has passed.
set -euo pipefail

SRC=contracts/src/FrontDesk.sol
CALL='inboxIndex = hub.send(deskCircuits, deskTokenId, site, ref, payload);'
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

bash web/test/anvil-start.sh
bash web/test/fork-setup.sh
node web/build.mjs --config web/test/out/page.config.json --out web/dist/removal/index.html
EXPECT=fail-at-inbox SHOTS=0 OUT=web/test/out/removal PAGE=web/dist/removal/index.html node web/test/journey.mjs
echo "page removal test: with hub.send taken out, the journey fails on the inbox step (caught)" | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
