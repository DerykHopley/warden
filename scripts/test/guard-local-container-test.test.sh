#!/usr/bin/env bash
# Guard Local's container-test script (guard-local/scripts/container-test.sh), against a fake podman that records
# each call and the XDG_* variables it got, and a fake cargo (with CI set, so the script calls cargo directly) that
# prints the two compiler-artifact lines the script reads. It builds no Rust and starts no container:
#   - a relative or empty XDG_DATA_HOME, XDG_CONFIG_HOME, XDG_RUNTIME_DIR or XDG_STATE_HOME is ignored: no podman call
#     gets it (podman reads a relative one against its current folder), and no rel/ folder is made (#1021);
#   - an absolute one reaches every podman call unchanged;
#   - on a failing run, the cleanup's podman calls get the same cleaned environment;
#   - the last release's archive (a fake curl serves it) is staged for the container with its SHA256SUMS line and tag,
#     and a failed download, or bytes that aren't the pinned SHA-256, stop the run before any build or podman call;
#   - nothing in the environment replaces the pinned SHA-256 (the runs that pass use a copy pinned to the fake bytes);
#   - with GUARD_LOCAL_LAST_RELEASE_CACHE set (CI's cache folder, #1352), a cached archive is used with no download,
#     a miss downloads and copies the checked archive in, and a cached archive with the wrong SHA-256 falls back to a
#     download (#1368): a right one goes on with one ::warning:: line (in CI, the key from
#     GUARD_LOCAL_LAST_RELEASE_CACHE_KEY and `gh cache delete <key>`, the folder left alone; with no key, the checked
#     download replaces the bad file and the warning names the folder), and a wrong or failed one fails the run as it
#     does on a miss, with no warning.
# Stops at the first failed assertion, exiting 1.
# Run from anywhere: scripts/test/guard-local-container-test.test.sh
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
container_test_sh="$root/guard-local/scripts/container-test.sh"
# shellcheck source=lib/assert.sh
source "$root/scripts/test/lib/assert.sh"

scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

fakes=$scratch/bin
artifacts=$scratch/artifacts # the files the fake cargo says it built
mkdir -p "$fakes" "$artifacts" "$scratch/home" "$scratch/tmp"
printf 'binary\n' >"$artifacts/guard-local"
printf 'tests\n' >"$artifacts/container-0123456789abcdef"

# A fake podman: records each call as a line of its arguments, a tab, and the XDG_* variables it got (NAME=value,
# sorted, space-separated). Like podman, it makes its image store under XDG_DATA_HOME when that's set, so a relative
# one shows up as a folder under the current one. `exec ... systemctl is-system-running` answers running; `exec` of
# in-container.sh exits FAKE_IN_CONTAINER_STATUS (0 when unset); everything else exits 0.
cat >"$fakes/podman" <<'EOF'
#!/usr/bin/env bash
vars=$(env | grep '^XDG_' | sort | paste -sd ' ' -)
printf '%s\t%s\n' "$*" "$vars" >>"$FAKE_LOG/podman"
[[ -z ${XDG_DATA_HOME+set} ]] || mkdir -p "$XDG_DATA_HOME/containers/storage"
if [[ $1 == run ]]; then
  # What the container would find of the last release under /opt/guard-local, each file's name and contents.
  for arg; do
    if [[ $arg == *:/opt/guard-local:ro ]]; then
      (cd "${arg%%:*}/last-release" && for file in *; do printf '%s: %s\n' "$file" "$(cat "$file")"; done) \
        >"$FAKE_LOG/staged"
    fi
  done
fi
if [[ $1 == exec ]]; then
  case " $* " in
    *" systemctl is-system-running "*) echo running ;;
    *"/in-container.sh "*) exit "${FAKE_IN_CONTAINER_STATUS:-0}" ;;
  esac
fi
exit 0
EOF
# A fake cargo: records each call, and prints the compiler-artifact lines for the guard-local binary and the container
# test executable, as cargo's --message-format=json does, pointing at the files in $FAKE_ARTIFACTS.
cat >"$fakes/cargo" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$FAKE_LOG/cargo"
printf '{"reason":"compiler-artifact","target":{"name":"guard-local","kind":["bin"]},"executable":"%s"}\n' \
  "$FAKE_ARTIFACTS/guard-local"
printf '{"reason":"compiler-artifact","target":{"name":"container","kind":["test"]},"executable":"%s"}\n' \
  "$FAKE_ARTIFACTS/container-0123456789abcdef"
