#!/usr/bin/env bash
# Guard Local's cargo-under-podman wrapper (guard-local/scripts/cargo.sh), against a fake podman that records each
# call and a fake df that reports a set amount free, so the test runs on any machine and builds nothing:
#   - the build output goes to the one shared podman volume, never the crate folder of the checkout running it;
#   - under 20G free on podman's storage it refuses with exit 2 before calling podman, naming the clean-up commands;
#   - `cargo.sh clean` empties the shared volume, and `cargo.sh copy-out` copies a built file out of it, at any free
#     space;
#   - a relative XDG_STATE_HOME, XDG_DATA_HOME, XDG_CONFIG_HOME or XDG_RUNTIME_DIR is ignored all the way through: podman
#     mounts the records by an absolute path, and no podman call gets the relative value; an absolute one reaches it;
#   - with a tool it needs missing or failing (no sha256sum or shasum, or a failing sha256sum, id or dirname) it stops
#     before podman rather than building with an empty value.
# Stops at the first failed assertion, exiting 1.
# Run from anywhere: scripts/test/guard-local-cargo.test.sh
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
cargo_sh="$root/guard-local/scripts/cargo.sh"
crate="$root/guard-local"
# shellcheck source=lib/assert.sh
source "$root/scripts/test/lib/assert.sh"

scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

home=$scratch/home
storage=$home/.local/share/containers/storage # rootless podman's storage, for a user with no storage.conf
mkdir -p "$scratch/bin" "$storage"

# A fake podman: records each call's arguments, one call per line, and the XDG_* variables it was called with, as a
# line per call of `<subcommand>:` and each NAME=value after it, sorted; and does nothing else.
cat >"$scratch/bin/podman" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$FAKE_LOG/podman"
{
  printf '%s:' "$1"
  env | grep '^XDG_' | sort | while IFS= read -r var; do printf ' %s' "$var"; done
  printf '\n'
} >>"$FAKE_LOG/podman-xdg"
EOF
# A fake df: `df -Pk <dir>` with FAKE_FREE_KB kilobytes available, recording the folder it was asked about.
cat >"$scratch/bin/df" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "${!#}" >>"$FAKE_LOG/df"
printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\n'
printf '/dev/fake 943718400 1 %s 50%% /var/home\n' "$FAKE_FREE_KB"
EOF
chmod +x "$scratch/bin/podman" "$scratch/bin/df"

gib=1048576 # kilobytes

default_path=$scratch/bin:/usr/bin:/bin
cargo_path=$default_path # the PATH cargo.sh runs with
cargo_home=$home         # the HOME cargo.sh runs with
cargo_env=()             # more NAME=value pairs cargo.sh runs with
cargo_cwd=$PWD           # the folder cargo.sh runs in

# run_cargo <free KB> <cargo.sh args...>: output in $out, exit code in $code (124 when it ran over 10 seconds),
# podman's calls in $podman, the XDG_* variables each call got in $podman_xdg, the folder df was asked about in $df.
run_cargo() {
  local log
  log=$(mktemp -d "$scratch/log.XXXX")
  set +e
  out=$(cd "$cargo_cwd" && timeout 10 env -i PATH="$cargo_path" HOME="$cargo_home" FAKE_LOG="$log" FAKE_FREE_KB="$1" \
    "${cargo_env[@]}" bash "$cargo_sh" "${@:2}" 2>&1)
  code=$?
  set -e
  podman=$(cat "$log/podman" 2>/dev/null || true)
  podman_xdg=$(cat "$log/podman-xdg" 2>/dev/null || true)
  df=$(cat "$log/df" 2>/dev/null || true)
}

# 100G free: cargo runs, with its target dir in the shared volume, not in the crate folder.
run_cargo $((100 * gib)) test
assert_equal "100G free: exit 0" 0 "$code"
assert_equal "100G free: df checks podman's storage" "$storage" "$df"
run=$(grep '^run ' <<<"$podman" || true)
assert_line "100G free: podman runs cargo test" "cargo test" "$run"
assert_line "100G free: the shared target volume is mounted" \
  "--volume guard-local-cargo-target:/cargo-target " "$run"
