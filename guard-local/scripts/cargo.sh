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
# Each build records which checkout its folder belongs to, in ~/.local/state/guard-local/cargo-checkouts/<hash> (under
# $XDG_STATE_HOME when it's an absolute path) holding the crate's real path, and
# removes the folders (and records) of checkouts that are gone, inside its own podman run before cargo starts. A build holds its folder's lock, /cargo-target/locks/<hash>,
# shared while cargo runs, and a gone checkout's folder is removed only under that lock taken exclusive without
# waiting, so never while a build uses it (#992). Folders built before #992 have no record: `cargo.sh clean` clears
# them.
# Under 20G free on the filesystem holding podman's storage, it refuses with exit 2 before calling podman (except for
# clean and copy-out, which build nothing). CI calls cargo directly instead, from the whole checkout.
# A relative XDG_DATA_HOME, XDG_CONFIG_HOME, XDG_RUNTIME_DIR or XDG_STATE_HOME is ignored, as the XDG Base Directory
# spec says: cargo.sh unsets it before reading it or calling podman, so podman runs as with it unset. An absolute one
# reaches podman unchanged.
# The image is the pinned Rust image plus musl-tools (scripts/cargo.Containerfile), built here on first use and taken
# from podman's cache after that.
# Tested by scripts/test/guard-local-cargo.test.sh.
set -euo pipefail

image=localhost/guard-local-cargo:1.100.1
target_volume=guard-local-cargo-target
target_mount=/cargo-target # where the shared target volume is mounted
target_dir=$target_mount/target # every checkout's target dir, emptied by clean
locks_dir=$target_mount/locks   # a lock per checkout's folder, held shared by its builds
# A relative (or empty) XDG base directory is ignored all the way through, as the XDG Base Directory spec says ("it
# should consider the path invalid and ignore it"): removed from the environment before anything reads it, so cargo.sh
# and every podman call run as with it unset. Podman would read a relative one against its current folder: its storage
# under ./rel, its config from ./rel/containers, or no runtime dir at all (#998, #1000). An absolute one passes through.
for xdg_var in XDG_DATA_HOME XDG_CONFIG_HOME XDG_RUNTIME_DIR XDG_STATE_HOME; do
  [[ ${!xdg_var:-} == /* ]] || unset "$xdg_var"
done
# A record per checkout on this machine, named by its folder's hash and holding the crate's real path.
records=${XDG_STATE_HOME:-$HOME/.local/state}/guard-local/cargo-checkouts
needed_gib=20
scripts=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
crate=$(cd "$scripts/.." && pwd)

if ! command -v podman >/dev/null 2>&1; then
  echo "cargo.sh: podman isn't installed; it runs cargo in a container, so install podman first." >&2
  exit 2
fi

# die <message>: stops cargo.sh with exit 2, before podman. Each helper below checks its own commands and dies, as bash
# doesn't carry set -e into a $(...) substitution; a caller that runs one in a substitution adds `|| exit 2` (#962).
die() {
  echo "cargo.sh: $*" >&2
  exit 2
}

# find_checkout: sets checkout_real (the crate's real path), checkout_hash (16 hex characters of its sha256) and
# cargo_target_dir (this checkout's target dir): the same on every run from this crate folder, by whichever path
# (pwd -P), and another for any other checkout.
find_checkout() {
  local real hash hash_cmd
  real=$(cd "$crate" && pwd -P) || die "couldn't work out this checkout's build folder: cd into $crate failed."
  if command -v sha256sum >/dev/null 2>&1; then
    hash_cmd=(sha256sum)
  elif command -v shasum >/dev/null 2>&1; then
    hash_cmd=(shasum -a 256) # macOS
  else
    die "neither sha256sum nor shasum is on PATH; a build needs one of them to name this checkout's build folder" \
      "(sha256sum comes with coreutils on Linux; macOS ships shasum)."
  fi
  hash=$(printf '%s\n' "$real" | "${hash_cmd[@]}") || hash=
  hash=${hash:0:16}
  [[ $hash =~ ^[0-9a-f]{16}$ ]] ||
    die "couldn't work out this checkout's build folder: ${hash_cmd[0]} failed or printed no hash."
  checkout_real=$real
  checkout_hash=$hash
  cargo_target_dir=$target_dir/$hash
}

# record_checkout: writes this checkout's record, $records/<hash> holding the crate's real path, so a later build can
# tell when this checkout is gone. Written to a temporary file there and moved into place, so another run never reads
# it half-written (the temporary file's name isn't a hash, so a reader skips it).
record_checkout() {
  local tmp
  mkdir -p "$records" 2>/dev/null && [[ -d $records && -w $records ]] ||
    die "couldn't make the folder recording which checkout each build folder belongs to: $records"
  tmp=$(mktemp "$records/.tmp.XXXXXX") || die "couldn't write a record in $records"
  if ! { printf '%s\n' "$checkout_real" >"$tmp" && mv -f "$tmp" "$records/$checkout_hash"; }; then
    rm -f "$tmp"
    die "couldn't write this checkout's record in $records"
  fi
}

# gone_checkouts: the hashes, space-separated, of the records holding an absolute path that isn't a folder on this
# machine: checkouts that are gone, whose build folders the run removes. A record with any other name than 16 lowercase
# hex characters, or empty, or not holding an absolute path, names nothing (it may be another run's file mid-write, or
# not ours); so does this checkout's own.
gone_checkouts() {
  local record name path gone=()
  for record in "$records"/*; do
    name=${record##*/}
    [[ $name =~ ^[0-9a-f]{16}$ && $name != "$checkout_hash" && -f $record ]] || continue
    path=$(cat -- "$record" 2>/dev/null) || continue
    [[ $path == /* && ! -d $path ]] || continue
    gone+=("$name")
  done
  printf '%s\n' "${gone[*]}"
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
    dir=${XDG_DATA_HOME:-$HOME/.local/share}/containers/storage # a relative one is already unset, above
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

# In the container, before cargo: removes each gone checkout's folder and then its record, only under that folder's lock
# taken exclusive without waiting, so never one a build is using (a held lock keeps both, and a later build tries
# again; a failed rm keeps the record, likewise). Then runs cargo holding this checkout's lock shared. The lock files
# stay: removing one under its own lock races a build waiting on it. One line, so podman's arguments stay one line.
build_in_container='mkdir -p '$locks_dir'; for h in $GUARD_LOCAL_GONE_CHECKOUTS; do (flock --exclusive --nonblock 9 && rm -rf "'$target_dir'/$h" && rm -f "/cargo-checkouts/$h") 9>"'$locks_dir'/$h"; done; exec flock --shared "'$locks_dir'/$GUARD_LOCAL_CHECKOUT" "$@"'

case ${1:-} in
  copy-out) copy_out "${@:2}" ;;
  clean) # every checkout's folder; it frees space, so it runs at any free space
    container_args=(--env CARGO_TARGET_DIR="$target_dir" "$image" cargo "$@")
    ;;
  *)
    check_free_space
    find_checkout
    record_checkout
    gone=$(gone_checkouts)
    container_args=(
      --volume "$records:/cargo-checkouts"
      --env CARGO_TARGET_DIR="$cargo_target_dir"
      --env GUARD_LOCAL_CHECKOUT="$checkout_hash"
      --env GUARD_LOCAL_GONE_CHECKOUTS="$gone"
      "$image" sh -c "$build_in_container" cargo.sh cargo "$@"
    )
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
  --workdir /work \
  --env CARGO_TERM_COLOR="${CARGO_TERM_COLOR:-auto}" \
  "${container_args[@]}"
