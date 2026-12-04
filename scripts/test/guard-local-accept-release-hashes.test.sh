#!/usr/bin/env bash
# Guard Local's accept-release-hashes.sh: a release's BINARY_SHA256SUMS, read with `gh release download`, becomes the
# "guard-local" list of server/src/modules/guard/release-hashes.ts, keeping the hashes already there and leaving the
# rest of the file alone; a second run changes nothing, and each refusal changes nothing. Runs against a fake `gh` on
# PATH serving fixture files, and a copy of release-hashes.ts. Stops at the first failed assertion, exiting 1.
# Run from anywhere: scripts/test/guard-local-accept-release-hashes.test.sh
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
accept_sh="$root/guard-local/scripts/accept-release-hashes.sh"
hashes_ts=server/src/modules/guard/release-hashes.ts
prettier="$root/node_modules/.bin/prettier"

# shellcheck source-path=SCRIPTDIR source=lib/assert.sh
source "$root/scripts/test/lib/assert.sh"
# shellcheck source-path=SCRIPTDIR source=lib/locale.sh
source "$root/scripts/test/lib/locale.sh"

[[ -x $prettier ]] || fail "no $prettier: run pnpm install first"

scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

# The fake gh, for the current directory's repo, fake-owner/warden:
#   `gh repo view --json nameWithOwner --jq .nameWithOwner` prints fake-owner/warden;
#   `gh release download <tag> --repo <repo> --pattern BINARY_SHA256SUMS --output -` prints
#   $FAKE_RELEASES/<tag>/BINARY_SHA256SUMS. A tag with no folder is a release that isn't there; a folder without the
#   file is a release without the asset.
# Each call's arguments are appended to $FAKE_RELEASES/calls.
releases=$scratch/releases
fake_bin=$scratch/fake-bin
mkdir -p "$releases" "$fake_bin"
cat >"$fake_bin/gh" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$FAKE_RELEASES/calls"
if [[ $* == "repo view --json nameWithOwner --jq .nameWithOwner" ]]; then
  echo fake-owner/warden
  exit 0
fi
[[ "$1 $2 $4" == "release download --repo" && "$6 $7 $8 $9" == "--pattern BINARY_SHA256SUMS --output -" ]] || {
  echo "fake gh: unexpected arguments: $*" >&2
  exit 2
}
[[ -d $FAKE_RELEASES/$3 ]] || {
  echo "release not found" >&2
  exit 1
}
[[ -f $FAKE_RELEASES/$3/BINARY_SHA256SUMS ]] || {
  echo "no assets match the file pattern" >&2
  exit 1
}
cat "$FAKE_RELEASES/$3/BINARY_SHA256SUMS"
EOF
chmod +x "$fake_bin/gh"

# hex <seed>: a fixture SHA-256, 64 lower-case hex digits.
hex() { printf '%s' "$1" | sha256sum | cut -d' ' -f1; }

# release <tag> <line>...: a release whose BINARY_SHA256SUMS holds those lines.
release() {
  mkdir -p "$releases/$1"
  printf '%s\n' "${@:2}" >"$releases/$1/BINARY_SHA256SUMS"
}

# The four targets the release builds, and a release's four lines for them, sorted by name as checksums.sh writes them.
targets=(aarch64-apple-darwin aarch64-unknown-linux-musl x86_64-apple-darwin x86_64-unknown-linux-musl)
# four_lines <tag>: the lines, in $lines.
four_lines() {
  lines=()
  local target
  for target in "${targets[@]}"; do lines+=("$(hex "$1 $target")  guard-local-$target"); done
}

# A repo root holding a copy of release-hashes.ts.
repo=$scratch/repo
mkdir -p "$repo/$(dirname "$hashes_ts")"
# reset_repo: the copy is the real file's layout with its "guard-local" list emptied, so the cases don't depend on the
# releases the committed list holds (#834).
reset_repo() {
  awk '
    /^  "guard-local": \[$/ { print "  \"guard-local\": [],"; skipping = 1; next }
    skipping && /^  \],$/ { skipping = 0; next }
    !skipping
  ' "$root/$hashes_ts" >"$repo/$hashes_ts"
  grep -qxF '  "guard-local": [],' "$repo/$hashes_ts" ||
    fail "reset_repo: couldn't empty the \"guard-local\" list of $hashes_ts"$'\n'"$(cat "$repo/$hashes_ts")"
}

