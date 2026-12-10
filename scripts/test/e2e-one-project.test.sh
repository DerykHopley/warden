#!/usr/bin/env bash
# The browser tests' one-project refusal (e2e/playwright.config.ts, #1511): a run naming `--project firefox <file>`
# (no `=`, so Playwright reads the file as a second project) is refused, and the refusal suggests the form that works,
# `--project=<browser>`, never `--project chromium`. `--list` keeps the run from starting anything if the refusal
# ever goes missing. Needs `pnpm install`; no browsers or database. Stops at the first failed assertion, exiting 1.
# Run from anywhere: scripts/test/e2e-one-project.test.sh
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
# shellcheck source-path=SCRIPTDIR source=lib/assert.sh
source "$root/scripts/test/lib/assert.sh"

set +e
out=$(cd "$root" && pnpm --filter @warden/e2e exec playwright test --list --project firefox landing.spec.ts 2>&1)
code=$?
set -e

[[ $code != 0 ]] || fail "--project firefox <file>: refused (exits non-zero)"$'\n'"--- output"$'\n'"$out"
pass "--project firefox <file>: refused (exits non-zero)"
assert_line "the refusal names the one-project rule" "Run one browser project per invocation" "$out"
assert_line "the refusal suggests --project=chromium, with the =" "--project=chromium" "$out"
assert_line "the refusal suggests --project=firefox, with the =" "--project=firefox" "$out"
assert_line "the refusal suggests --project=webkit, with the =" "--project=webkit" "$out"
assert_no_line "the refusal never suggests --project without the =" "--project chromium" "$out"

echo "e2e-one-project: all passed"
