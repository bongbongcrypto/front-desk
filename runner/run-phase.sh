#!/usr/bin/env bash
# The step that holds the key (mainnet) or the throwaway key (rehearsal): one phase of runner/session.mjs, then the leak
# scan of its state and output whatever way the session ended. The session writes the scan result itself when it
# exits; when it was killed first (out of memory, SIGKILL) the scan runs here, in the same step, with the key still in
# this shell's environment, so the upload gate always has a result and the ledger is uploaded. GitHub Actions only.
#   PHASE=<phase> STATE=<dir> OUT=<dir> SCAN_RESULT=<file> SIGNER_KEY=<hex> bash runner/run-phase.sh
# Exits with the session's code.
set -uo pipefail
: "${PHASE:?}" "${STATE:?}" "${OUT:?}" "${SCAN_RESULT:?}"
rm -f "$SCAN_RESULT" # a result from an earlier run in this job would let the gate leave the new ledger out
node runner/session.mjs "$PHASE"
code=$?
if [[ ! -f "$SCAN_RESULT" ]]; then
  echo "run-phase: the session ended with $code and wrote no scan result; the state and output are scanned here"
  node runner/scan.mjs scan "$SCAN_RESULT" "$STATE" "$OUT"
  echo "run-phase: the scan here exited $?"
fi
exit "$code"
