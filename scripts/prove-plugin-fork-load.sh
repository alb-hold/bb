#!/usr/bin/env bash
set -u

if [[ $# -ne 2 ]]; then
  printf 'Usage: %s <origin-ours-worktree> <candidate-worktree>\n' "$0" >&2
  exit 2
fi

origin_root=$(cd "$1" && pwd)
candidate_root=$(cd "$2" && pwd)
failures=0

run_revision() {
  local label=$1
  local root=$2
  local passed=0
  local failed=0
  local attempt=1
  while [[ $attempt -le 5 ]]; do
    printf '%s run %d/5\n' "$label" "$attempt"
    if (cd "$root" && timeout 120 nice -n 10 pnpm exec turbo run test --filter=bb-plugin-account-pool -- --maxWorkers=1 --testNamePattern='reports acceptance only after the startup sweep revoked a stale legacy credential'); then
      passed=$((passed + 1))
    else
      status=$?
      failed=$((failed + 1))
      printf '%s run %d failed with exit %d\n' "$label" "$attempt" "$status"
    fi
    attempt=$((attempt + 1))
  done
  printf '%s: %d passed, %d failed\n' "$label" "$passed" "$failed"
  [[ $failed -eq 0 ]] || failures=$((failures + 1))
}

run_revision origin/ours "$origin_root"
run_revision candidate "$candidate_root"
printf 'red-proof groups failed: %d\n' "$failures"
[[ $failures -eq 0 ]]
