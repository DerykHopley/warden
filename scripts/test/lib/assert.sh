# shellcheck shell=bash
# The assertions the script tests share: each prints "ok: <what>" when it holds, and stops the test with
# "FAIL: <what>", exiting 1, when it doesn't. Sourced, never run (the CI job runs scripts/test/*.test.sh only).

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

# assert_no_line <what> <fixed string> <text>: no line of the text contains it.
assert_no_line() {
  ! grep -qF -- "$2" <<<"$3" || fail "$1: a line contains: $2"$'\n'"--- in"$'\n'"$3"
  pass "$1"
}
