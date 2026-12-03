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

prepare_revision() {
  local label=$1
  local root=$2
  printf '%s prerequisite build\n' "$label"
  (cd "$root" && nice -n 10 pnpm exec turbo run build --filter=@bb/server) || return $?
}

run_revision() {
  local label=$1
  local root=$2
  local passed=0
  local failed=0
  local attempt=1
  while [[ $attempt -le $runs ]]; do
    printf '%s run %d/%d\n' "$label" "$attempt" "$runs"
    local started_at
    started_at=$(date +%s)
    if (cd "$root/apps/server" && timeout 600 nice -n 10 pnpm exec vitest run test/services/environments/provider-orchestration.test.ts); then
      local elapsed=$(( $(date +%s) - started_at ))
      passed=$((passed + 1))
      printf '%s run %d exit 0 elapsed %ds\n' "$label" "$attempt" "$elapsed"
    else
      status=$?
      local elapsed=$(( $(date +%s) - started_at ))
      failed=$((failed + 1))
      printf '%s run %d exit %d elapsed %ds\n' "$label" "$attempt" "$status" "$elapsed"
    fi
    attempt=$((attempt + 1))
  done
  printf '%s: %d passed, %d failed\n' "$label" "$passed" "$failed"
  [[ $failed -eq 0 ]] || failures=$((failures + 1))
}

if prepare_revision base "$base_root"; then
  run_revision base "$base_root"
else
  failures=$((failures + 1))
fi
if prepare_revision candidate "$candidate_root"; then
  run_revision candidate "$candidate_root"
else
  failures=$((failures + 1))
fi
printf 'proof groups failed: %d\n' "$failures"
[[ $failures -eq 0 ]]
