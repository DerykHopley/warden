#!/usr/bin/env bash
# Guard Local's release build check (guard-local/scripts/check-binary.sh): the binary is the target's architecture,
# static on Linux, and prints its version where the runner can run it. `file` is a fake here, so the test runs on any
# machine. Stops at the first failed assertion, exiting 1.
# Run from anywhere: scripts/test/guard-local-check-binary.test.sh
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
check="$root/guard-local/scripts/check-binary.sh"

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  exit 1
}
pass() { printf 'ok: %s\n' "$1"; }

# assert_equal <what> <expected> <actual>
assert_equal() {
  [[ "$2" == "$3" ]] || fail "$1"$'\n'"--- expected"$'\n'"$2"$'\n'"--- got"$'\n'"$3"
  pass "$1"
}

# assert_line <what> <fixed string> <text>: some line of the text contains it.
assert_line() {
  grep -qF -- "$2" <<<"$3" || fail "$1: no line contains: $2"$'\n'"--- in"$'\n'"$3"
  pass "$1"
}

scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

# A fake `file` that says $FILE_SAYS of its argument, and a fake binary that prints `guard-local 1.2.3`.
mkdir "$scratch/bin"
cat >"$scratch/bin/file" <<'EOF'
#!/usr/bin/env bash
echo "$1: $FILE_SAYS"
EOF
cat >"$scratch/guard-local" <<'EOF'
#!/usr/bin/env bash
[[ "$1" == --version ]] && echo "guard-local 1.2.3"
EOF
chmod +x "$scratch/bin/file" "$scratch/guard-local"

static_x86='ELF 64-bit LSB pie executable, x86-64, version 1 (SYSV), static-pie linked, stripped'
dynamic_x86='ELF 64-bit LSB pie executable, x86-64, version 1 (SYSV), dynamically linked, interpreter /lib/ld-musl-x86_64.so.1'
macos_arm='Mach-O 64-bit executable arm64'

# run_check <what file says> <target> <arch word> <runs> <version>: output in $out, exit code in $code.
run_check() {
  set +e
  out=$(env -i PATH="$scratch/bin:/usr/bin:/bin" FILE_SAYS="$1" bash "$check" "$scratch/guard-local" "${@:2}" 2>&1)
  code=$?
  set -e
}

run_check "$static_x86" x86_64-unknown-linux-musl x86-64 true 1.2.3
assert_equal "a static musl binary that prints its version: exit 0" 0 "$code"

run_check "$macos_arm" aarch64-apple-darwin arm64 true 1.2.3
assert_equal "a macOS binary, not static: exit 0" 0 "$code"

run_check "$macos_arm" x86_64-unknown-linux-musl x86-64 true 1.2.3
assert_equal "another architecture's binary: exit 1" 1 "$code"
assert_line "another architecture's binary: names the target" "isn't a x86_64-unknown-linux-musl binary" "$out"

run_check "$dynamic_x86" x86_64-unknown-linux-musl x86-64 true 1.2.3
assert_equal "a dynamically linked musl binary: exit 1" 1 "$code"
assert_line "a dynamically linked musl binary: says so" "isn't statically linked" "$out"

run_check "$static_x86" x86_64-unknown-linux-musl x86-64 true 1.2.4
assert_equal "a binary printing another version: exit 1" 1 "$code"
assert_line "a binary printing another version: names both" 'prints "guard-local 1.2.3", not "guard-local 1.2.4"' "$out"

# x86_64-apple-darwin builds on an arm64 runner, which doesn't run it.
run_check "$static_x86" x86_64-unknown-linux-musl x86-64 false 1.2.4
assert_equal "a binary the runner can't run: its version isn't checked" 0 "$code"

echo "guard-local-check-binary: all passed"
