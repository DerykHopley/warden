#!/bin/sh
# Guard Local's installer, as Warden serves it at /api/guard-local/install.sh with the two values below written in.
WARDEN_URL='@WARDEN_URL@'
RELEASE_TAG='@RELEASE_TAG@'
# Installs Guard Local for this user, as a user service (spec #562):
#   curl -fsSL <warden>/api/guard-local/install.sh | sh                      installs it, or installs it again
#   curl -fsSL <warden>/api/guard-local/install.sh | sh -s -- --uninstall    removes it
# It checks everything it needs before it downloads or writes anything. Then it downloads this OS and arch's archive
# and SHA256SUMS from this Warden, checks the one against the other, moves the binary to <root>/.local/bin/guard-local
# (the root is GUARD_LOCAL_ROOT, else HOME, as the binary reads it) and runs its `service install`.
# POSIX sh, for Linux and macOS. Everything runs from main, on the last line, so a download cut short runs nothing.

usage() {
  echo "usage: curl -fsSL <warden>/api/guard-local/install.sh | sh              installs Guard Local" >&2
  echo "       curl -fsSL <warden>/api/guard-local/install.sh | sh -s -- --uninstall   removes it" >&2
  exit 2
}

fail() {
  echo "Guard Local's installer: $1" >&2
  exit 1
}

# True when WARDEN_URL is an http or https origin and RELEASE_TAG is guard-local-v<x.y.z>: false for the template
# run straight from a checkout, whose values Warden hasn't written in.
rendered() {
  case $WARDEN_URL in
    http://*) host=${WARDEN_URL#http://} ;;
    https://*) host=${WARDEN_URL#https://} ;;
    *) return 1 ;;
  esac
  case $host in '' | *[!A-Za-z0-9.:-]*) return 1 ;; esac
  version=${RELEASE_TAG#guard-local-v}
  [ "$version" != "$RELEASE_TAG" ] || return 1
  old_ifs=$IFS
  IFS=.
  set -- $version
  IFS=$old_ifs
  [ $# -eq 3 ] || return 1
  for part; do
    case $part in '' | *[!0-9]*) return 1 ;; esac
  done
}