EOF
# A fake curl: records each call, then writes $FAKE_CURL_BODY's bytes to the file after -o, as a download of the last
# release's archive does; with FAKE_CURL_STATUS set it fails with that status instead, writing nothing.
cat >"$fakes/curl" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$FAKE_LOG/curl"
if [[ -n ${FAKE_CURL_STATUS:-} ]]; then
  echo "curl: (22) The requested URL returned error: 404" >&2
  exit "$FAKE_CURL_STATUS"
fi
while (($# > 0)); do
  if [[ $1 == -o ]]; then cp "$FAKE_CURL_BODY" "$2"; fi
  shift
done
EOF
chmod +x "$fakes/podman" "$fakes/cargo" "$fakes/curl"

# What the fake curl serves for the last release's archive, and that file's SHA-256: the real archive isn't downloaded
# here. The script's pin is fixed (nothing in the environment replaces it), so the runs that need the download to pass
# run a copy of the script, under a copy of the crate's files it reads, whose only change is the pinned hash, set to
# this file's. A case with other bytes runs the script itself, against the real pin.
last_release=$scratch/last-release.tar.gz
# The name the script gives the last release's archive, in the container and in the cache folder.
archive_name=guard-local-x86_64-unknown-linux-musl.tar.gz
printf 'the last release\n' >"$last_release"
last_release_sha256=$(sha256sum "$last_release" | cut -d' ' -f1)
pinned_tag=$(sed -n "s/^last_release_tag=//p" "$container_test_sh")
pinned_sha256=$(sed -n "s/^last_release_sha256=\([0-9a-f]*\)$/\1/p" "$container_test_sh")
[[ $pinned_tag =~ ^guard-local-v[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "no pinned last_release_tag=guard-local-v<x.y.z>"
[[ $pinned_sha256 =~ ^[0-9a-f]{64}$ ]] || fail "no pinned last_release_sha256=<64 hex> in $container_test_sh"
pass "container-test.sh pins the last release, $pinned_tag, and its archive's SHA-256"

crate_copy=$scratch/crate
mkdir -p "$crate_copy/scripts" "$crate_copy/tests/container"
cp "$root/guard-local/install.sh" "$crate_copy/install.sh"
cp "$root/guard-local/tests/container/in-container.sh" "$crate_copy/tests/container/in-container.sh"
sed "s/^last_release_sha256=$pinned_sha256$/last_release_sha256=$last_release_sha256/" "$container_test_sh" \
  >"$crate_copy/scripts/container-test.sh"
assert_equal "the copy of container-test.sh differs from it only in the pinned hash" \
  "< last_release_sha256=$pinned_sha256
---
> last_release_sha256=$last_release_sha256" \
  "$(diff "$container_test_sh" "$crate_copy/scripts/container-test.sh" | tail -n +2)"

run_path=$fakes:/usr/bin:/bin # the PATH container-test.sh runs with: the fakes first
run_env=()                    # more NAME=value pairs it runs with
run_cwd=$scratch              # the folder it runs in

# The fakes are what the script finds, so a podman installed here is never called.
assert_equal "the fake podman comes first on the run's PATH" "$fakes/podman" \
  "$(env -i PATH="$run_path" bash --norc -c 'command -v podman')"
assert_equal "the fake cargo comes first on the run's PATH" "$fakes/cargo" \
  "$(env -i PATH="$run_path" bash --norc -c 'command -v cargo')"
assert_equal "the fake curl comes first on the run's PATH" "$fakes/curl" \
  "$(env -i PATH="$run_path" bash --norc -c 'command -v curl')"

# What every run starts from: the copy pinned to $last_release, which the fake curl serves. A case that wants the pin
# itself sets run_script to the script, and a failing download replaces download_env.
run_script=$crate_copy/scripts/container-test.sh
download_env=(FAKE_CURL_BODY="$last_release")

# run_container_test: output in $out, exit code in $code (124 when it ran over 20 seconds), podman's calls in $calls
# (one per line), the XDG_* variables each call got in $xdg (a line per call, empty for none), cargo's calls in $cargo,
# curl's in $curl.
run_container_test() {
  local log
  log=$(mktemp -d "$scratch/log.XXXX")
  set +e
  out=$(cd "$run_cwd" && timeout 20 env -i PATH="$run_path" HOME="$scratch/home" TMPDIR="$scratch/tmp" CI=1 \
    FAKE_LOG="$log" FAKE_ARTIFACTS="$artifacts" "${download_env[@]}" "${run_env[@]}" \
    bash --norc "$run_script" 2>&1)
  code=$?
  set -e
  calls=$(cut -f1 "$log/podman" 2>/dev/null || true)
  xdg=$(cut -f2 "$log/podman" 2>/dev/null || true)
  cargo=$(cat "$log/cargo" 2>/dev/null || true)
  curl=$(cat "$log/curl" 2>/dev/null || true)
  staged=$(cat "$log/staged" 2>/dev/null || true)
}

# assert_each_xdg <what> <expected>: every podman call got exactly <expected> as its XDG_* variables.
assert_each_xdg() {
  local count expected_lines
  count=$(grep -c . <<<"$calls" || true)
  expected_lines=$(for ((i = 0; i < count; i++)); do printf '%s\n' "$2"; done)
  assert_equal "$1" "$expected_lines" "$xdg"
}

# assert_full_run <what>: the run built the image, started the container, waited for systemd, ran the in-container
# script as root and as the test user, and removed the container, all through podman; it built through cargo directly.
assert_full_run() {
  assert_equal "$1: exit 0" 0 "$code"
  assert_line "$1: cargo builds the binary directly (CI)" "build --locked --target x86_64-unknown-linux-musl" "$cargo"
  assert_line "$1: cargo builds the container tests directly (CI)" "test --locked --no-run" "$cargo"
  assert_line "$1: podman builds the test image" "build --quiet --tag localhost/guard-local-test:latest" "$calls"
  assert_line "$1: podman starts the container" "run --detach --name guard-local-test-" "$calls"
  assert_line "$1: podman waits for systemd" "systemctl is-system-running --wait" "$calls"
  assert_line "$1: podman runs the tests as root" "/opt/guard-local/in-container.sh root" "$calls"
  assert_line "$1: podman runs the tests as the test user" "/opt/guard-local/in-container.sh tester" "$calls"
  assert_line "$1: podman removes the container" "rm --force --time 0 guard-local-test-" "$calls"
  assert_line "$1: curl downloads the last release's Linux x86_64 archive from its GitHub release" \
    "https://github.com/DerykHopley/warden/releases/download/$pinned_tag/$archive_name" \
    "$curl"
  assert_equal "$1: the container finds the last release's archive, its SHA256SUMS line and its tag" \
    "SHA256SUMS: $last_release_sha256  $archive_name
$archive_name: the last release
tag: $pinned_tag" "$staged"
}

# Relative values, run from a scratch folder: ignored, as the XDG Base Directory spec says, so the run goes on as with
# them unset, and podman makes nothing under the current folder.
rel_cwd=$scratch/rel-cwd
mkdir -p "$rel_cwd"
run_cwd=$rel_cwd
run_env=(XDG_DATA_HOME=rel XDG_CONFIG_HOME=rel XDG_RUNTIME_DIR=rel XDG_STATE_HOME=rel)
run_container_test
assert_full_run "relative XDG base directories"
assert_each_xdg "relative XDG base directories: no podman call (build, run, each exec, rm) gets any of them" ""
[[ ! -e $rel_cwd/rel ]] || fail "relative XDG base directories: no rel/ folder under the folder it ran from"
pass "relative XDG base directories: no rel/ folder under the folder it ran from"

# Empty values: ignored the same way. The relative case above already proves the run's steps, so this case and the
# absolute one check only the XDG variables.
run_env=(XDG_DATA_HOME= XDG_CONFIG_HOME= XDG_RUNTIME_DIR= XDG_STATE_HOME=)
run_container_test
assert_equal "empty XDG base directories: exit 0" 0 "$code"
assert_each_xdg "empty XDG base directories: no podman call gets any of them" ""

# Absolute values: every podman call gets all four unchanged.
abs_data=$scratch/abs-data
abs_config=$scratch/abs-config
abs_runtime=$scratch/abs-runtime
abs_state=$scratch/abs-state
run_cwd=$scratch
run_env=(XDG_DATA_HOME=$abs_data XDG_CONFIG_HOME=$abs_config XDG_RUNTIME_DIR=$abs_runtime XDG_STATE_HOME=$abs_state)
run_container_test
assert_equal "absolute XDG base directories: exit 0" 0 "$code"
assert_each_xdg "absolute XDG base directories: every podman call gets all four unchanged" \
  "XDG_CONFIG_HOME=$abs_config XDG_DATA_HOME=$abs_data XDG_RUNTIME_DIR=$abs_runtime XDG_STATE_HOME=$abs_state"

# A failing run (the in-container script exits 1) with relative values: the script fails, and its cleanup's podman
# calls (whether the container exists, its journal, removing it) get none of them either.
run_cwd=$rel_cwd
run_env=(XDG_DATA_HOME=rel XDG_CONFIG_HOME=rel XDG_RUNTIME_DIR=rel XDG_STATE_HOME=rel FAKE_IN_CONTAINER_STATUS=1)
run_container_test
[[ $code != 0 && $code != 124 ]] || fail "a failing run: exits non-zero within 20 seconds, not $code"
pass "a failing run: exits non-zero within 20 seconds"
assert_line "a failing run: the cleanup asks whether the container exists" "container exists guard-local-test-" "$calls"
assert_line "a failing run: the cleanup prints the container's journal" "journalctl --no-pager" "$calls"
assert_line "a failing run: the cleanup removes the container" "rm --force --time 0 guard-local-test-" "$calls"
assert_each_xdg "a failing run: no podman call, the cleanup's included, gets any of them" ""
[[ ! -e $rel_cwd/rel ]] || fail "a failing run: no rel/ folder under the folder it ran from"
pass "a failing run: no rel/ folder under the folder it ran from"

# The last release's archive, for the upgrade test, is downloaded and checked against its pinned SHA-256 before
# anything is built: a failed download, or other bytes, stops the run there, naming the tag, with no podman call.
run_cwd=$scratch
run_env=()
download_env=(FAKE_CURL_STATUS=22)
run_container_test
assert_equal "a failed download of the last release: exit 1" 1 "$code"
assert_line "a failed download of the last release: names the tag" \
  "couldn't download the last release, $pinned_tag" "$out"
assert_line "a failed download of the last release: passes on curl's reason" "returned error: 404" "$out"
assert_equal "a failed download of the last release: no podman call" "" "$calls"
assert_equal "a failed download of the last release: nothing built" "" "$cargo"

# Other bytes than the release's, checked against the real pin.
run_script=$container_test_sh
download_env=(FAKE_CURL_BODY="$last_release")
run_container_test
assert_equal "an archive that isn't the pinned one: exit 1" 1 "$code"
assert_line "an archive that isn't the pinned one: names the tag" "$pinned_tag" "$out"
assert_line "an archive that isn't the pinned one: names both hashes" \
  "SHA-256 $last_release_sha256, not the pinned $pinned_sha256" "$out"
assert_equal "an archive that isn't the pinned one: no podman call" "" "$calls"
assert_equal "an archive that isn't the pinned one: nothing built" "" "$cargo"

# Nothing in the environment replaces the pin: the variable that once did, set to the served bytes' hash, still meets
# the real pin, and the run stops the same way.
run_env=(GUARD_LOCAL_TEST_LAST_RELEASE_SHA256="$last_release_sha256")
run_container_test
assert_equal "an override of the pinned hash in the environment: exit 1" 1 "$code"
assert_line "an override of the pinned hash in the environment: checked against the real pin" \
  "SHA-256 $last_release_sha256, not the pinned $pinned_sha256" "$out"
assert_equal "an override of the pinned hash in the environment: no podman call" "" "$calls"

# The cache CI keeps the last release's archive in (#1352): GUARD_LOCAL_LAST_RELEASE_CACHE names a folder. An archive
# there is used instead of a download, and checked against the pin just as strictly; with none there, the archive is
# downloaded, checked, and only then copied in, for the workflow's cache step to save. Unset, nothing changes (every
# case above runs without it).
run_script=$crate_copy/scripts/container-test.sh
download_env=(FAKE_CURL_BODY="$last_release")

# A miss: an empty cache folder. The archive is downloaded, its hash match is logged, and it's copied into the cache.
cache=$scratch/cache-miss
mkdir -p "$cache"
run_env=(GUARD_LOCAL_LAST_RELEASE_CACHE="$cache")
run_container_test
# The run's steps are proven by the relative XDG case above, so a miss checks only the download and the cache.
assert_equal "a cache miss: exit 0" 0 "$code"
assert_line "a cache miss: curl downloads the archive from the release page" \
  "https://github.com/DerykHopley/warden/releases/download/$pinned_tag/$archive_name" "$curl"
assert_line "a cache miss: says it downloads the last release" "downloading the last release, $pinned_tag" "$out"
assert_line "a cache miss: logs the hash match" "matches the pinned SHA-256, $last_release_sha256" "$out"
assert_line "a cache miss: says it saved the archive to the cache" "saved the last release's archive to the cache" "$out"
assert_equal "a cache miss: the cache folder now holds the downloaded archive" "the last release" \
  "$(cat "$cache/$archive_name" 2>/dev/null || true)"

# A miss with a cache folder that doesn't exist yet: made, and the archive copied in.
cache=$scratch/cache-new/last-release
run_env=(GUARD_LOCAL_LAST_RELEASE_CACHE="$cache")
run_container_test
assert_equal "a cache miss, no cache folder yet: exit 0" 0 "$code"
assert_equal "a cache miss, no cache folder yet: the folder is made and holds the archive" "the last release" \
  "$(cat "$cache/$archive_name" 2>/dev/null || true)"

# A hit: the archive is in the cache folder, with the cache key set, as in CI. No request at all (no curl call, no
# release URL in the output), no warning, and the container finds the same archive, SHA256SUMS line and tag as after
# a download.
cache_key=guard-local-last-release-$pinned_tag-$last_release_sha256 # the key CI's restore step passes in
cache=$scratch/cache-hit
mkdir -p "$cache"
cp "$last_release" "$cache/$archive_name"
run_env=(GUARD_LOCAL_LAST_RELEASE_CACHE="$cache" GUARD_LOCAL_LAST_RELEASE_CACHE_KEY="$cache_key")
download_env=(FAKE_CURL_STATUS=22) # a download would fail: a hit must not need one
run_container_test
assert_equal "a cache hit: exit 0" 0 "$code"
assert_equal "a cache hit: no curl call" "" "$curl"
assert_no_line "a cache hit: no download from the release page" "releases/download" "$out"
assert_no_line "a cache hit: no warning" "::warning::" "$out"
assert_line "a cache hit: says the archive came from the cache" "the last release, $pinned_tag, from the cache" "$out"
assert_line "a cache hit: logs the hash match" "matches the pinned SHA-256, $last_release_sha256" "$out"
assert_equal "a cache hit: the container finds the cached archive, its SHA256SUMS line and its tag" \
  "SHA256SUMS: $last_release_sha256  $archive_name
$archive_name: the last release
tag: $pinned_tag" "$staged"

# Bytes that aren't the release's, downloaded: the message a wrong cached archive must give too.
not_the_release=$scratch/not-the-release.tar.gz
printf 'not the last release\n' >"$not_the_release"
not_the_release_sha256=$(sha256sum "$not_the_release" | cut -d' ' -f1)
cache=$scratch/cache-bad-download
mkdir -p "$cache"
run_env=(GUARD_LOCAL_LAST_RELEASE_CACHE="$cache")
download_env=(FAKE_CURL_BODY="$not_the_release")
run_container_test
assert_equal "a cache miss with a bad download: exit 1" 1 "$code"
bad_download_error=$(grep 'container-test.sh:' <<<"$out" || true)
assert_line "a cache miss with a bad download: names both hashes" \
  "SHA-256 $not_the_release_sha256, not the pinned $last_release_sha256" "$bad_download_error"
[[ ! -e $cache/$archive_name ]] || fail "a cache miss with a bad download: nothing is copied into the cache"
pass "a cache miss with a bad download: nothing is copied into the cache"

# A cached archive with the wrong SHA-256 heals (#1368): the cache's key is never overwritten, so failing on it would
# fail every later run the same way. It falls back to a download, checked just as strictly, and the run goes on with
# the downloaded archive, warning once with the cache key and the command that deletes the bad entry.
cache=$scratch/cache-wrong-hash
mkdir -p "$cache"
cp "$not_the_release" "$cache/$archive_name"
run_env=(GUARD_LOCAL_LAST_RELEASE_CACHE="$cache" GUARD_LOCAL_LAST_RELEASE_CACHE_KEY="$cache_key")
download_env=(FAKE_CURL_BODY="$last_release") # the download has the release's bytes
run_container_test
# The run goes past the check and builds, and the container finds the downloaded archive (assert_full_run's staged
# check: the served bytes, not the cached ones).
assert_full_run "a wrong cached archive, a right download"
assert_line "a wrong cached archive, a right download: says it read the cache first" \
  "the last release, $pinned_tag, from the cache" "$out"
assert_line "a wrong cached archive, a right download: then downloads the archive from the release page" \
  "https://github.com/DerykHopley/warden/releases/download/$pinned_tag/$archive_name" "$curl"
assert_line "a wrong cached archive, a right download: logs the download's hash match" \
  "matches the pinned SHA-256, $last_release_sha256" "$out"
warnings=$(grep '^::warning::' <<<"$out" || true)
assert_equal "a wrong cached archive, a right download: one ::warning:: line" 1 "$(grep -c . <<<"$warnings" || true)"
assert_line "a wrong cached archive, a right download: the warning names the cache key" "$cache_key" "$warnings"
assert_line "a wrong cached archive, a right download: the warning gives the command that deletes the entry" \
  "gh cache delete $cache_key" "$warnings"
assert_line "a wrong cached archive, a right download: the warning names the cached archive's hash" \
  "$not_the_release_sha256" "$warnings"
assert_no_line "a wrong cached archive, a right download: doesn't say it saved to the cache (no save on a hit)" \
  "saved the last release's archive to the cache" "$out"
assert_equal "a wrong cached archive, a right download: the cache folder is left as it was (no save after a hit)" \
  "not the last release" "$(cat "$cache/$archive_name" 2>/dev/null || true)"

# The same with no cache key (a local run, here from a folder with a space in its name): the local cache heals, as the
# checked download replaces the bad file in it, and the warning says so, naming the cache folder, with no gh command.
cache="$scratch/cache wrong hash local"
mkdir -p "$cache"
cp "$not_the_release" "$cache/$archive_name"
run_env=(GUARD_LOCAL_LAST_RELEASE_CACHE="$cache")
download_env=(FAKE_CURL_BODY="$last_release")
run_container_test
assert_equal "a wrong cached archive, a right download, no cache key: exit 0" 0 "$code"
warnings=$(grep '^::warning::' <<<"$out" || true)
assert_equal "a wrong cached archive, a right download, no cache key: one ::warning:: line" 1 \
  "$(grep -c . <<<"$warnings" || true)"
assert_line "a wrong cached archive, a right download, no cache key: the warning names the cache folder" \
  "$cache" "$warnings"
assert_line "a wrong cached archive, a right download, no cache key: the warning says it replaced the file" \
  "replaced it with the checked download" "$warnings"
assert_no_line "a wrong cached archive, a right download, no cache key: no gh cache command" "gh cache" "$warnings"
assert_no_line "a wrong cached archive, a right download, no cache key: no rm command" "rm " "$warnings"
assert_equal "a wrong cached archive, a right download, no cache key: the cache folder now holds the download" \
  "the last release" "$(cat "$cache/$archive_name" 2>/dev/null || true)"

# A wrong cached archive and a wrong download: it fails as a bad download does, with the same hash message, before
# any build or podman call, and no warning claims a heal.
cache=$scratch/cache-wrong-hash-bad-download
mkdir -p "$cache"
cp "$not_the_release" "$cache/$archive_name"
run_env=(GUARD_LOCAL_LAST_RELEASE_CACHE="$cache" GUARD_LOCAL_LAST_RELEASE_CACHE_KEY="$cache_key")
download_env=(FAKE_CURL_BODY="$not_the_release")
run_container_test
assert_equal "a wrong cached archive, a wrong download: exit 1" 1 "$code"
assert_line "a wrong cached archive, a wrong download: it did download" \
  "https://github.com/DerykHopley/warden/releases/download/$pinned_tag/$archive_name" "$curl"
assert_equal "a wrong cached archive, a wrong download: the same message as a bad download" "$bad_download_error" \
  "$(grep 'container-test.sh:' <<<"$out" || true)"
assert_no_line "a wrong cached archive, a wrong download: no warning" "::warning::" "$out"
assert_equal "a wrong cached archive, a wrong download: no podman call" "" "$calls"
assert_equal "a wrong cached archive, a wrong download: nothing built" "" "$cargo"

# A wrong cached archive and a download that fails to arrive: it fails as a failed download does, with no warning.
cache=$scratch/cache-wrong-hash-no-download
mkdir -p "$cache"
cp "$not_the_release" "$cache/$archive_name"
run_env=(GUARD_LOCAL_LAST_RELEASE_CACHE="$cache" GUARD_LOCAL_LAST_RELEASE_CACHE_KEY="$cache_key")
download_env=(FAKE_CURL_STATUS=22)
run_container_test
assert_equal "a wrong cached archive, a failed download: exit 1" 1 "$code"
assert_line "a wrong cached archive, a failed download: names the tag" \
  "couldn't download the last release, $pinned_tag" "$out"
assert_no_line "a wrong cached archive, a failed download: no warning" "::warning::" "$out"
assert_equal "a wrong cached archive, a failed download: no podman call" "" "$calls"

echo "guard-local-container-test: all passed"
