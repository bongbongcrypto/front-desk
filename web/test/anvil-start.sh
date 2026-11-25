#!/usr/bin/env bash
# Starts (or restarts) an anvil fork of X Layer mainnet on 127.0.0.1:8545 for the page journey. GitHub Actions only.
#   RPC=https://rpc.xlayer.tech FORK_BLOCK=76800000 bash web/test/anvil-start.sh
set -euo pipefail
pidfile="${RUNNER_TEMP:?}/anvil.pid"
if [[ -f "$pidfile" ]]; then
  kill "$(cat "$pidfile")" 2>/dev/null || true
  sleep 1
fi
[[ "${FORK_BLOCK:?}" =~ ^[0-9]+$ ]] || { echo "FORK_BLOCK must be a block number"; exit 1; }
# FOUNDRY_OFFLINE (set by ci/setup.sh for forge) is dropped here: the fork itself reads the X Layer RPC
env -u FOUNDRY_OFFLINE anvil --fork-url "${RPC:?}" --fork-block-number "$FORK_BLOCK" --port 8545 \
  --retries 5 --fork-retry-backoff 2000 >> "$RUNNER_TEMP/anvil.log" 2>&1 &
echo $! > "$pidfile"
for _ in $(seq 1 90); do
  cid=$(curl -sf -H 'content-type: application/json' --data '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' \
    http://127.0.0.1:8545 2>/dev/null | jq -r .result 2>/dev/null || true)
  if [[ "$cid" == 0xc4 ]]; then
    # the journey runs on the pinned block: a fork at any other block is refused before anything is mined
    bn=$(curl -sf -H 'content-type: application/json' --data '{"jsonrpc":"2.0","id":2,"method":"eth_blockNumber","params":[]}'       http://127.0.0.1:8545 | jq -r .result)
    [[ "$bn" =~ ^0x[0-9a-fA-F]+$ ]] || { echo "anvil gave no block number ($bn)"; exit 1; }
    if (( bn != FORK_BLOCK )); then
      echo "anvil fork is at block $((bn)), not the pinned FORK_BLOCK $FORK_BLOCK"
      exit 1
    fi
    echo "anvil fork of chain 196 at block $((bn)) is up (eth_blockNumber equals the pinned FORK_BLOCK)"
    exit 0
  fi
  sleep 1
done
echo "anvil did not come up"; tail -50 "$RUNNER_TEMP/anvil.log"; exit 1
