#!/usr/bin/env bash
# Mutant run of the page: the receipt's digest comparison is replaced with "true", the test page is built from the
# mutated source, and the "digest-forged" probe (the inbox answers another digest) must fail on it. This shows the
# probe bites on the page's own comparison, not only on the helper. GitHub Actions only; runs on the fork the
# journeys used, after them.
set -euo pipefail

SRC=web/src/app.js
CMP='digestMatches(sealed.digest, stored)'
n=$(grep -cF "$CMP" "$SRC" || true)
[[ "$n" == 1 ]] || { echo "expected the receipt digest comparison exactly once in $SRC, found $n"; exit 1; }
cp "$SRC" "$RUNNER_TEMP/app.js.orig"
restore() { cp "$RUNNER_TEMP/app.js.orig" "$SRC"; }
trap restore EXIT
python3 - "$SRC" "$CMP" <<'PY'
import pathlib, sys
p, old = pathlib.Path(sys.argv[1]), sys.argv[2]
s = p.read_text()
assert s.count(old) == 1
p.write_text(s.replace(old, "true /* mutant: digest comparison taken out */"))
PY
! grep -qF "$CMP" "$SRC" || { echo "mutation not applied"; exit 1; }

node web/build.mjs --config web/test/out/page.config.json --out web/dist/mutant/index.html
RUN_ONE=digest-forged EXPECT=fail-at:digest-forged SHOTS=0 OUT=web/test/out/mutant PAGE=web/dist/mutant/index.html node web/test/journey.mjs
echo "page mutant run: with the receipt digest comparison taken out, the digest-forged probe fails (caught)" | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
