#!/usr/bin/env bash
set -euo pipefail

worktree="${1:?usage: prove-tempremoval-git-guard.sh <worktree>}"
worktree="$(cd "$worktree" && pwd)"
scratch="$(mktemp -d "${TMPDIR:-/tmp}/tempremoval-git-guard.XXXXXX")"
cleanup() {
  rm -rf "$scratch"
}
trap cleanup EXIT

red_parent="$scratch/red-parent"
red_root="$red_parent/root"
mkdir -p "$red_root" "$red_parent/.git"
set +e
(cd "$worktree/apps/host-daemon" && TEMPREMOVAL_GIT_GUARD_PROBE="$red_root" TEMPREMOVAL_GIT_GUARD_EXPECT_GIT="$red_parent" taskset -c 0-5 pnpm exec vitest run --config vitest.config.ts --reporter=verbose src/command-handlers/temporary-removal.test.ts -t 'checks the temporary root ancestor chain')
red_status=$?
set -e
printf 'RED_EXIT=%s\n' "$red_status"
if [ "$red_status" -ne 0 ]; then exit "$red_status"; fi

red_file_parent="$scratch/red-file-parent"
red_file_root="$red_file_parent/root"
mkdir -p "$red_file_root"
printf '%s\n' 'gitdir: marker' > "$red_file_parent/.git"
set +e
(cd "$worktree/apps/host-daemon" && TEMPREMOVAL_GIT_GUARD_PROBE="$red_file_root" TEMPREMOVAL_GIT_GUARD_EXPECT_GIT="$red_file_parent" taskset -c 0-5 pnpm exec vitest run --config vitest.config.ts --reporter=verbose src/command-handlers/temporary-removal.test.ts -t 'checks the temporary root ancestor chain')
red_file_status=$?
set -e
printf 'RED_FILE_EXIT %s\n' "$red_file_status"
if [ "$red_file_status" -ne 0 ]; then exit "$red_file_status"; fi

green_root="$scratch/green-root"
mkdir -p "$green_root"
set +e
(cd "$worktree/apps/host-daemon" && TEMPREMOVAL_GIT_GUARD_PROBE="$green_root" taskset -c 0-5 pnpm exec vitest run --config vitest.config.ts --reporter=verbose src/command-handlers/temporary-removal.test.ts -t 'checks the temporary root ancestor chain')
green_status=$?
set -e
printf 'GREEN_EXIT=%s\n' "$green_status"
exit "$green_status"
