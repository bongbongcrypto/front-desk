#!/usr/bin/env bash
# Checks the deploy inputs, read from the environment. deploy.yml runs it before anything costs gas; k1.yml runs it
# on every K1 run with good and bad inputs, so the checks are exercised without a deploy. Needs cast (Foundry).
set -euo pipefail

fail() {
  echo "deploy input check failed: $1"
  exit 1
}

# An address must be written in its EIP-55 checksummed form, so a one-character typo is caught before it becomes an
# immutable owner.
checksummed() { # name, value
  local name="$1" value="$2" want
  [[ "$value" =~ ^0x[0-9a-fA-F]{40}$ ]] || fail "$name is not a 20-byte hex address"
  [[ "$value" != "0x0000000000000000000000000000000000000000" ]] || fail "$name is the zero address"
  want=$(cast to-check-sum-address "$value")
  [[ "$value" == "$want" ]] || fail "$name must be written in its checksummed form $want"
}

checksummed DESK_OWNER "${DESK_OWNER:-}"
checksummed DEPLOYER "${DEPLOYER:-}"
[[ "${DESK_CIRCUITS:-}" =~ ^0x[0-9a-fA-F]{40}$ ]] || fail "DESK_CIRCUITS is not a 20-byte hex address"
[[ "${DESK_TOKEN_ID:-}" =~ ^[0-9]{1,30}$ ]] || fail "DESK_TOKEN_ID"
[[ "${DESK_SHARE_BPS:-}" =~ ^[0-9]{1,4}$ ]] && (( DESK_SHARE_BPS <= 5000 )) || fail "DESK_SHARE_BPS (0 to 5000)"
[[ "${MIN_POSTAGE_WEI:-}" =~ ^[1-9][0-9]{0,18}$ ]] || fail "MIN_POSTAGE_WEI (1 wei to 1 OKB)"
[[ "${RATE_INTERVAL_SECONDS:-}" =~ ^[0-9]{1,5}$ ]] && (( RATE_INTERVAL_SECONDS <= 86400 )) \
  || fail "RATE_INTERVAL_SECONDS (0 to 86400)"
echo "deploy inputs ok: owner $DESK_OWNER, deployer $DEPLOYER, circuit $DESK_CIRCUITS #$DESK_TOKEN_ID"
