#!/usr/bin/env bash
# Restores a session state saved by an earlier run (GitHub Actions only).
#   bash runner/restore.sh <run id> <artifact name> <dir> [<workflow file the run must belong to> [<phase that resumes>]]
# Needs GH_TOKEN with actions: read. The state holds the console file, the console's localStorage, the ledger and the
# note page; none of it is secret, but its console file sets the signer's allow-list, so on mainnet it is taken only
# from a run of the named workflow file, on main, started by workflow_dispatch in this repository (a workflow's name
# can be copied by any branch; its file path, branch and event cannot). The run's conclusion is not checked: a halted
# or failed phase is what gets resumed. With a phase, the state must end in a phase that may come before it.
set -euo pipefail
run="${1:?run id}"
name="${2:?artifact name}"
dir="${3:?target dir}"
want="${4:-}"
phase="${5:-}"
fail() { echo "restore: $*"; exit 1; }
[[ "$run" =~ ^[0-9]{1,20}$ ]] || fail "the run id must be a number"
if [[ -n "$want" ]]; then
  meta=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$run" --jq '[.path, .head_branch, .event, .repository.full_name, (.head_repository.full_name // "")] | @tsv')
  IFS=$'\t' read -r wpath branch event repo headrepo <<<"$meta"
  [[ "$wpath" == "$want" ]] || fail "run $run belongs to $wpath, not $want"
  [[ "$branch" == main ]] || fail "run $run ran on branch $branch, not main"
  [[ "$event" == workflow_dispatch ]] || fail "run $run was started by $event, not workflow_dispatch"
  [[ "$repo" == "$GITHUB_REPOSITORY" && "$headrepo" == "$GITHUB_REPOSITORY" ]] || fail "run $run is not of this repository's own main"
fi
rm -rf "$dir"
mkdir -p "$dir"
gh run download "$run" -R "$GITHUB_REPOSITORY" -n "$name" -D "$dir"
[[ -f "$dir/console.html" ]] || fail "artifact $name of run $run holds no session state"
if [[ -n "$phase" ]]; then
  last=$(node -e 'try { console.log(require(process.argv[1]).phase || "none"); } catch { console.log("none"); }' "$dir/results.json")
  case "$phase" in
    preflight | rebuild) ok='.*' ;;
    session1) ok='none|preflight|session1|rebuild' ;;
    note) ok='session1|note|rebuild' ;;
    withdraw) ok='note|withdraw|rebuild' ;;
    session2) ok='withdraw|session2|rebuild' ;;
    *) fail "unknown phase $phase" ;;
  esac
  [[ "$last" =~ ^($ok)$ ]] || { rm -rf "$dir"; fail "the state of run $run ends in phase $last; phase $phase follows $ok"; }
  echo "the state ends in phase $last; $phase may follow it"
fi
echo "restored $name of run $run: $(find "$dir" -type f | wc -l) files, ledger $(node -e 'const l=require(process.argv[1]);console.log(l.length+" transactions")' "$dir/ledger.json" 2>/dev/null || echo 'empty')"