assert_line "100G free: cargo's target dir is in the shared volume" \
  "--env CARGO_TARGET_DIR=/cargo-target/target/" "$run"
assert_no_line "100G free: nothing mounts the crate's target folder" "$crate/target" "$run"
assert_no_line "100G free: cargo's target dir isn't the crate's" "CARGO_TARGET_DIR=/work" "$run"

# Each checkout builds in a folder of its own inside the shared volume. Cargo names the crate's build the same in every
# checkout and judges it fresh by file times alone, so with one folder for all, a checkout whose files are older than
# another checkout's last build would run that build unchanged (#958).
target_dir_of() { grep -o 'CARGO_TARGET_DIR=[^ ]*' <<<"$1"; }
this_checkout=$(target_dir_of "$run")
[[ $this_checkout =~ ^CARGO_TARGET_DIR=/cargo-target/target/[0-9a-f]{16}$ ]] ||
  fail "100G free: cargo's target dir is the shared one plus 16 hex characters, not $this_checkout"
pass "100G free: cargo's target dir is the shared one plus 16 hex characters"
other=$scratch/other/guard-local # a second checkout of the crate
mkdir -p "$other/scripts"
cp "$cargo_sh" "$other/scripts/cargo.sh"
cargo_sh=$other/scripts/cargo.sh
run_cargo $((100 * gib)) test
other_checkout=$(target_dir_of "$(grep '^run ' <<<"$podman")")
assert_line "another checkout: its target dir is in the shared volume too" "CARGO_TARGET_DIR=/cargo-target/target/" \
  "$other_checkout"
[[ $other_checkout != "$this_checkout" ]] || fail "another checkout: a target dir of its own, not $this_checkout"
pass "another checkout: a target dir of its own"
run_cargo $((100 * gib)) test
assert_equal "the same checkout again: the same target dir, so it builds on its last build" "$other_checkout" \
  "$(target_dir_of "$(grep '^run ' <<<"$podman")")"
ln -s "$scratch/other" "$scratch/other-link"
cargo_sh=$scratch/other-link/guard-local/scripts/cargo.sh
run_cargo $((100 * gib)) test
assert_equal "the same checkout through a symlinked path: the same target dir" "$other_checkout" \
  "$(target_dir_of "$(grep '^run ' <<<"$podman")")"
cargo_sh="$root/guard-local/scripts/cargo.sh"

