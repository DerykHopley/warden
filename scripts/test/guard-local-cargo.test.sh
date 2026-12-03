#!/usr/bin/env bash
# Guard Local's cargo-under-podman wrapper (guard-local/scripts/cargo.sh), against a fake podman that records each
# call and a fake df that reports a set amount free, so the test runs on any machine and builds nothing:
#   - the build output goes to the one shared podman volume, never the crate folder of the checkout running it;
#   - under 20G free on podman's storage it refuses with exit 2 before calling podman, naming the clean-up commands;
#   - `cargo.sh clean` empties the shared volume, and `cargo.sh copy-out` copies a built file out of it, at any free
#     space.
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

# A fake podman: records each call's arguments, one call per line, and does nothing else.
cat >"$scratch/bin/podman" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$FAKE_LOG/podman"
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

# run_cargo <free KB> <cargo.sh args...>: output in $out, exit code in $code, podman's calls in $podman, the folder
# df was asked about in $df.
run_cargo() {
  local log
  log=$(mktemp -d "$scratch/log.XXXX")
  set +e
  out=$(env -i PATH="$scratch/bin:/usr/bin:/bin" HOME="$home" FAKE_LOG="$log" FAKE_FREE_KB="$1" \
    bash "$cargo_sh" "${@:2}" 2>&1)
  code=$?
  set -e
  podman=$(cat "$log/podman" 2>/dev/null || true)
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

# Exactly 20G free: still runs.
run_cargo $((20 * gib)) build
assert_equal "20G free: exit 0" 0 "$code"
assert_line "20G free: podman runs cargo build" "cargo build" "$podman"

# 10G free: refuses before calling podman, naming the free space and what frees it.
run_cargo $((10 * gib)) test
assert_equal "10G free: exit 2" 2 "$code"
assert_equal "10G free: no podman call" "" "$podman"
assert_line "10G free: names the free space" "10G free" "$out"
assert_line "10G free: names the 20G it needs" "20G" "$out"
assert_line "10G free: names cargo.sh clean" "guard-local/scripts/cargo.sh clean" "$out"
assert_line "10G free: names podman image prune" "podman image prune" "$out"

# cargo.sh clean empties the shared volume's target dir, and runs at any free space: it's how space is freed.
run_cargo $((10 * gib)) clean
assert_equal "clean at 10G free: exit 0" 0 "$code"
run=$(grep '^run ' <<<"$podman" || true)
assert_line "clean: podman runs cargo clean" "cargo clean" "$run"
assert_line "clean: on the shared target volume" "--volume guard-local-cargo-target:/cargo-target " "$run"
assert_line "clean: of the shared target dir" "--env CARGO_TARGET_DIR=/cargo-target/target " "$run"

# cargo.sh copy-out copies files cargo built from the shared volume into a folder on this machine, at any free space.
out_dir=$scratch/stage
mkdir -p "$out_dir"
run_cargo $((10 * gib)) copy-out "$out_dir" /cargo-target/target/x86_64-unknown-linux-musl/debug/guard-local
assert_equal "copy-out: exit 0" 0 "$code"
run=$(grep '^run ' <<<"$podman" || true)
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

echo "guard-local-cargo: all passed"