# Sets root: GUARD_LOCAL_ROOT, else HOME (an empty one counts as unset), which must be absolute.
find_root() {
  root=${GUARD_LOCAL_ROOT:-${HOME:-}}
  [ -n "$root" ] || fail "neither GUARD_LOCAL_ROOT nor HOME is set, so there's no folder to install into. Set HOME (or GUARD_LOCAL_ROOT) and run it again."
  case $root in
    /*) ;;
    *) fail "the folder to install into, $root, isn't an absolute path. Set GUARD_LOCAL_ROOT (or HOME) to one and run it again." ;;
  esac
  bin_dir=$root/.local/bin
  bin=$bin_dir/guard-local
}

# Every precondition of an install, before anything is downloaded or written. Sets os, target and root.
preconditions() {
  rendered || fail "this is Guard Local's install template, with no Warden address or release written in. Install from your Warden instead: curl -fsSL <your Warden>/api/guard-local/install.sh | sh"
  [ "$(id -u)" != 0 ] || fail "it installs Guard Local for you, so it runs as your own user, not as root: run it again without sudo. (The managed install for every user on a laptop comes in a later release.)"

  os=$(uname -s)
  arch=$(uname -m)
  case "$os $arch" in
    'Linux x86_64') target=x86_64-unknown-linux-musl ;;
    'Linux aarch64' | 'Linux arm64') target=aarch64-unknown-linux-musl ;;
    'Darwin arm64') target=aarch64-apple-darwin ;;
    'Darwin x86_64') target=x86_64-apple-darwin ;;
    *) fail "Guard Local has no build for $os $arch. It runs on Linux (x86_64, or aarch64 also called arm64) and macOS (arm64 or x86_64)." ;;
  esac

  if [ "$os" = Darwin ]; then sum=shasum; else sum=sha256sum; fi
  for tool in curl tar awk mktemp "$sum"; do
    command -v "$tool" >/dev/null 2>&1 || fail "$tool isn't on your PATH. Install it, then run this again."
  done

  find_root

  if [ "$os" = Linux ]; then
    systemctl --user show --property=Version >/dev/null 2>&1 </dev/null \
      || fail "systemctl --user doesn't answer, so there's no user service manager to run Guard Local. Run this in your own login session (where XDG_RUNTIME_DIR is set), not through sudo or su."
  fi
}

download() {
  curl -fsSL -o "$tmp/$1" "$base/$1" </dev/null \
    || fail "the download of $base/$1 failed, so nothing was installed. Check that $WARDEN_URL answers, then run this again."
}

# The research note's check (docs/research/guard-local.md, "The checksum file"), on SHA256SUMS's line for the asset.
check_sum() {
  if [ "$os" = Darwin ]; then shasum -a 256 -c -; else sha256sum -c -; fi
}

install_guard_local() {
  preconditions
  asset=guard-local-$target.tar.gz
  base=$WARDEN_URL/api/guard-local/releases/$RELEASE_TAG

  tmp=$(mktemp -d) || fail "couldn't make a temporary folder (mktemp -d)."
  trap 'rm -rf "$tmp"' EXIT
  trap 'exit 1' HUP INT TERM
  download "$asset"
  download SHA256SUMS

  [ -n "$(awk -v a="$asset" '$2==a' "$tmp/SHA256SUMS")" ] \
    || fail "SHA256SUMS has no line for $asset, so it can't be checked and nothing was installed."
  (cd "$tmp" && awk -v a="$asset" '$2==a' SHA256SUMS | check_sum) \
    || fail "$asset doesn't match its checksum in SHA256SUMS: the download is damaged or was changed, so nothing was installed."
  held=$(tar -tzf "$tmp/$asset") || fail "$asset isn't an archive tar can read, so nothing was installed."
  [ "$held" = guard-local ] || fail "$asset holds more or other than the one file guard-local, so nothing was installed."
  mkdir "$tmp/unpacked" && tar -xzf "$tmp/$asset" -C "$tmp/unpacked" || fail "couldn't unpack $asset."

  # A new file moved into place, never written over the old one: a running binary can't be written over on Linux.
  new=$bin_dir/.guard-local.new
  mkdir -p "$bin_dir" || fail "couldn't make $bin_dir."
  if ! { cp "$tmp/unpacked/guard-local" "$new" && chmod 755 "$new" && mv -f "$new" "$bin"; }; then
    rm -f "$new"
    fail "couldn't place the binary at $bin."
  fi

  # The placed binary, never the temporary one: `service install` writes its own path into the service.
  "$bin" service install --warden-url "$WARDEN_URL" </dev/null \
    || fail "guard-local service install failed, saying why above. Run this again once that's fixed."
  "$bin" status </dev/null \
    || fail "Guard Local is installed, but guard-local status says its service isn't running (above)."

  case ":$PATH:" in
    *":$bin_dir:"*) ;;
    *)
      echo "$bin_dir isn't on your PATH. To run guard-local by name, add this line to your shell's profile:"
      echo "  export PATH=\"$bin_dir:\$PATH\""
      ;;
  esac
}

uninstall_guard_local() {
  find_root
  if [ ! -e "$bin" ]; then
    echo "Guard Local isn't installed at $bin: nothing to remove."
    exit 0
  fi
  "$bin" service uninstall </dev/null \
    || fail "guard-local service uninstall failed, saying why above; $bin is still there. Run this again once that's fixed."
  rm -f "$bin" || fail "couldn't remove $bin."
  echo "Removed $bin."
}

main() {
  set -fu
  case $# in
    0) install_guard_local ;;
    1) if [ "$1" = --uninstall ]; then uninstall_guard_local; else usage; fi ;;
    *) usage ;;
  esac
}

main "$@"
