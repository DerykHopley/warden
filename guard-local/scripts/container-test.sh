#!/usr/bin/env bash
# Guard Local's container tests: builds the musl binary and the container-only tests, builds the systemd test image
# (guard-local/tests/container/), starts it with --systemd=always, and runs the in-container script there, as root
# for the as-root test and as the test user for the rest. Nothing reaches this machine's own user services. First, it
# downloads the last release's Linux x86_64 archive from GitHub, pinned below, for the upgrade test (from the cache
# folder GUARD_LOCAL_LAST_RELEASE_CACHE names, when it's set and the archive is there, as in CI, #1352; a cached
# archive that fails its check falls back to a download, with a warning naming the cache entry, #1368).
#   guard-local/scripts/container-test.sh
# Builds through scripts/cargo.sh (cargo under podman) on a laptop, and with cargo directly when CI is set. What the
# test container runs is staged in a temporary folder, removed when it ends.
# A relative XDG base directory is ignored (see the loop below), as cargo.sh does.
# Tested by scripts/test/guard-local-container-test.test.sh.
set -euo pipefail

# A relative (or empty) XDG_DATA_HOME, XDG_CONFIG_HOME, XDG_RUNTIME_DIR or XDG_STATE_HOME is ignored, as the XDG Base
# Directory spec says ("it should consider the path invalid and ignore it"): removed from the environment before any
# podman call, the cleanup's included, so each runs as with it unset. Podman would read a relative one against its
# current folder: its storage under ./rel, or no runtime dir at all (#1021, as #1000 in cargo.sh). An absolute one
# passes through.
for xdg_var in XDG_DATA_HOME XDG_CONFIG_HOME XDG_RUNTIME_DIR XDG_STATE_HOME; do
  [[ ${!xdg_var:-} == /* ]] || unset "$xdg_var"
done

crate=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
target=x86_64-unknown-linux-musl
image=localhost/guard-local-test:latest
name=guard-local-test-$$

# The last published release, for the upgrade test (#1097): its tag, and its Linux x86_64 archive's SHA-256 from that
# release's SHA256SUMS. After publishing a release, move both to it in the PR that bumps Cargo.toml to the next
# version (docs/releasing-guard-local.md, step 5). Nothing in the environment replaces them: this script's own test
# runs a copy with its fake archive's hash written in.
last_release_tag=guard-local-v0.2.0
last_release_sha256=a33e4f480ef4b81ad3ffc8c060d02e27818ddfbfb1df1c69e731fb12d187f7a4
last_release_url=https://github.com/DerykHopley/warden/releases/download/$last_release_tag/guard-local-$target.tar.gz

for tool in podman jq curl sha256sum; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "container-test.sh: $tool isn't installed; install it first." >&2
    exit 2
  fi
done

# copy_out <dir> <file>...: copies files cargo built, named as cargo names them, into <dir>.
if [[ -n "${CI:-}" ]]; then
  cargo=(cargo)
  copy_out() { cp -- "${@:2}" "$1/"; }
else
  cargo=("$crate/scripts/cargo.sh")
  copy_out() { "$crate/scripts/cargo.sh" copy-out "$@"; }
fi

# executable <kind> <name>: from cargo's JSON messages on stdin, the one executable it built for that target, as cargo
# names it (so this script never needs to know where cargo.sh keeps its target dir). Anything but one is a failure.
executable() {
  local paths count
  paths=$(jq -r --arg kind "$1" --arg name "$2" \
    'select(.reason == "compiler-artifact" and .target.name == $name and any(.target.kind[]; . == $kind)
      and .executable != null) | .executable')
  count=$(grep -c . <<<"$paths" || true)
  if ((count != 1)); then
    echo "container-test.sh: cargo built $count $1 executables named $2, not one${paths:+:$'\n'$paths}" >&2
    exit 1
  fi
  printf '%s\n' "$paths"
}

stage=$(mktemp -d)
chmod 755 "$stage" # mktemp's 0700 would keep the test user in the container out
started= # set once a container may exist, so a run that stops before then calls no podman
cleanup() {
  local status=$?
  if [[ -n $started ]]; then
    if [[ $status -ne 0 ]] && podman container exists "$name"; then
      echo "--- the container's journal, for the failure above" >&2
      podman exec "$name" journalctl --no-pager --lines=80 >&2 || true
    fi
    podman rm --force --time 0 "$name" >/dev/null 2>&1 || true
  fi
  rm -rf "$stage"
  exit "$status"
}
trap cleanup EXIT

# Before any build: the last release's archive, checked against its pinned SHA-256, staged with its SHA256SUMS line
# and its tag for the upgrade test to install. With GUARD_LOCAL_LAST_RELEASE_CACHE set (CI sets it to the folder its
# cache step restores, keyed on the tag and hash, #1352), an archive found there is used instead of a download, and
# checked against the pin just the same; with none there, the downloaded archive is copied in once it has passed the
# check, for the cache step to save. So the release page counts CI only on a cache miss. Unset, it's downloaded.
# A cached archive that fails the check falls back to a download, checked the same way (#1368): a cache key is never
# overwritten, so failing on it would fail every later run. Once the download passes, a GitHub Actions warning says
# so. In CI (GUARD_LOCAL_LAST_RELEASE_CACHE_KEY set from the restore step) it names the entry's key and the command that
# deletes it, and the cache folder is left alone, as CI saves none after a hit. With no key (a local run), the checked
# download replaces the bad file in the cache folder, so the cache heals, and the warning names the folder.
mkdir "$stage/last-release"
last_archive=$stage/last-release/guard-local-$target.tar.gz
last_release_cache=${GUARD_LOCAL_LAST_RELEASE_CACHE:-}
last_release_cache_key=${GUARD_LOCAL_LAST_RELEASE_CACHE_KEY:-}
download_last_release() {
  echo "--- downloading the last release, $last_release_tag"
  if ! said=$(curl -fsSL --proto '=https' --proto-redir '=https' --retry 3 -o "$last_archive" "$last_release_url" 2>&1)
  then
    echo "container-test.sh: couldn't download the last release, $last_release_tag, from $last_release_url" \
      "(curl: ${said:-no reason given}), so there's no upgrade to test." >&2
    exit 1
  fi
}
cached=
bad_cached_sha256= # the hash of a cached archive that failed the check, once a download replaced it
if [[ -n $last_release_cache && -f $last_release_cache/${last_archive##*/} ]]; then
  echo "--- the last release, $last_release_tag, from the cache ($last_release_cache)"
  cp -- "$last_release_cache/${last_archive##*/}" "$last_archive"
  got=$(sha256sum "$last_archive" | cut -d' ' -f1)
  if [[ $got == "$last_release_sha256" ]]; then
    cached=1
  else
    echo "--- the cached archive has SHA-256 $got, not the pinned $last_release_sha256, so it's downloaded instead"
    bad_cached_sha256=$got
    download_last_release
  fi
