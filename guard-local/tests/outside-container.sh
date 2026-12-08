#!/usr/bin/env bash
# Run on a host, outside any test container (the CI runner does): checks the two guards that keep the container
# tests off a real machine's user services.
#   1. tests/container/in-container.sh refuses with exit 2, and never calls systemctl (a fake one records any call).
#   2. the container-only cargo tests, run with --ignored, panic at their first line.
#   guard-local/tests/outside-container.sh
# Uses cargo directly when CI is set, else scripts/cargo.sh.
set -euo pipefail

crate=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

echo "--- the in-container script refuses outside the container"
mkdir "$work/bin"
printf '#!/bin/sh\necho "systemctl $*" >> "%s/systemctl-calls"\n' "$work" > "$work/bin/systemctl"
chmod +x "$work/bin/systemctl"
for who in tester root; do
  status=0
  PATH="$work/bin:$PATH" "$crate/tests/container/in-container.sh" "$who" > "$work/out" 2>&1 || status=$?
  cat "$work/out"
  if [[ $status -ne 2 ]]; then
    echo "outside-container.sh: in-container.sh $who exited $status, not 2" >&2
    exit 1
  fi
  grep -q "refusing to run" "$work/out" || { echo "outside-container.sh: it didn't say why" >&2; exit 1; }
  if [[ -e "$work/systemctl-calls" ]]; then
    echo "outside-container.sh: in-container.sh called systemctl:" >&2
    cat "$work/systemctl-calls" >&2
    exit 1
  fi
done

echo "--- the container-only cargo tests panic outside the container"
if [[ -n "${CI:-}" ]]; then cargo=(cargo); else cargo=("$crate/scripts/cargo.sh"); fi
status=0
"${cargo[@]}" test --locked --test container -- --ignored > "$work/out" 2>&1 || status=$?
if [[ $status -eq 0 ]]; then
  cat "$work/out"
  echo "outside-container.sh: the container-only tests passed outside the container" >&2
  exit 1
fi
ran=$(grep -c '^test .* \.\.\. ' "$work/out" || true)
panicked=$(grep -c "container-only test: it runs only inside Guard Local's test container" "$work/out" || true)
if [[ $ran -eq 0 || $panicked -ne $ran ]]; then
  cat "$work/out"
  echo "outside-container.sh: $ran tests ran, but $panicked panicked on the container check" >&2
  exit 1
fi
echo "all $ran container-only tests panicked on their first line"
echo "--- outside-container checks passed"
