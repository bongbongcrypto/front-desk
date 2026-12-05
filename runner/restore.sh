#!/usr/bin/env bash
# Restores a session state saved by an earlier run (GitHub Actions only).
#   bash runner/restore.sh <run id> <artifact name> <dir> [<workflow name the run must belong to>]
# Needs GH_TOKEN with actions: read. The state holds the console file, the console's localStorage, the ledger and the
# note page; none of it is secret.
set -euo pipefail
run="${1:?run id}"
name="${2:?artifact name}"
dir="${3:?target dir}"
want="${4:-}"
[[ "$run" =~ ^[0-9]{1,20}$ ]] || { echo "the run id must be a number"; exit 1; }
if [[ -n "$want" ]]; then
  got=$(gh run view "$run" -R "$GITHUB_REPOSITORY" --json workflowName --jq .workflowName)
  [[ "$got" == "$want" ]] || { echo "run $run belongs to workflow '$got', not '$want'"; exit 1; }
fi
rm -rf "$dir"
mkdir -p "$dir"
gh run download "$run" -R "$GITHUB_REPOSITORY" -n "$name" -D "$dir"
[[ -f "$dir/console.html" ]] || { echo "artifact $name of run $run holds no session state"; exit 1; }
echo "restored $name of run $run: $(find "$dir" -type f | wc -l) files, ledger $(node -e 'const l=require(process.argv[1]);console.log(l.length+" transactions")' "$dir/ledger.json" 2>/dev/null || echo 'empty')"
