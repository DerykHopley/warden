#!/usr/bin/env bash
# Guard Local's macOS smoke (guard-local/scripts/macos-smoke.sh), against a fake guard-local, so the test runs on any
# machine: `status` must say running after `service install`, and `service uninstall` must leave the temporary root as
# it found it. The real launchd run is the release workflow's. Stops at the first failed assertion, exiting 1.
# Run from anywhere: scripts/test/guard-local-macos-smoke.test.sh
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
smoke="$root/guard-local/scripts/macos-smoke.sh"

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  exit 1
}
pass() { printf 'ok: %s\n' "$1"; }

# assert_equal <what> <expected> <actual>
assert_equal() {
  [[ "$2" == "$3" ]] || fail "$1"$'\n'"--- expected"$'\n'"$2"$'\n'"--- got"$'\n'"$3"
  pass "$1"
}

# assert_line <what> <fixed string> <text>: some line of the text contains it.
assert_line() {
  grep -qF -- "$2" <<<"$3" || fail "$1: no line contains: $2"$'\n'"--- in"$'\n'"$3"
  pass "$1"
}

scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

# A fake guard-local under $GUARD_LOCAL_ROOT. FAKE: ok, or not-running (status says stopped), or leaves-file
# (uninstall leaves its log behind).
cat >"$scratch/guard-local" <<'EOF'
#!/usr/bin/env bash
agent=$GUARD_LOCAL_ROOT/Library/LaunchAgents/dev.warden.guard-local.plist
state=$GUARD_LOCAL_ROOT/.local/state/guard-local
case "$*" in
  "service install --warden-url http://127.0.0.1:9") touch "$agent" && mkdir -p "$state" && touch "$state/guard-local.log" ;;
  status) if [[ -f $agent && $FAKE != not-running ]]; then echo "service: running"; else echo "service: stopped"; fi ;;
  "service uninstall") rm -f "$agent" && if [[ $FAKE != leaves-file ]]; then rm -rf "$state"; fi ;;
  *) echo "unexpected: $*" >&2 && exit 2 ;;
esac
EOF
chmod +x "$scratch/guard-local"

# run_smoke <FAKE>: output in $out, exit code in $code.
run_smoke() {
  set +e
  out=$(env -i PATH=/usr/bin:/bin TMPDIR="$scratch" FAKE="$1" bash "$smoke" "$scratch/guard-local" 2>&1)
  code=$?
  set -e
}

run_smoke ok
assert_equal "running, then uninstalled cleanly: exit 0" 0 "$code"
assert_line "running, then uninstalled cleanly: says so" "service uninstall left the root as it found it" "$out"

run_smoke not-running
assert_equal "status doesn't say running: exit 1" 1 "$code"
assert_line "status doesn't say running: says so" "doesn't say running after service install" "$out"

run_smoke leaves-file
assert_equal "uninstall leaves a file: exit 1" 1 "$code"
assert_line "uninstall leaves a file: says so" "didn't leave the root as it found it" "$out"
assert_line "uninstall leaves a file: names it" "guard-local.log" "$out"

echo "guard-local-macos-smoke: all passed"
