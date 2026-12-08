#!/usr/bin/env bash
# The Guard Local release's macOS smoke, the spec's "macOS runs natively on CI's throwaway runner": a real LaunchAgent,
# under a temporary root shaped like a Mac home (the folders install writes into already there). `status` must say
# running after `service install`, and `service uninstall` must leave the root as it found it.
#   guard-local/scripts/macos-smoke.sh <binary>
# It loads a real LaunchAgent: run it on a throwaway macOS runner, not your own Mac.
# Tested, against a fake binary, by scripts/test/guard-local-macos-smoke.test.sh.
set -euo pipefail

bin=${1:?usage: macos-smoke.sh <binary>}

error() {
  printf '::error::%s\n' "$1" >&2
}

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
root=$work/root
mkdir -p "$root/Library/LaunchAgents" "$root/.config" "$root/.local/state"
listing() { (cd "$root" && find . | LC_ALL=C sort); }
before=$(listing)
export GUARD_LOCAL_ROOT=$root

"$bin" service install --warden-url http://127.0.0.1:9
# launchd starts the agent just after bootstrap returns: give it up to 10 seconds to be running.
for _ in $(seq 1 20); do
  if "$bin" status >"$work/status.txt"; then break; fi
  sleep 0.5
done
cat "$work/status.txt"
if ! grep -qx 'service: running' "$work/status.txt"; then
  error "guard-local status doesn't say running after service install"
  launchctl print "gui/$(id -u)/dev.warden.guard-local" || true
  cat "$root/.local/state/guard-local/guard-local.log" || true
  exit 1
fi

"$bin" service uninstall
after=$(listing)
if [[ $after != "$before" ]]; then
  error "service uninstall didn't leave the root as it found it"
  diff <(echo "$before") <(echo "$after") || true
  exit 1
fi
echo "service uninstall left the root as it found it:"
echo "$after"
