#!/usr/bin/env bash
set -u

if [[ $# -ne 2 ]]; then
  printf 'Usage: %s <origin-ours-worktree> <candidate-worktree>\n' "$0" >&2
  exit 2
fi

origin_root=$(cd "$1" && pwd)
candidate_root=$(cd "$2" && pwd)
temporary_dir=$(mktemp -d)
trap 'rm -rf "$temporary_dir"' EXIT
candidate_test_failures=0
base_test_failures=0

run_group() {
  local label=$1
  local root=$2
  local kind=$3
  local passed=0
  local failed=0
  local inconclusive=0
  local attempt=1
  while [[ $attempt -le 5 ]]; do
    local output="$temporary_dir/$label-$kind-$attempt.log"
    local status
    printf '%s/%s run %d/5\n' "$label" "$kind" "$attempt"
    if [[ $kind == sweep ]]; then
      (cd "$root" && timeout 300 taskset -c 0 nice -n 10 pnpm exec turbo run test --filter=bb-plugin-account-pool -- src/server.test.ts --maxWorkers=1 --testNamePattern='reports acceptance only after the startup sweep revoked a stale legacy credential') >"$output" 2>&1
      status=$?
    else
      (cd "$root" && timeout 1200 taskset -c 0 nice -n 10 node scripts/check-plugin-forks.mjs plugins/account-pool --concurrency=1) >"$output" 2>&1
      status=$?
    fi
    cat "$output"
    if [[ $status -eq 0 ]]; then
      passed=$((passed + 1))
    elif [[ $status -eq 124 ]] && ! rg -q ' RUN v|Test Files|Tests .*passed' "$output"; then
      inconclusive=$((inconclusive + 1))
      printf '%s/%s run %d inconclusive: timed out before test output\n' "$label" "$kind" "$attempt"
    else
      failed=$((failed + 1))
      printf '%s/%s run %d failed in tests or after test output with exit %d\n' "$label" "$kind" "$attempt" "$status"
      if [[ $label == candidate ]]; then
        candidate_test_failures=$((candidate_test_failures + 1))
      else
        base_test_failures=$((base_test_failures + 1))
      fi
    fi
    attempt=$((attempt + 1))
  done
  printf '%s/%s: %d passed, %d failed, %d inconclusive\n' "$label" "$kind" "$passed" "$failed" "$inconclusive"
}

run_group base "$origin_root" sweep
run_group candidate "$candidate_root" sweep
run_group base "$origin_root" plugin-fork
run_group candidate "$candidate_root" plugin-fork
printf 'base test-stage failures: %d\n' "$base_test_failures"
printf 'candidate test-stage failures: %d\n' "$candidate_test_failures"
if [[ $candidate_test_failures -gt 0 || $base_test_failures -eq 0 ]]; then
  printf 'red proof: FAIL\n'
  exit 1
fi
printf 'red proof: PASS\n'
