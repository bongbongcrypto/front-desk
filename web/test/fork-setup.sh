#!/usr/bin/env bash
# Prepares a running anvil fork of X Layer mainnet for the page journey, the way K1 does with real circuits: the desk
# is deployed, the real desk circuit is handed to it, and the real site circuit publishes a throwaway key and switches
# the desk on. Holders are impersonated on the fork; anvil signs for its own unlocked dev accounts, so no key is used.
# Runs in GitHub Actions only. Writes web/test/out/fork.json and web/test/out/page.config.json.
#   ANVIL=http://127.0.0.1:8545 bash web/test/fork-setup.sh
set -euo pipefail

ANVIL="${ANVIL:-http://127.0.0.1:8545}"
OUT=web/test/out
mkdir -p "$OUT"
die() { echo "fork setup FAILED: $*"; exit 1; }
cfg() { node -p "require('./k1/config.json').$1"; }
send() { # from, to, signature, args...
  local from="$1" to="$2"
  shift 2
  local r
  r=$(cast send --unlocked --from "$from" --rpc-url "$ANVIL" --json "$to" "$@") || die "transaction failed: $*"
  local st
  st=$(echo "$r" | jq -r '.status // "none"')
  [[ "$st" == 0x1 ]] && return 0
  # a missing receipt or status is unknown, not a revert
  [[ "$st" == none ]] && die "no receipt (unknown): $*"
  die "transaction reverted (status $st): $*"
}

HUB=$(cfg hub)
DESK_CPU=$(cfg desk.circuits)
DESK_ID=$(cfg desk.tokenId)
SITE_CPU=$(cfg site.circuits)
SITE_ID=$(cfg site.tokenId)
# the site's processor index in the TapeOut factory (read with cpuAt on 2026-11-25), so its name is SITE_ID.2.12
FACTORY=0x1f09daefa827f02cbb40967cc91b259763760761
SITE_CPU_INDEX=12
# anvil dev accounts 3 (deployer and desk owner) and 2 (visitor); dev accounts 0 and 1 carry EIP-7702 code on X Layer
DEPLOYER=0x90F79bf6EB2c4f870365E785982E1f101E93b906
VISITOR=0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC
SITE_KEY_LABEL=front-desk/page-journey/site-key/v1
DEMO_KEY_LABEL=$(node -p "require('./web/site.config.json').demoKeyLabel")

[[ "$(cast chain-id --rpc-url "$ANVIL")" == 196 ]] || die "anvil is not a fork of chain 196"
for a in "$DEPLOYER" "$VISITOR"; do
  [[ "$(cast code "$a" --rpc-url "$ANVIL")" == 0x ]] || die "dev account $a has code on the fork"
done
impl=$(cast storage "$HUB" 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc --rpc-url "$ANVIL")
[[ "0x${impl: -40}" == "$(cfg hubImplementation)" ]] || die "hub implementation 0x${impl: -40} is not the pinned one"
cpu=$(cast call "$FACTORY" 'cpuAt(uint256)(address)' "$SITE_CPU_INDEX" --rpc-url "$ANVIL")
[[ "${cpu,,}" == "${SITE_CPU,,}" ]] || die "factory cpuAt($SITE_CPU_INDEX) is $cpu, not the site processor"

DESK_HOLDER=$(cast call "$DESK_CPU" 'ownerOf(uint256)(address)' "$DESK_ID" --rpc-url "$ANVIL")
SITE_HOLDER=$(cast call "$SITE_CPU" 'ownerOf(uint256)(address)' "$SITE_ID" --rpc-url "$ANVIL")
for a in "$DEPLOYER" "$VISITOR" "$DESK_HOLDER" "$SITE_HOLDER"; do
  cast rpc anvil_setBalance "$a" 0x56bc75e2d63100000 --rpc-url "$ANVIL" >/dev/null # 100 OKB on the fork only
done
for a in "$DESK_HOLDER" "$SITE_HOLDER"; do cast rpc anvil_impersonateAccount "$a" --rpc-url "$ANVIL" >/dev/null; done

# the desk, with the code rule pinned in the deploy script and the proposed mainnet parameters
src=contracts/script/DeployDesk.s.sol
LEN=$(grep -oP 'CIRCUIT_CODE_LENGTH = \K[0-9]+' "$src")
PLEN=$(grep -oP 'CIRCUIT_CODE_PREFIX_LENGTH = \K[0-9]+' "$src")
PREFIX=$(grep -oP 'CIRCUIT_CODE_PREFIX = \K0x[0-9a-f]{64}' "$src")
BYTECODE=$(forge inspect contracts/src/FrontDesk.sol:FrontDesk bytecode)
ARGS=$(cast abi-encode 'c(address,address,address,uint256,uint256,uint256,uint256,uint256,uint256,bytes32)' \
  "$HUB" "$DEPLOYER" "$DESK_CPU" "$DESK_ID" 2000 500000000000000 60 "$LEN" "$PLEN" "$PREFIX")