# run_accept [env assignment...] -- [args...]: runs the script from the repo root with the fake gh first on PATH. An
# assignment overrides the default, PATH=... included. Output in $out, exit code in $code.
bash_bin=$(command -v bash)
run_accept() {
  local env_args=()
  while (($# > 0)) && [[ $1 != -- ]]; do
    env_args+=("$1")
    shift
  done
  shift
  set +e
  out=$(cd "$repo" && env -i PATH="$fake_bin:/usr/bin:/bin" FAKE_RELEASES="$releases" "${env_args[@]}" \
    "$bash_bin" "$accept_sh" "$@" 2>&1)
  code=$?
  set -e
}

# guard_local_list: ACCEPTED_RELEASE_HASHES["guard-local"] as node reads the TypeScript, one hash per line.
guard_local_list() {
  (cd "$repo" && node --input-type=module -e '
    const { ACCEPTED_RELEASE_HASHES } = await import(process.argv[1]);
    for (const hash of ACCEPTED_RELEASE_HASHES["guard-local"]) console.log(hash);
  ' "$repo/$hashes_ts")
}

# the_other_lists: the safeagents and plugin lists, as node reads them.
the_other_lists() {
  (cd "$repo" && node --input-type=module -e '
    const { ACCEPTED_RELEASE_HASHES: h } = await import(process.argv[1]);
    console.log(JSON.stringify({ safeagents: h.safeagents, plugin: h.plugin }));
  ' "$repo/$hashes_ts")
}

# without_the_list: the file on stdin without the "guard-local" list, empty or not, to show nothing else changed.
without_the_list() {
  awk '/^  "guard-local": \[\],$/ { next } /^  "guard-local": \[$/ { skip = 1; next } skip { skip = !/^  \],$/; next } 1'
}

# assert_prettier_accepts <what>: prettier --check, with the repo's own config, accepts the copy as it is.
assert_prettier_accepts() {
  local said
  said=$("$prettier" --config "$root/.prettierrc.json" --check "$repo/$hashes_ts" 2>&1) ||
    fail "$1: prettier --check refuses the file"$'\n'"$said"$'\n'"$(cat "$repo/$hashes_ts")"
  pass "$1: prettier --check accepts the file"
}

# --- Adding a release ---

reset_repo
before=$(cat "$repo/$hashes_ts")
# The other lists as the file holds them (SafeAgents' filled by #923), which a release must leave as they are.
others_before=$(the_other_lists)
[[ $others_before == '{"safeagents":['* ]] || fail "the_other_lists: couldn't read the lists: $others_before"
four_lines guard-local-v0.2.0
release guard-local-v0.2.0 "${lines[@]}"
v020=("${lines[@]}")
run_accept GH_REPO=owner/repo -- guard-local-v0.2.0
assert_equal "a release: exit 0" 0 "$code"
assert_equal "a release: downloads BINARY_SHA256SUMS from the tag's release in GH_REPO with gh" \
  "release download guard-local-v0.2.0 --repo owner/repo --pattern BINARY_SHA256SUMS --output -" \
  "$(tail -n1 "$releases/calls")"
assert_line "a release: prints the repo it read from, GH_REPO" \
  "read guard-local-v0.2.0's BINARY_SHA256SUMS from owner/repo" "$out"
assert_equal "a release: the guard-local list holds its four hashes" \
  "$(printf '%s\n' "${v020[@]}" | cut -d' ' -f1 | LC_ALL=C sort)" "$(guard_local_list | LC_ALL=C sort)"
for target in "${targets[@]}"; do
  grep -qxF "    // guard-local-v0.2.0 $target" "$repo/$hashes_ts" ||
    fail "a release: no comment naming guard-local-v0.2.0 $target"$'\n'"$(cat "$repo/$hashes_ts")"
done
pass "a release: each hash has a comment naming the tag and target"
assert_equal "a release: safeagents and plugin unchanged" "$others_before" "$(the_other_lists)"
assert_equal "a release: nothing outside the guard-local list changed" \
  "$(without_the_list <<<"$before")" "$(without_the_list <"$repo/$hashes_ts")"
for target in "${targets[@]}"; do
  assert_line "a release: prints what it added ($target)" "added guard-local-v0.2.0 $target" "$out"
done
assert_prettier_accepts "a release"

# The same tag again: nothing changes.
after_first=$(cat "$repo/$hashes_ts")
run_accept -- guard-local-v0.2.0
assert_equal "the same tag again: exit 0" 0 "$code"
assert_equal "the same tag again: the file is unchanged" "$after_first" "$(cat "$repo/$hashes_ts")"
assert_line "the same tag again: says nothing was added" \
  "nothing to add: the \"guard-local\" list already holds guard-local-v0.2.0's four hashes" "$out"
assert_equal "the same tag again: without GH_REPO, downloads from gh's default repo" \
  "release download guard-local-v0.2.0 --repo fake-owner/warden --pattern BINARY_SHA256SUMS --output -" \
  "$(tail -n1 "$releases/calls")"
assert_line "the same tag again: prints the repo it read from, gh's default" \
  "read guard-local-v0.2.0's BINARY_SHA256SUMS from fake-owner/warden" "$out"

# A newer release: its four hashes join, the older release's stay, the list sorted by release then target (0.10.0
# after 0.2.0), and prettier still accepts it.
four_lines guard-local-v0.10.0
release guard-local-v0.10.0 "${lines[@]}"
v0100=("${lines[@]}")
run_accept -- guard-local-v0.10.0
assert_equal "a newer release: exit 0" 0 "$code"
assert_equal "a newer release: the list holds both releases' eight hashes" \
  "$(printf '%s\n' "${v020[@]}" "${v0100[@]}" | cut -d' ' -f1 | LC_ALL=C sort)" "$(guard_local_list | LC_ALL=C sort)"
expected_order=$(for target in "${targets[@]}"; do echo "    // guard-local-v0.2.0 $target"; done
  for target in "${targets[@]}"; do echo "    // guard-local-v0.10.0 $target"; done)
assert_equal "a newer release: sorted by release, then target" "$expected_order" \
  "$(grep '^    // guard-local-v' "$repo/$hashes_ts")"
assert_equal "a newer release: safeagents and plugin unchanged" "$others_before" "$(the_other_lists)"
assert_prettier_accepts "a newer release"

# A release with a hash the list already holds under another tag and target: that hash isn't added again, and the
# output says where it's held; the other three are added.
four_lines guard-local-v0.3.0
v030=("${lines[@]}")
v030[2]="${v020[0]%% *}  guard-local-x86_64-apple-darwin"
release guard-local-v0.3.0 "${v030[@]}"
run_accept -- guard-local-v0.3.0
assert_equal "a hash held under another label: exit 0" 0 "$code"
assert_line "a hash held under another label: says where it's held" \
  "skipped guard-local-v0.3.0 x86_64-apple-darwin: its hash is already in the list, as guard-local-v0.2.0 aarch64-apple-darwin" \
  "$out"
for i in 0 1 3; do
  assert_line "a hash held under another label: adds the others (${targets[i]})" \
    "added guard-local-v0.3.0 ${targets[i]}" "$out"
done
assert_no_line "a hash held under another label: doesn't add it" \
  "added guard-local-v0.3.0 x86_64-apple-darwin" "$out"
assert_equal "a hash held under another label: the list holds each hash once" \
  "$(guard_local_list | LC_ALL=C sort -u)" "$(guard_local_list | LC_ALL=C sort)"
assert_prettier_accepts "a hash held under another label"

# A release whose four hashes the list holds under another tag: nothing changes, and the output doesn't claim the list
# holds this tag's four hashes.
after_v030=$(cat "$repo/$hashes_ts")
release guard-local-v0.3.1 "${v020[@]}"
run_accept -- guard-local-v0.3.1
assert_equal "every hash held under another tag: exit 0" 0 "$code"
assert_equal "every hash held under another tag: the file is unchanged" "$after_v030" "$(cat "$repo/$hashes_ts")"
for target in "${targets[@]}"; do
  assert_line "every hash held under another tag: says where it's held ($target)" \
    "skipped guard-local-v0.3.1 $target: its hash is already in the list, as guard-local-v0.2.0 $target" "$out"
done
assert_line "every hash held under another tag: says nothing was added" "nothing to add" "$out"
assert_no_line "every hash held under another tag: doesn't claim the list holds them as this tag" \
  "already holds guard-local-v0.3.1's four hashes" "$out"

# --- Refusals: each exits non-zero with a line naming the problem, and changes nothing ---

# refused <what> <expected line> [env assignment...] -- [args...]
refused() {
  local what=$1 line=$2
  shift 2
  local file_before
  file_before=$(cat "$repo/$hashes_ts")
  run_accept "$@"
  [[ $code -ne 0 ]] || fail "$what: exit 0"$'\n'"$out"
  pass "$what: exits non-zero"
  assert_line "$what: names the problem" "$line" "$out"
  assert_equal "$what: the file is unchanged" "$file_before" "$(cat "$repo/$hashes_ts")"
}

# A release whose hash for a tag and target the list already holds differs from the held one (the release's assets
# rebuilt under the same tag): refused, naming the tag, the target and both hashes, and the file stays byte for byte
# the same, so the list never holds two hashes under one label (#832).
cp "$repo/$hashes_ts" "$scratch/before-rebuilt"
rebuilt=("${v020[@]}")
rebuilt[1]="$(hex "rebuilt ${targets[1]}")  guard-local-${targets[1]}"
rebuilt[2]="$(hex "rebuilt ${targets[2]}")  guard-local-${targets[2]}"
release guard-local-v0.2.0 "${rebuilt[@]}"
refused "a rebuilt release" "a rebuilt binary takes a new patch version" -- guard-local-v0.2.0
for i in 1 2; do
  assert_line "a rebuilt release: names the tag, the target and both hashes (${targets[i]})" \
    "guard-local-v0.2.0 ${targets[i]} is in the list as ${v020[i]%% *}, but the release gives ${rebuilt[i]%% *}" "$out"
done
assert_no_line "a rebuilt release: doesn't name a target whose hash is unchanged" \
  "guard-local-v0.2.0 ${targets[0]} is in the list" "$out"
cmp -s "$scratch/before-rebuilt" "$repo/$hashes_ts" || fail "a rebuilt release: the file changed"
pass "a rebuilt release: the file is byte for byte the same"
release guard-local-v0.2.0 "${v020[@]}"

# A list that already holds two hashes under one <tag> <target> label (a hand edit, or a run from before #832) is a
# problem in release-hashes.ts, not a rebuild: refused before anything is downloaded, naming the label and both
# hashes, and the file stays byte for byte the same (#835). #832's verifier's steps: accept guard-local-v1.0.0, add a
# second entry under one of its labels by hand, then run the script on guard-local-v1.0.0 again.
# add_by_hand <tag> <target> <hash>: a second entry in the script's own shape, at the end of the list.
add_by_hand() {
  awk -v label="$1 $2" -v hash="$3" '
    /^  "guard-local": \[$/ { in_list = 1 }
    in_list && /^  \],$/ { printf "    // %s\n    \"%s\",\n", label, hash; in_list = 0 }
    { print }
  ' "$repo/$hashes_ts" >"$scratch/by-hand" && cat "$scratch/by-hand" >"$repo/$hashes_ts"
}
reset_repo
four_lines guard-local-v1.0.0
release guard-local-v1.0.0 "${lines[@]}"
v100=("${lines[@]}")
run_accept -- guard-local-v1.0.0
assert_equal "a duplicate label: accepting guard-local-v1.0.0 first: exit 0" 0 "$code"
by_hand=$(hex "by hand")
add_by_hand guard-local-v1.0.0 x86_64-unknown-linux-musl "$by_hand"
cp "$repo/$hashes_ts" "$scratch/before-duplicate"
: >"$releases/calls"
refused "a duplicate label under the tag accepted" \
  "release-hashes.ts holds guard-local-v1.0.0 x86_64-unknown-linux-musl twice" -- guard-local-v1.0.0
assert_line "a duplicate label under the tag accepted: names both hashes" \
  "as ${v100[3]%% *} and as $by_hand" "$out"
assert_line "a duplicate label under the tag accepted: says to fix the list by hand" "Fix the list in $hashes_ts by hand" "$out"
assert_no_line "a duplicate label under the tag accepted: doesn't call it a rebuild" "rebuilt binary" "$out"
assert_no_line "a duplicate label under the tag accepted: doesn't say the release gives a hash" \
  "but the release gives" "$out"
cmp -s "$scratch/before-duplicate" "$repo/$hashes_ts" || fail "a duplicate label under the tag accepted: the file changed"
pass "a duplicate label under the tag accepted: the file is byte for byte the same"
assert_no_line "a duplicate label under the tag accepted: downloads nothing" "release download" \
  "$(cat "$releases/calls")"

# The same under another tag than the one accepted: still refused, before gh is asked for anything.
reset_repo
run_accept -- guard-local-v1.0.0
assert_equal "a duplicate label under another tag: accepting guard-local-v1.0.0 first: exit 0" 0 "$code"
add_by_hand guard-local-v1.0.0 aarch64-apple-darwin "$by_hand"
four_lines guard-local-v1.0.1
release guard-local-v1.0.1 "${lines[@]}"
cp "$repo/$hashes_ts" "$scratch/before-duplicate"
: >"$releases/calls"
refused "a duplicate label under another tag" \
  "release-hashes.ts holds guard-local-v1.0.0 aarch64-apple-darwin twice" -- guard-local-v1.0.1
assert_line "a duplicate label under another tag: names both hashes" "as ${v100[0]%% *} and as $by_hand" "$out"
assert_no_line "a duplicate label under another tag: doesn't call it a rebuild" "rebuilt binary" "$out"
cmp -s "$scratch/before-duplicate" "$repo/$hashes_ts" || fail "a duplicate label under another tag: the file changed"
pass "a duplicate label under another tag: the file is byte for byte the same"
assert_equal "a duplicate label under another tag: gh is never called, so nothing is downloaded" "" \
  "$(cat "$releases/calls")"

# The same label listed twice with the same hash: refused, saying to delete one entry, never "as H and as H".
reset_repo
run_accept -- guard-local-v1.0.0
assert_equal "a label listed twice with the same hash: accepting guard-local-v1.0.0 first: exit 0" 0 "$code"
add_by_hand guard-local-v1.0.0 x86_64-unknown-linux-musl "${v100[3]%% *}"
cp "$repo/$hashes_ts" "$scratch/before-duplicate"
: >"$releases/calls"
refused "a label listed twice with the same hash" \
  "release-hashes.ts lists guard-local-v1.0.0 x86_64-unknown-linux-musl twice with the same hash, ${v100[3]%% *}; delete one entry" \
  -- guard-local-v1.0.1
assert_no_line "a label listed twice with the same hash: doesn't name the hash twice" \
  "as ${v100[3]%% *} and as ${v100[3]%% *}" "$out"
assert_no_line "a label listed twice with the same hash: doesn't call it a rebuild" "rebuilt binary" "$out"
cmp -s "$scratch/before-duplicate" "$repo/$hashes_ts" ||
  fail "a label listed twice with the same hash: the file changed"
pass "a label listed twice with the same hash: the file is byte for byte the same"
assert_equal "a label listed twice with the same hash: gh is never called, so nothing is downloaded" "" \
  "$(cat "$releases/calls")"
rm -rf "$releases/guard-local-v1.0.0" "$releases/guard-local-v1.0.1"

reset_repo
refused "no tag" "usage: accept-release-hashes.sh <tag>" --
refused "a tag that isn't guard-local-v<x.y.z>" "v0.2.0 isn't a guard-local-v<x.y.z> tag" -- v0.2.0
refused "a pre-release tag" "guard-local-v0.2.0-rc.1 isn't a guard-local-v<x.y.z> tag" -- guard-local-v0.2.0-rc.1

# gh missing: a PATH holding the commands the script runs besides gh (mktemp, rm, sort), and no gh.
tools=$scratch/tools
mkdir -p "$tools"
for tool in mktemp rm sort; do ln -s "$(command -v "$tool")" "$tools/$tool"; done
refused "gh missing" "needs the GitHub CLI, gh" PATH="$tools" -- guard-local-v0.2.0

refused "no release" "couldn't read BINARY_SHA256SUMS from the release guard-local-v9.9.9" -- guard-local-v9.9.9
assert_line "no release: passes on gh's reason" "release not found" "$out"
mkdir -p "$releases/guard-local-v0.1.1"
refused "a release without BINARY_SHA256SUMS" \
  "couldn't read BINARY_SHA256SUMS from the release guard-local-v0.1.1" -- guard-local-v0.1.1
assert_line "a release without BINARY_SHA256SUMS: passes on gh's reason" "no assets match the file pattern" "$out"

# bad_release <tag> <bad line>: the four good lines with the first replaced.
bad_release() {
  four_lines "$1"
  lines[0]=$2
  release "$1" "${lines[@]}"
}
good_hash=$(hex good)
bad_release guard-local-v1.0.1 "${good_hash^^}  guard-local-aarch64-apple-darwin"
refused "an upper-case hash" "isn't <64 lower-case hex digits>  guard-local-<target>" -- guard-local-v1.0.1
bad_release guard-local-v1.0.2 "${good_hash:1}  guard-local-aarch64-apple-darwin"
refused "a 63-digit hash" "isn't <64 lower-case hex digits>  guard-local-<target>" -- guard-local-v1.0.2
bad_release guard-local-v1.0.3 "$good_hash guard-local-aarch64-apple-darwin"
refused "one space" "isn't <64 lower-case hex digits>  guard-local-<target>" -- guard-local-v1.0.3
bad_release guard-local-v1.0.4 "$good_hash  aarch64-apple-darwin"
refused "a name without guard-local-" "isn't <64 lower-case hex digits>  guard-local-<target>" -- guard-local-v1.0.4
bad_release guard-local-v1.0.5 "$good_hash  guard-local-aarch64-apple-darwin.tar.gz"
refused "an archive's name" "isn't <64 lower-case hex digits>  guard-local-<target>" -- guard-local-v1.0.5

# Under a locale whose [a-f] also matches é, a hash with é in it is still refused (#744).
assert_locale_widens_ranges
bad_release guard-local-v1.0.6 "${good_hash:1}é  guard-local-aarch64-apple-darwin"
refused "a hash with é, under $locale" "isn't <64 lower-case hex digits>  guard-local-<target>" \
  LANG=$locale -- guard-local-v1.0.6

four_lines guard-local-v1.1.0
release guard-local-v1.1.0 "${lines[@]:0:3}"
refused "three targets" "isn't exactly the four targets: missing x86_64-unknown-linux-musl" -- guard-local-v1.1.0
release guard-local-v1.1.1 "${lines[@]}" "$(hex riscv)  guard-local-riscv64gc-unknown-linux-musl"
refused "five targets" "isn't exactly the four targets: riscv64gc-unknown-linux-musl isn't one" -- guard-local-v1.1.1
release guard-local-v1.1.2 "${lines[@]}" "$(hex again)  guard-local-x86_64-apple-darwin"
refused "a target twice" "isn't exactly the four targets: x86_64-apple-darwin twice" -- guard-local-v1.1.2

# A release-hashes.ts whose "guard-local" list it can't find, or can't read.
four_lines guard-local-v2.0.0
release guard-local-v2.0.0 "${lines[@]}"
sed -i 's/^  "guard-local": \[\],$/  guardLocal: [],/' "$repo/$hashes_ts"
refused "no guard-local list" "can't find the \"guard-local\" list in $hashes_ts" -- guard-local-v2.0.0
reset_repo
sed -i 's/^  "guard-local": \[\],$/  "guard-local": [\n    "not a hash",\n  ],/' "$repo/$hashes_ts"
refused "a guard-local list it can't read" "can't read the \"guard-local\" list in $hashes_ts" -- guard-local-v2.0.0
rm "$repo/$hashes_ts"
run_accept -- guard-local-v2.0.0
[[ $code -ne 0 ]] || fail "no release-hashes.ts: exit 0"
assert_line "no release-hashes.ts: names it" "no $hashes_ts" "$out"

echo "guard-local-accept-release-hashes: all passed"
