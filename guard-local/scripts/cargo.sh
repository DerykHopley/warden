#!/usr/bin/env bash
# Runs cargo for Guard Local inside the pinned Rust image under podman, so nothing Rust is installed on the laptop.
#   guard-local/scripts/cargo.sh <cargo args>      e.g. cargo.sh test, cargo.sh run -- --version
#   guard-local/scripts/cargo.sh clean             empties the shared target dir (below), for every checkout
#   guard-local/scripts/cargo.sh copy-out <dir> <file>...
#                                                  copies files cargo built (as cargo names them, under
#                                                  /cargo-target/target/) into <dir> on this machine
# The crate is mounted at /work and the repository's contracts/ read-only at /contracts, where the crate finds it as
# ../contracts (the Device API drift test reads its OpenAPI document there). The cargo registry, rustup's toolchains
# (with rust-toolchain.toml's components and targets) and cargo's target dirs stay in named podman volumes between
# runs. The target dirs are in one volume shared by every checkout, so worktrees don't each keep a full target/ in the
# crate folder, and `cargo.sh clean` empties it for all of them. Each checkout builds in a folder of its own there,
# /cargo-target/target/<hash of the crate's real path>: cargo names the crate's build the same in every checkout and
# judges it fresh by file times alone, so with one folder for all, a checkout whose files are older than another
# checkout's last build would run that build unchanged (#958). Two builds in one checkout wait on cargo's lock.
# /cargo-target/target is a folder inside the volume, so `cargo clean` can remove it whole.
# Under 20G free on the filesystem holding podman's storage, it refuses with exit 2 before calling podman (except for
# clean and copy-out, which build nothing). CI calls cargo directly instead, from the whole checkout.
# The image is the pinned Rust image plus musl-tools (scripts/cargo.Containerfile), built here on first use and taken
# from podman's cache after that.
# Tested by scripts/test/guard-local-cargo.test.sh.
set -euo pipefail

image=localhost/guard-local-cargo:1.100.1
target_volume=guard-local-cargo-target
target_mount=/cargo-target # where the shared target volume is mounted
target_dir=$target_mount/target # every checkout's target dir, emptied by clean
needed_gib=20
scripts=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
crate=$(cd "$scripts/.." && pwd)

if ! command -v podman >/dev/null 2>&1; then
  echo "cargo.sh: podman isn't installed; it runs cargo in a container, so install podman first." >&2
  exit 2
fi

# die <message>: stops cargo.sh with exit 2, before podman. The helpers below run in a $(...) substitution, where bash
# doesn't carry set -e, so each checks its own commands and dies; their callers add `|| exit 2` (#962).
die() {
  echo "cargo.sh: $*" >&2
  exit 2
}

# This checkout's target dir: the same on every run from this crate folder, by whichever path (pwd -P), and another for
# any other checkout.
checkout_target_dir() {
  local real hash tool
  real=$(cd "$crate" && pwd -P) || die "couldn't work out this checkout's build folder: cd into $crate failed."
  if command -v sha256sum >/dev/null 2>&1; then
    tool=sha256sum
    hash=$(printf '%s\n' "$real" | sha256sum) || hash=
  elif command -v shasum >/dev/null 2>&1; then
    tool=shasum # macOS
    hash=$(printf '%s\n' "$real" | shasum -a 256) || hash=
  else
    die "neither sha256sum nor shasum is on PATH; a build needs one of them to name this checkout's build folder" \
      "(sha256sum comes with coreutils on Linux; macOS ships shasum)."
  fi
  hash=${hash:0:16}
  [[ $hash =~ ^[0-9a-f]{16}$ ]] || die "couldn't work out this checkout's build folder: $tool failed or printed no hash."
  printf '%s/%s\n' "$target_dir" "$hash"
}

# The folder holding podman's storage, as podman's defaults place it (or its nearest folder that exists yet), found
# without calling podman.
storage() {
  local uid dir parent
  uid=$(id -u) || uid= # an empty uid would compare equal to 0 and pass for root
  [[ $uid =~ ^[0-9]+$ ]] || die "\`id -u\` failed, so it can't tell where podman keeps its storage to check its free space."
  if ((uid == 0)); then
    dir=/var/lib/containers/storage
  else
    dir=${XDG_DATA_HOME:-$HOME/.local/share}/containers/storage
  fi
  while [[ ! -d $dir ]]; do
    parent=$(dirname "$dir") || parent=
    [[ -n $parent && $parent != "$dir" ]] ||
      die "\`dirname $dir\` failed while looking for the folder holding podman's storage, to check its free space."
    dir=$parent
  done
  printf '%s\n' "$dir"
}

# Refuses, with exit 2, when the filesystem holding podman's storage has under $needed_gib G free.
check_free_space() {
  local dir free_kb
  dir=$(storage) || exit 2
  free_kb=$(df -Pk "$dir" | awk 'NR == 2 { print $4 }')
  if ((free_kb < needed_gib * 1048576)); then
    {
      echo "cargo.sh: only $((free_kb / 1048576))G free on the filesystem holding podman's storage ($dir); a build needs ${needed_gib}G."
      echo "Free space first, then run it again:"
      echo "  guard-local/scripts/cargo.sh clean   # empties Guard Local's shared build folder"
      echo "  podman image prune                   # removes images no container uses"
    } >&2
    exit 2
  fi
}

usage() {
  echo "usage: cargo.sh copy-out <dir> <file under $target_dir/>..." >&2
  exit 2
}

build_image() {
  podman build --quiet --tag "$image" --file "$scripts/cargo.Containerfile" "$scripts" >/dev/null
}

# copy_out <dir> <file>...: checks the folder and each file before calling podman, then copies the files there.
copy_out() {
  (($# >= 2)) || usage
  local out=$1 file
  [[ -d $out ]] || { echo "cargo.sh copy-out: $out isn't a folder; make it first: mkdir -p $out" >&2; exit 2; }
  out=$(cd "$out" && pwd) # podman mounts an absolute path only
  for file in "${@:2}"; do
    [[ $file == "$target_dir"/* ]] || { echo "cargo.sh copy-out: $file isn't under $target_dir/" >&2; exit 2; }
    [[ /$file/ != */../* ]] || { echo "cargo.sh copy-out: $file has a .. in it; name it under $target_dir/ without one" >&2; exit 2; }
  done
  build_image
  exec podman run --rm \
    --security-opt label=disable \
    --volume "$target_volume:$target_mount" \
    --volume "$out:/out" \
    "$image" cp -- "${@:2}" /out/
}

case ${1:-} in
  copy-out) copy_out "${@:2}" ;;
  clean) cargo_target_dir=$target_dir ;; # every checkout's; it frees space, so it runs at any free space
  *)
    check_free_space
    cargo_target_dir=$(checkout_target_dir) || exit 2
    ;;
esac

build_image
# label=disable: no SELinux relabel of the crate on every run.
exec podman run --rm --interactive \
  --security-opt label=disable \
  --volume "$crate:/work" \
  --volume "$crate/../contracts:/contracts:ro" \
  --volume guard-local-cargo-registry:/usr/local/cargo/registry \
  --volume guard-local-rustup:/usr/local/rustup \
  --volume "$target_volume:$target_mount" \
  --env CARGO_TARGET_DIR="$cargo_target_dir" \
  --workdir /work \
  --env CARGO_TERM_COLOR="${CARGO_TERM_COLOR:-auto}" \
  "$image" cargo "$@"
