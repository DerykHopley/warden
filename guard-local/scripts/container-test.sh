#!/usr/bin/env bash
# Guard Local's container tests: builds the musl binary and the container-only tests, builds the systemd test image
# (guard-local/tests/container/), starts it with --systemd=always, and runs the in-container script there, as root
# for the as-root test and as the test user for the rest. Nothing reaches this machine's own user services.
#   guard-local/scripts/container-test.sh
# Builds through scripts/cargo.sh (cargo under podman) on a laptop, and with cargo directly when CI is set. What the
# test container runs is staged in a temporary folder, removed when it ends.
set -euo pipefail

crate=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
target=x86_64-unknown-linux-musl
image=localhost/guard-local-test:latest
name=guard-local-test-$$

for tool in podman jq; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "container-test.sh: $tool isn't installed; install it first." >&2
    exit 2
  fi
done

# copy_out <dir> <file>...: copies files cargo built, named as cargo names them, into <dir>.
if [[ -n "${CI:-}" ]]; then
  cargo=(cargo)
  target_dir=$crate/target
  copy_out() { cp -- "${@:2}" "$1/"; }
else
  cargo=("$crate/scripts/cargo.sh")
  target_dir=/cargo-target/target # where cargo.sh keeps cargo's target dir, in its shared volume
  copy_out() { "$crate/scripts/cargo.sh" copy-out "$@"; }
fi

stage=$(mktemp -d)
chmod 755 "$stage" # mktemp's 0700 would keep the test user in the container out
cleanup() {
  local status=$?
  if [[ $status -ne 0 ]] && podman container exists "$name"; then
    echo "--- the container's journal, for the failure above" >&2
    podman exec "$name" journalctl --no-pager --lines=80 >&2 || true
  fi
  podman rm --force --time 0 "$name" >/dev/null 2>&1 || true
  rm -rf "$stage"
  exit "$status"
}
trap cleanup EXIT

echo "--- building the musl binary and the container-only tests"
"${cargo[@]}" build --locked --target "$target"
tests=$("${cargo[@]}" test --locked --no-run --target "$target" --test container --message-format=json \
  | jq -r 'select(.reason == "compiler-artifact" and .target.name == "container" and .executable != null) | .executable')
[[ -n "$tests" ]] || { echo "container-test.sh: cargo built no container test executable" >&2; exit 1; }

copy_out "$stage" "$target_dir/$target/debug/guard-local" "$tests"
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
