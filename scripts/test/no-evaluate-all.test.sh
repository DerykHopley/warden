#!/usr/bin/env bash
# The warden/no-evaluate-all eslint rule (#1481): its valid and invalid cases, and the repo's eslint config running it
# on e2e/ only. The cases live in scripts/eslint/no-evaluate-all.test.mjs, run with Node's test runner.
# Run from anywhere: scripts/test/no-evaluate-all.test.sh
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$root"
node --test scripts/eslint/no-evaluate-all.test.mjs
