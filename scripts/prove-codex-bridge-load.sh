#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 2 ]]; then
  printf 'Usage: %s <base-worktree> <candidate-worktree>\n' "$0" >&2
  exit 2
fi

base_root=$(cd "$1" && pwd)
cand_root=$(cd "$2" && pwd)
base_repeats=${BASE_REPEATS:-20}
cand_repeats=10
log_dir=$(mktemp -d)
load_pgid=""

cleanup() {
  if [[ -n "$load_pgid" ]]; then
    kill -KILL -- "-$load_pgid" 2>/dev/null || true
    wait "$load_pgid" 2>/dev/null || true
  fi
  rm -rf "$log_dir"
}
trap cleanup EXIT INT TERM

warm_worktree() {
  local label=$1
  local root=$2
  local log_file="$log_dir/warm-$label.log"
  if ! (
    cd "$root" &&
      taskset -c 0-5 pnpm exec turbo run ensure-native-modules --filter=// &&
      taskset -c 0-5 pnpm exec turbo run build --filter=@get-bb/plugin-sdk &&
      taskset -c 0-5 pnpm exec turbo run topo --filter=bb-plugin-provider-codex
  ) >"$log_file" 2>&1; then
    cat "$log_file" >&2
    exit 1
  fi
}

warm_worktree base "$base_root"
warm_worktree cand "$cand_root"

setsid taskset -c 0-5 bash -c 'for i in $(seq 8); do sh -c "while :; do :; done" & done; wait' &
load_pgid=$!

test_files=(
  "src/bridge/mcp-config-signature.stall.test.ts"
  "src/bridge/app-server-connection.test.ts"
)

run_one_file() {
  local label=$1
  local n=$2
  local root=$3
  local rel_file=$4
  local log_file="$log_dir/run-$label-$n-$(basename "$rel_file").log"
  local rc=0
  if (
    cd "$root" &&
      taskset -c 0-5 nice -n 8 pnpm exec turbo run test --only --cache=local:,remote: --filter=bb-plugin-provider-codex -- "$rel_file"
  ) >"$log_file" 2>&1; then
    rc=0
  else
    rc=$?
  fi
  printf 'RUN %s %d plugins/provider-codex/%s rc=%d\n' "$label" "$n" "$rel_file" "$rc"
  if [[ "$label" == "cand" && $rc -ne 0 ]]; then
    cat "$log_file" >&2
  fi
  return "$rc"
}

red_fails=0
for ((n = 1; n <= base_repeats; n += 1)); do
  iter_failed=0
  for rel_file in "${test_files[@]}"; do
    if ! run_one_file base "$n" "$base_root" "$rel_file"; then
      iter_failed=1
    fi
  done
  if [[ $iter_failed -ne 0 ]]; then
    red_fails=$((red_fails + 1))
  fi
done

green_passes=0
for ((n = 1; n <= cand_repeats; n += 1)); do
  iter_ok=1
  for rel_file in "${test_files[@]}"; do
    if ! run_one_file cand "$n" "$cand_root" "$rel_file"; then
      iter_ok=0
    fi
  done
  if [[ $iter_ok -eq 1 ]]; then
    green_passes=$((green_passes + 1))
  fi
done

printf 'RED_FAILS=%d/%d\n' "$red_fails" "$base_repeats"
printf 'GREEN_PASSES=%d/%d\n' "$green_passes" "$cand_repeats"

(( red_fails > 0 && green_passes == cand_repeats ))
