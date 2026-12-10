#!/usr/bin/env bash
# Runs inside Guard Local's test container only (guard-local/scripts/container-test.sh starts it there):
#   in-container.sh root     the as-root tests (the binary's and the install script's), run by root
#   in-container.sh tester   the keyring round-trip, then the container-only cargo tests, as the test user
# Anywhere else it refuses before touching systemctl, so it never reaches a laptop's user services.
set -euo pipefail

refuse() {
  echo "in-container.sh: refusing to run: $1. It runs only inside Guard Local's test container; use guard-local/scripts/container-test.sh." >&2
  exit 2
}

[[ -e /run/.containerenv ]] || refuse "this isn't a podman container (no /run/.containerenv)"
[[ "$(cat /proc/1/comm 2>/dev/null)" == systemd ]] || refuse "systemd isn't PID 1"
[[ -e /etc/guard-local-test-container ]] || refuse "this isn't Guard Local's test image (no /etc/guard-local-test-container)"

tests=/opt/guard-local/container-tests
export GUARD_LOCAL_BIN=/opt/guard-local/guard-local

case "${1:-}" in
  root)
    [[ "$(id -u)" == 0 ]] || refuse "'root' runs as root"
    exec "$tests" --ignored --exact --test-threads=1 \
      as_root_install_is_refused_before_writing_anything \
      as_root_the_install_script_stops_before_downloading_or_writing \
      as_root_uninstall_stops_before_removing_anything
    ;;
  tester)
    [[ "$(id -u)" != 0 ]] || refuse "'tester' runs as the test user"
    ;;
  *)
    echo "usage: in-container.sh root|tester" >&2
    exit 2
    ;;
esac

uid=$(id -u)
export XDG_RUNTIME_DIR=/run/user/$uid
export DBUS_SESSION_BUS_ADDRESS=unix:path=$XDG_RUNTIME_DIR/bus

# Linger starts the user manager at boot; wait for it and its session bus.
for _ in $(seq 1 150); do
  [[ -S $XDG_RUNTIME_DIR/bus ]] && break
  sleep 0.1
done
# "degraded" (a unit the container can't start) still means it's up.
systemctl --user is-system-running --wait >/dev/null || true
systemctl --user show --property=Version >/dev/null

# The keyring, before the cargo tests: `guard-local login` keeps its token there and `service uninstall` deletes it,
# so it's set up first, and the keyring files it writes under the real home are there before any test lists it.
# The login keyring has no password (gnome-keyring's unencrypted, textual format), written before any daemon starts,
# so every daemon D-Bus starts finds it unlocked, a restarted one included (#1620), and nothing asks for a prompt
# (there's no display). The container is thrown away, and holds only the tests' made-up tokens.
keyrings=$HOME/.local/share/keyrings
mkdir -p "$keyrings"
chmod 700 "$keyrings"
printf '[keyring]\ndisplay-name=login\nctime=0\nmtime=0\nlock-on-idle=false\nlock-after=false\n' >"$keyrings/login.keyring"
chmod 600 "$keyrings/login.keyring"
printf 'login' >"$keyrings/default"
expected="guard-local-keyring-check-$RANDOM"
echo -n "$expected" | secret-tool store --label="Guard Local container check" service guard-local-test account tester
actual=$(secret-tool lookup service guard-local-test account tester)
if [[ "$actual" != "$expected" ]]; then
  echo "in-container.sh: the keyring didn't round-trip: stored '$expected', looked up '$actual'" >&2
  exit 1
fi
echo "keyring: secret-tool store then lookup round-tripped under the container's D-Bus session"

# gnome-keyring 48 can abort under many short-lived Secret Service connections, as the service's keyring reads make
# (GNOME/gnome-keyring#206, #1620): D-Bus starts a new daemon on the next call, which must find the keyring unlocked
# too, or every read the tests wait on asks for a prompt there's no display for. So the daemon is killed the way it
# aborts, and the entry looked up again from the new one.
daemons=$(pgrep --exact gnome-keyring-d || true)
if [[ -z $daemons ]]; then
  echo "in-container.sh: no gnome-keyring-daemon is running after the round-trip" >&2
  exit 1
fi
# shellcheck disable=SC2086 # one PID per word
kill -TRAP $daemons
for _ in $(seq 1 50); do
  pgrep --exact gnome-keyring-d >/dev/null || break
  sleep 0.1
done
actual=$(secret-tool lookup service guard-local-test account tester || true)
if [[ "$actual" != "$expected" ]]; then
  echo "in-container.sh: the keyring didn't come back unlocked after its daemon stopped: stored '$expected'," \
    "looked up '$actual'" >&2
  exit 1
fi
echo "keyring: a restarted gnome-keyring-daemon still finds the entry, with no prompt"

# The container-only cargo tests.
"$tests" --ignored --test-threads=1 --skip as_root