r=$(cast send --unlocked --from "$DEPLOYER" --rpc-url "$ANVIL" --json --create "${BYTECODE}${ARGS#0x}") || die "desk deploy failed"
DESK=$(echo "$r" | jq -r .contractAddress)
[[ "$DESK" =~ ^0x[0-9a-fA-F]{40}$ ]] || die "no desk address"

send "$DESK_HOLDER" "$DESK_CPU" 'safeTransferFrom(address,address,uint256)' "$DESK_HOLDER" "$DESK" "$DESK_ID"
SITE_PUB=$(node web/test/keys.mjs "$SITE_KEY_LABEL")
send "$SITE_HOLDER" "$HUB" 'publishKey(address,uint256,uint8,uint16,bytes32,uint64)' "$SITE_CPU" "$SITE_ID" 1 0 "$SITE_PUB" 4
send "$SITE_HOLDER" "$DESK" 'switchOn(address,uint256,uint256)' "$SITE_CPU" "$SITE_ID" 500000000000000

SITE_CONTAINER=$(cast call "$HUB" 'accountOf(address,uint256)(address)' "$SITE_CPU" "$SITE_ID" --rpc-url "$ANVIL")
SITE=$(cast call "$HUB" 'endpointOf(address)(bytes32)' "$SITE_CONTAINER" --rpc-url "$ANVIL")
DESK_CONTAINER=$(cast call "$DESK" 'deskContainer()(address)' --rpc-url "$ANVIL")
mapfile -t acc < <(cast call "$DESK" 'accepting(bytes32)(bool,uint256,bytes32)' "$SITE" --rpc-url "$ANVIL" | awk '{print $1}')
[[ "${acc[0]}" == true ]] || die "accepting(site).ok is ${acc[0]}"
[[ "${acc[1]}" == 500000000000000 ]] || die "accepting(site).floor is ${acc[1]}"
[[ "${acc[2],,}" == "${SITE_PUB,,}" ]] || die "accepting(site).key ${acc[2]} is not the published key"
INBOX=$(cast call "$HUB" 'inboxCount(bytes32)(uint256)' "$SITE" --rpc-url "$ANVIL" | awk '{print $1}')

node -e '
const [desk, site, deskContainer, visitor, siteHolder, sitePub, siteKeyLabel, demoKeyLabel, inbox, siteName, deployer] = process.argv.slice(1);
const fs = require("fs");
const cfg = require("./k1/config.json");
fs.writeFileSync("web/test/out/fork.json", JSON.stringify({ forkBlock: process.env.FORK_BLOCK || null, desk, site, deskContainer, visitor, siteHolder, sitePub, siteKeyLabel, demoKeyLabel, inboxCountAtSetup: inbox, hub: cfg.hub, siteName, deployer }, null, 2));
const page = JSON.parse(fs.readFileSync("web/site.config.json", "utf8"));
page.note = "Test build for the CI journey on a local fork. Generated by web/test/fork-setup.sh; never published.";
page.desk = desk;
page.site = { circuits: cfg.site.circuits, tokenId: cfg.site.tokenId, endpoint: site }; // the endpoint the page pins
page.test = "Test build. This copy talks to a local fork of X Layer inside CI. Its sends are tests and are not on X Layer.";
page.testSenders = [visitor];
page.explorerTx = null; // a fork hash is not on the real explorer
fs.writeFileSync("web/test/out/page.config.json", JSON.stringify(page, null, 2));
// the same fork site with no demo key: notes are sealed to the site key alone, and the page has no demo copy or inbox
fs.writeFileSync("web/test/out/page.nodemo.config.json", JSON.stringify({ ...page, demoKeyLabel: "" }, null, 2));
' "$DESK" "$SITE" "$DESK_CONTAINER" "$VISITOR" "$SITE_HOLDER" "$SITE_PUB" "$SITE_KEY_LABEL" "$DEMO_KEY_LABEL" "$INBOX" "$SITE_ID.2.$SITE_CPU_INDEX" "$DEPLOYER"
echo "fork setup: desk $DESK, site $SITE, desk container $DESK_CONTAINER, inbox count $INBOX, accepting (true, 500000000000000, $SITE_PUB)"
