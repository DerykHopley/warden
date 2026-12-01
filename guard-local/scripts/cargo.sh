#!/usr/bin/env bash
# Runs cargo for Guard Local inside the pinned Rust image under podman, so nothing Rust is installed on the laptop.
#   guard-local/scripts/cargo.sh <cargo args>      e.g. cargo.sh test, cargo.sh run -- --version
# The crate is mounted at /work and the repository's contracts/ read-only at /contracts, where the crate finds it as
# ../contracts (the Device API drift test reads its OpenAPI document there); the cargo registry and rustup's
# toolchains (with rust-toolchain.toml's components and targets) stay in two named podman volumes between runs, and
# target/ stays in the crate folder. CI calls cargo directly instead, from the whole checkout.
set -euo pipefail

image=docker.io/library/rust:1.100.1-trixie
crate=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)

if ! command -v podman >/dev/null 2>&1; then
  echo "cargo.sh: podman isn't installed; it runs cargo in a container, so install podman first." >&2
  exit 2
fi

# label=disable: no SELinux relabel of the crate (and its target/) on every run.
exec podman run --rm --interactive \
  --security-opt label=disable \
  --volume "$crate:/work" \
  --volume "$crate/../contracts:/contracts:ro" \
  --volume guard-local-cargo-registry:/usr/local/cargo/registry \
  --volume guard-local-rustup:/usr/local/rustup \
  --workdir /work \
  --env CARGO_TERM_COLOR="${CARGO_TERM_COLOR:-auto}" \
  "$image" cargo "$@"
