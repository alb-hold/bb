#!/usr/bin/env bash
set -u

if [[ $# -lt 2 || $# -gt 3 ]]; then
  printf 'Usage: %s <base-worktree> <candidate-worktree> [runs=5]\n' "$0" >&2
  exit 2
fi

base_root=$(cd "$1" && pwd)
candidate_root=$(cd "$2" && pwd)
runs=${3:-5}
failures=0

run_revision() {
  local label=$1
  local root=$2
  local passed=0
  local failed=0
  local attempt=1
  while [[ $attempt -le $runs ]]; do
    printf '%s run %d/%d\n' "$label" "$attempt" "$runs"
    if (cd "$root" && timeout 120 nice -n 10 pnpm exec turbo run test --filter=@bb/server -- test/services/environments/provider-orchestration.test.ts); then
      passed=$((passed + 1))
      printf '%s run %d exit 0\n' "$label" "$attempt"
    else
      status=$?
      failed=$((failed + 1))
      printf '%s run %d exit %d\n' "$label" "$attempt" "$status"
    fi
    attempt=$((attempt + 1))
  done
  printf '%s: %d passed, %d failed\n' "$label" "$passed" "$failed"
  [[ $failed -eq 0 ]] || failures=$((failures + 1))
}

run_revision base "$base_root"
run_revision candidate "$candidate_root"
printf 'proof groups failed: %d\n' "$failures"
[[ $failures -eq 0 ]]