else
  download_last_release
fi
got=$(sha256sum "$last_archive" | cut -d' ' -f1)
if [[ $got != "$last_release_sha256" ]]; then
  echo "container-test.sh: the last release's archive ($last_release_tag, guard-local-$target.tar.gz) has SHA-256" \
    "$got, not the pinned $last_release_sha256: it isn't the published release, so nothing was built." >&2
  exit 1
fi
echo "--- the last release's archive matches the pinned SHA-256, $last_release_sha256"
if [[ -n $bad_cached_sha256 ]]; then
  bad_cache_said="container-test.sh: the cached last release archive ($last_release_tag) had SHA-256"
  bad_cache_said+=" $bad_cached_sha256, not the pinned one, so this run used a checked download instead"
  if [[ -n $last_release_cache_key ]]; then
    echo "::warning::$bad_cache_said. Delete the bad cache entry:" \
      "gh cache delete $(printf %q "$last_release_cache_key")"
  else
    cp -- "$last_archive" "$last_release_cache/"
    echo "::warning::$bad_cache_said, and replaced it with the checked download in the cache folder" \
      "($last_release_cache)."
  fi
fi
if [[ -n $last_release_cache && -z $cached && -z $bad_cached_sha256 ]]; then
  mkdir -p -- "$last_release_cache"
  cp -- "$last_archive" "$last_release_cache/"
  echo "--- saved the last release's archive to the cache ($last_release_cache)"
fi
printf '%s  %s\n' "$got" "${last_archive##*/}" >"$stage/last-release/SHA256SUMS"
printf '%s\n' "$last_release_tag" >"$stage/last-release/tag"

echo "--- building the musl binary and the container-only tests"
binary=$("${cargo[@]}" build --locked --target "$target" --message-format=json-render-diagnostics \
  | executable bin guard-local)
tests=$("${cargo[@]}" test --locked --no-run --target "$target" --test container \
  --message-format=json-render-diagnostics | executable test container)

copy_out "$stage" "$binary" "$tests"
mv "$stage/${tests##*/}" "$stage/container-tests"
cp "$crate/tests/container/in-container.sh" "$stage/in-container.sh"
# The install script's tests: its template as the repo holds it, and the binary as a release ships it, an archive
# holding one file, guard-local (as scripts/archive.sh makes it), with its SHA256SUMS line.
cp "$crate/install.sh" "$stage/install.sh"
tar -czf "$stage/guard-local-$target.tar.gz" -C "$stage" guard-local
(cd "$stage" && sha256sum "guard-local-$target.tar.gz" > SHA256SUMS)

echo "--- building the test image"
podman build --quiet --tag "$image" "$crate/tests/container" >/dev/null

echo "--- starting the container"
started=1
podman run --detach --name "$name" --systemd=always \
  --security-opt label=disable \
  --volume "$stage:/opt/guard-local:ro" \
  "$image" >/dev/null
# Wait for systemd to finish booting: "degraded" (a unit the container can't start) still means it booted.
for _ in $(seq 1 150); do
  state=$(podman exec "$name" systemctl is-system-running --wait 2>/dev/null || true)
  [[ $state == running || $state == degraded ]] && break
  sleep 0.2
done
if [[ $state != running && $state != degraded ]]; then
  echo "container-test.sh: systemd in the container didn't finish booting in 30 seconds (it says \"${state:-nothing}\")." >&2
  exit 1
fi

echo "--- as root"
podman exec "$name" /opt/guard-local/in-container.sh root
echo "--- as the test user"
podman exec --user tester --workdir /home/tester --env HOME=/home/tester "$name" \
  /opt/guard-local/in-container.sh tester
echo "--- container tests passed"