# Each build records which checkout its folder belongs to, on this machine, named by the hash in its target dir and
# holding the crate's real path, so a later build can tell when that checkout is gone (#992).
records=$home/.local/state/guard-local/cargo-checkouts
this_hash=${this_checkout##*/}
other_hash=${other_checkout##*/}
assert_equal "a build's record: named by its target dir's hash, holding the crate's real path" \
  "$(cd "$crate" && pwd -P)" "$(cat "$records/$this_hash" 2>/dev/null || true)"
assert_equal "another checkout's record: holds its real path" "$(cd "$other" && pwd -P)" \
  "$(cat "$records/$other_hash" 2>/dev/null || true)"
assert_equal "the symlinked path writes the same record, not one of its own: two records" \
  "$(printf '%s\n' "$this_hash" "$other_hash" | sort)" "$(ls "$records" | sort)"

# A record holding a path that isn't a folder is a gone checkout: the build's podman run removes its folder (the
# hash is in the run's arguments, and the records folder is mounted so the run removes the record after it). A record
# holding a checkout that still exists names nothing.
gone_hash=aaaaaaaaaaaaaaaa
live_hash=bbbbbbbbbbbbbbbb
printf '%s\n' "$scratch/gone/guard-local" >"$records/$gone_hash"
printf '%s\n' "$other" >"$records/$live_hash"
run_cargo $((100 * gib)) test
assert_equal "a gone checkout's record: the build still runs, exit 0" 0 "$code"
run=$(grep '^run ' <<<"$podman" || true)
assert_line "a gone checkout's record: the run names its hash to remove" "$gone_hash" "$run"
assert_no_line "a live checkout's record: the run doesn't name its hash" "$live_hash" "$run"
assert_no_line "another live checkout's record: the run doesn't name its hash" "$other_hash" "$run"
assert_line "a gone checkout's record: the run mounts the records folder" "--volume $records:" "$run"
rm "$records/$live_hash"

# A record that isn't a gone checkout's by its name or its contents names nothing and stays: a name that isn't 16
# lowercase hex characters (it may be another run's file mid-write, or not ours), an empty record, or a relative path.
not_ours=(ABCDEFABCDEFABCD abcdefabcdef 0123456789abcdef0 .tmp.Xk3q9z)
for name in "${not_ours[@]}"; do printf '%s\n' "$scratch/gone/guard-local" >"$records/$name"; done
: >"$records/cccccccccccccccc"
printf '%s\n' "gone/guard-local" >"$records/dddddddddddddddd"
run_cargo $((100 * gib)) test
assert_equal "records that aren't gone checkouts': exit 0" 0 "$code"
run=$(grep '^run ' <<<"$podman" || true)
for name in "${not_ours[@]}" cccccccccccccccc dddddddddddddddd; do
  assert_no_line "a record named $name: the run doesn't name it" "${name:0:12}" "$run"
  [[ -f $records/$name ]] || fail "a record named $name: left in place"
  pass "a record named $name: left in place"
done
assert_line "the gone checkout's record beside them: still named" "$gone_hash" "$run"
for name in "${not_ours[@]}" cccccccccccccccc dddddddddddddddd; do rm "$records/$name"; done

# A records folder that can't be written (a file where it should be) stops the build with exit 2 before podman,
# naming the folder.
blocked_home=$scratch/blocked-home
mkdir -p "$blocked_home/.local/state/guard-local"
: >"$blocked_home/.local/state/guard-local/cargo-checkouts"
cargo_home=$blocked_home
run_cargo $((100 * gib)) test
assert_equal "an unwritable records folder: exit 2" 2 "$code"
assert_equal "an unwritable records folder: no podman call" "" "$podman"
assert_line "an unwritable records folder: names it" "$blocked_home/.local/state/guard-local/cargo-checkouts" "$out"
cargo_home=$home

# A relative XDG_STATE_HOME, XDG_DATA_HOME, XDG_CONFIG_HOME or XDG_RUNTIME_DIR is ignored all the way through, as the
# XDG Base Directory spec says: the records go under $HOME/.local/state and podman mounts them by an absolute path
# (podman reads a relative one as a volume name), df checks podman's storage under $HOME/.local/share (#998), and no
# podman call gets any of them, since podman reads each relative to its current folder (#1000). An absolute one is
# still used, and reaches podman unchanged.
rel_cwd=$scratch/rel-cwd
mkdir -p "$rel_cwd"
cargo_cwd=$rel_cwd
cargo_env=(XDG_STATE_HOME=rel XDG_DATA_HOME=rel XDG_RUNTIME_DIR=rel XDG_CONFIG_HOME=rel)
run_cargo $((100 * gib)) test
assert_equal "relative XDG base directories: no podman call (build and run) gets any of them" \
  $'build:\nrun:' "$podman_xdg"
assert_equal "a relative XDG_STATE_HOME: exit 0" 0 "$code"
run=$(grep '^run ' <<<"$podman" || true)
assert_line "a relative XDG_STATE_HOME: podman mounts the records under \$HOME/.local/state" \
  "--volume $records:/cargo-checkouts " "$run"
assert_equal "a relative XDG_STATE_HOME: the record is written under \$HOME/.local/state" \
  "$(cd "$crate" && pwd -P)" "$(cat "$records/$this_hash" 2>/dev/null || true)"
[[ ! -e $rel_cwd/rel ]] || fail "a relative XDG_STATE_HOME: no rel/ folder under the current folder"
pass "a relative XDG_STATE_HOME: no rel/ folder under the current folder"
assert_equal "a relative XDG_DATA_HOME: df checks podman's storage under \$HOME/.local/share" "$storage" "$df"
rel_out=$scratch/rel-out
mkdir -p "$rel_out"
run_cargo $((100 * gib)) clean
assert_equal "relative XDG base directories, clean: exit 0" 0 "$code"
assert_equal "relative XDG base directories, clean: no podman call gets any of them" $'build:\nrun:' "$podman_xdg"
run_cargo $((100 * gib)) copy-out "$rel_out" /cargo-target/target/x86_64-unknown-linux-musl/debug/guard-local
assert_equal "relative XDG base directories, copy-out: exit 0" 0 "$code"
assert_equal "relative XDG base directories, copy-out: no podman call gets any of them" $'build:\nrun:' "$podman_xdg"
abs_state=$scratch/abs-state
abs_data=$scratch/abs-data
abs_config=$scratch/abs-config
abs_runtime=$scratch/abs-runtime
cargo_env=(XDG_STATE_HOME=$abs_state XDG_DATA_HOME=$abs_data XDG_CONFIG_HOME=$abs_config XDG_RUNTIME_DIR=$abs_runtime)
run_cargo $((100 * gib)) test
assert_line "an absolute XDG_STATE_HOME: podman mounts the records there" \
  "--volume $abs_state/guard-local/cargo-checkouts:/cargo-checkouts " "$(grep '^run ' <<<"$podman" || true)"
abs_xdg="XDG_CONFIG_HOME=$abs_config XDG_DATA_HOME=$abs_data XDG_RUNTIME_DIR=$abs_runtime XDG_STATE_HOME=$abs_state"
assert_equal "absolute XDG base directories: each reaches the build's podman calls unchanged" \
  "build: $abs_xdg"$'\n'"run: $abs_xdg" "$podman_xdg"
cargo_env=()
cargo_cwd=$PWD

# The records as they stand, to show a command that should leave them alone does.
list_records() { ls -A "$records" | sort; }

# Exactly 20G free: still runs.
run_cargo $((20 * gib)) build
assert_equal "20G free: exit 0" 0 "$code"
assert_line "20G free: podman runs cargo build" "cargo build" "$podman"

# 10G free: refuses before calling podman, naming the free space and what frees it.
before=$(list_records)
run_cargo $((10 * gib)) test
assert_equal "10G free: exit 2" 2 "$code"
assert_equal "10G free: no podman call" "" "$podman"
assert_equal "10G free: no record written or removed" "$before" "$(list_records)"
fresh_home=$scratch/fresh-state-home
mkdir -p "$fresh_home"
cargo_home=$fresh_home
run_cargo $((10 * gib)) test
assert_equal "10G free, no records yet: exit 2" 2 "$code"
[[ ! -e $fresh_home/.local/state ]] || fail "10G free, no records yet: no records folder made"
pass "10G free, no records yet: no records folder made"
cargo_home=$home
assert_line "10G free: names the free space" "10G free" "$out"
assert_line "10G free: names the 20G it needs" "20G" "$out"
assert_line "10G free: names cargo.sh clean" "guard-local/scripts/cargo.sh clean" "$out"
assert_line "10G free: names podman image prune" "podman image prune" "$out"

# cargo.sh clean empties the shared volume's target dir, and runs at any free space: it's how space is freed.
before=$(list_records)
run_cargo $((10 * gib)) clean
assert_equal "clean at 10G free: exit 0" 0 "$code"
run=$(grep '^run ' <<<"$podman" || true)
assert_line "clean: podman runs cargo clean" "cargo clean" "$run"
assert_line "clean: on the shared target volume" "--volume guard-local-cargo-target:/cargo-target " "$run"
assert_line "clean: of the shared target dir" "--env CARGO_TARGET_DIR=/cargo-target/target " "$run"
assert_equal "clean: no record written or removed" "$before" "$(list_records)"
assert_no_line "clean: names no gone checkout's folder to remove" "$gone_hash" "$run"
assert_no_line "clean: doesn't mount the records folder" "$records" "$run"

# cargo.sh copy-out copies files cargo built from the shared volume into a folder on this machine, at any free space.
out_dir=$scratch/stage
mkdir -p "$out_dir"
before=$(list_records)
run_cargo $((10 * gib)) copy-out "$out_dir" /cargo-target/target/x86_64-unknown-linux-musl/debug/guard-local
assert_equal "copy-out: exit 0" 0 "$code"
run=$(grep '^run ' <<<"$podman" || true)
assert_equal "copy-out: no record written or removed" "$before" "$(list_records)"
assert_no_line "copy-out: names no gone checkout's folder to remove" "$gone_hash" "$run"
assert_no_line "copy-out: doesn't mount the records folder" "$records" "$run"
assert_line "copy-out: mounts the shared target volume" "--volume guard-local-cargo-target:/cargo-target " "$run"
assert_line "copy-out: mounts the folder to copy to" "--volume $out_dir:/out " "$run"
assert_line "copy-out: copies the file there" \
  "cp -- /cargo-target/target/x86_64-unknown-linux-musl/debug/guard-local /out/" "$run"

# copy-out of a path outside the shared target dir: refused, with no podman call.
run_cargo $((100 * gib)) copy-out "$out_dir" /etc/passwd
assert_equal "copy-out outside the target dir: exit 2" 2 "$code"
assert_equal "copy-out outside the target dir: no podman call" "" "$podman"
assert_line "copy-out outside the target dir: says why" "/cargo-target/target/" "$out"

# copy-out of a path that climbs out of the target dir with ..: refused like any path outside it.
run_cargo $((100 * gib)) copy-out "$out_dir" /cargo-target/target/../../etc/passwd
assert_equal "copy-out with ..: exit 2" 2 "$code"
assert_equal "copy-out with ..: no podman call" "" "$podman"
assert_line "copy-out with ..: says why" ".." "$out"

# copy-out into a folder that doesn't exist: refused before podman, printing the fix.
run_cargo $((100 * gib)) copy-out "$scratch/missing" /cargo-target/target/x86_64-unknown-linux-musl/debug/guard-local
assert_equal "copy-out to a missing folder: exit 2" 2 "$code"
assert_equal "copy-out to a missing folder: no podman call" "" "$podman"
assert_line "copy-out to a missing folder: prints the fix" "mkdir -p $scratch/missing" "$out"

# copy-out with no files, or no folder either: the usage, once, with exit 2.
run_cargo $((100 * gib)) copy-out "$out_dir"
assert_equal "copy-out with no files: exit 2" 2 "$code"
assert_equal "copy-out with no files: no podman call" "" "$podman"
assert_equal "copy-out with no files: the usage, once" 1 "$(grep -c '^usage: cargo.sh copy-out' <<<"$out")"
run_cargo $((100 * gib)) copy-out
assert_equal "copy-out with no folder: exit 2" 2 "$code"
assert_equal "copy-out with no folder: the usage, once" 1 "$(grep -c '^usage: cargo.sh copy-out' <<<"$out")"

# A value a build depends on that cargo.sh can't work out stops it with exit 2 before podman, naming the tool that
# failed, rather than building with an empty value (#962): bash doesn't carry set -e into a $(...) substitution.

# fake_tool <bin folder> <name> <exit code>: a <name> there that prints nothing and exits with that code.
fake_tool() {
  mkdir -p "$1"
  printf '#!/usr/bin/env bash\nexit %s\n' "$3" >"$1/$2"
  chmod +x "$1/$2"
}

# No hash tool: a PATH of only the tools cargo.sh needs besides sha256sum and shasum, plus the fake podman and df.
nohash=$scratch/nohash-bin
mkdir -p "$nohash"
for tool in bash dirname id awk cat; do ln -s "$(command -v "$tool")" "$nohash/$tool"; done
ln -s "$scratch/bin/podman" "$nohash/podman"
ln -s "$scratch/bin/df" "$nohash/df"
cargo_path=$nohash
run_cargo $((100 * gib)) test
assert_equal "no hash tool: exit 2" 2 "$code"
assert_equal "no hash tool: no podman call" "" "$podman"
assert_line "no hash tool: names sha256sum" "sha256sum" "$out"
assert_line "no hash tool: names shasum" "shasum" "$out"

# No hash tool: clean and copy-out work out no checkout's folder, so they still run.
run_cargo $((100 * gib)) clean
assert_equal "no hash tool, clean: exit 0" 0 "$code"
run=$(grep '^run ' <<<"$podman" || true)
assert_line "no hash tool, clean: podman runs cargo clean" "cargo clean" "$run"
assert_line "no hash tool, clean: of the shared target dir" "--env CARGO_TARGET_DIR=/cargo-target/target " "$run"
run_cargo $((100 * gib)) copy-out "$out_dir" /cargo-target/target/x86_64-unknown-linux-musl/debug/guard-local
assert_equal "no hash tool, copy-out: exit 0" 0 "$code"
assert_line "no hash tool, copy-out: copies the file" "cp -- /cargo-target/target/" "$(grep '^run ' <<<"$podman" || true)"

# A sha256sum that fails: no folder of this checkout's, so no build.
fake_tool "$scratch/failing-hash-bin" sha256sum 1
cargo_path=$scratch/failing-hash-bin:$default_path
run_cargo $((100 * gib)) test
assert_equal "a failing sha256sum: exit 2" 2 "$code"
assert_equal "a failing sha256sum: no podman call" "" "$podman"
assert_line "a failing sha256sum: names it" "sha256sum" "$out"

# An id that fails: cargo.sh can't tell where podman's storage is, so it stops rather than guess root's.
fake_tool "$scratch/failing-id-bin" id 1
cargo_path=$scratch/failing-id-bin:$default_path
run_cargo $((100 * gib)) test
assert_equal "a failing id: exit 2" 2 "$code"
assert_equal "a failing id: no podman call" "" "$podman"
assert_no_line "a failing id: df isn't asked about root's storage" "/var/lib/containers/storage" "$df"
assert_line "a failing id: names id -u" "id -u" "$out"

# A dirname that fails, with a podman storage folder that doesn't exist yet: it stops rather than looping for ever.
fake_tool "$scratch/failing-dirname-bin" dirname 1
cargo_path=$scratch/failing-dirname-bin:$default_path
cargo_home=$scratch/fresh-home # no .local/share/containers/storage yet
mkdir -p "$cargo_home"
run_cargo $((100 * gib)) test
[[ $code != 124 ]] || fail "a failing dirname: stops within 10 seconds"
pass "a failing dirname: stops within 10 seconds"
[[ $code != 0 ]] || fail "a failing dirname: a non-zero exit"
pass "a failing dirname: a non-zero exit"
assert_equal "a failing dirname: no podman call" "" "$podman"
# The case above stops at cargo.sh's first line, where bash refuses `cd ""`. A dirname that works for cargo.sh's own
# path and fails for every other reaches storage()'s walk up to a folder that exists, which looped for ever before
# #962.
mkdir -p "$scratch/storage-dirname-bin"
cat >"$scratch/storage-dirname-bin/dirname" <<EOF
#!/usr/bin/env bash
case \$1 in */cargo.sh) exec $(command -v dirname) "\$@" ;; esac
exit 1
EOF
chmod +x "$scratch/storage-dirname-bin/dirname"
cargo_path=$scratch/storage-dirname-bin:$default_path
run_cargo $((100 * gib)) test
assert_equal "a dirname failing in storage's walk up: exit 2, within 10 seconds" 2 "$code"
assert_equal "a dirname failing in storage's walk up: no podman call" "" "$podman"
assert_line "a dirname failing in storage's walk up: names dirname" "dirname" "$out"
cargo_path=$default_path
cargo_home=$home

echo "guard-local-cargo: all passed"
