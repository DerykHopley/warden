#!/usr/bin/env bash
# Every bash a script test runs with -c carries --norc before the -c (#1036). Why: bash runs $HOME/.bashrc for a
# `bash -c` whose stdin is a socket and whose shell level is under 2 (its remote-shell rule). `env -i` clears SHLVL, so
# every `env -i ... bash -c` meets that rule wherever stdin is a socket (an agent's shell; CI's stdin isn't one), and a
# .bashrc that puts another folder first on PATH makes a test's fake lose to the real command. With HOME unset, bash
# uses the passwd home, so it runs the owner's own ~/.bashrc. A `bash <script file>` never runs a .bashrc, so it's left
# alone. One rule for every `bash -c`, env -i or not, so the check stays a plain line check:
#   - fixtures: `bash -c`, `bash -ec`, `bash -e -c`, `bash -c --norc` (there --norc is the command string), an
#     `env -i \` line followed by `bash -c`, `bash --rcfile <file> -c`, `bash --init-file <file> -c`,
#     `bash -c true # note`, `bash -c true;# note`, `x=a#b bash -c true`, a bash -c after a quoted "(#N)" label,
#     `echo $(true)# x; bash -c y`, a bash -c after an escaped `\;#`, `\&#`, `\|#` or `\ #`, one after a `;#` or ` #`
#     inside ${...} (`y=${x%;#*}; bash -c z`, `y=${x%% #*}`, a nested `y=${x:-${z%;#*}}`), and one after a ${...}
#     holding a bare { (`y=${x%{}; bash -c z`) are each named as file:line; `bash --norc -c`,
#     `bash <script file>`, a comment, a bash -c in a trailing comment, `bash --norc --rcfile <file> -c`,
#     `bash --rcfile <file> --norc -c`, a bash -c in a comment straight after ;, & or | (`true;# bash -c x`, `true&#`,
#     `true |#`, `bash --norc -c true;#`), one after an escaped backslash (`echo a\\;# bash -c y`) and one after a closed
#     ${...}, even one holding a bare { (`y=${x%;#*}; true;# bash -c z`, `y=${x%{}; true;# bash -c z`,
#     `y=${x%%{*}; true # bash -c z`, `y=${x#*{}; true;# bash -c z`) aren't (a line stops at its first word that
#     starts with #, or at a # straight after ;, & or |, not after ( or ), since "(#N)" cites an issue in a quoted
#     label and `$(...)#` is one word; nor after a ;, &, | or space escaped with a backslash, or at a # inside ${...}
#     on that line, from ${ to the } that closes it, where only a nested ${ opens another level, as in bash, which
#     never starts a comment there; a # word, or a ;#, &# or |#, inside a quoted string still hides a bash -c after
#     it on that line; a quoted } inside ${...} isn't seen as quoted, so it closes the ${...} early and a ;# or ` #`
#     after it in the pattern still hides a later bash -c on that line: `y=${x%"}";#*}; bash -c z`; and a quoted ${
#     inside ${...} isn't seen as quoted either, so it opens a level bash doesn't, and a bash -c in a comment after
#     the ${...} is named, though bash never runs it: `y=${x%'${'}; true;# bash -c z`);
#   - the repo: no scripts/test/*.test.sh or scripts/test/lib/*.sh line is named (this file is left out: its fixtures
#     and the socket case run `bash -c` on purpose);
#   - the socket case: with a socket on stdin (python3's socketpair) and a scratch HOME whose .bashrc puts a real/
#     folder first on PATH, `env -i ... bash -c` finds the real command and `bash --norc -c` the fake;
#   - without python3 on PATH, the socket case fails naming what's missing, rather than passing by accident.
# Stops at the first failed assertion, exiting 1.
# Run from anywhere: scripts/test/bash-norc.test.sh (with `socket` as its only argument, it runs the socket case alone)
set -euo pipefail

self=${BASH_SOURCE[0]}
root=$(cd "$(dirname "$self")/../.." && pwd)
# shellcheck source=lib/assert.sh
source "$root/scripts/test/lib/assert.sh"

scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

# missing_norc <file>...: prints <file>:<line> for each line that runs bash (a word ending in bash, such as bash,
# $(bash or /usr/bin/bash) with -c, alone or in a group such as -ec, after any other options, with no --norc between
# bash and the -c. -o, +o, -O, +O, --rcfile and --init-file take the next word as their value. A line stops at its
# first word that starts with #, or at a # straight after ;, & or | inside a word (bash starts a word after those, so
# `true;# x` is a comment), as the shell's comment does. A # after ( or ) doesn't stop it: the script tests cite issues
# as "(#N)" inside quoted labels, where stopping would hide a real bash -c later on the line, and `$(...)#` is still
# one word to bash. Nor does a # stop it when the ;, &, | or space before it is escaped with a backslash (`a\;#` and
# `a\ #b` are words to bash; a backslash escaped itself, `\\`, escapes nothing), or when it sits inside ${...}, counted
# from ${ to the } that closes it on that line, where only a nested ${ opens another level and a bare { is an ordinary
# character, as it is to bash (`${x%;#*}`, `${x%% #*}`, `${x:-${z%;#*}}`, `${x%{}`). It sees one line at a time and
# only an unquoted word, so it can't see a -c on the line after `bash \`, a quoted "bash" -c, or bash called through a
# variable; a # word, or a ;#, &# or |#, inside a quoted string also stops the line, so a bash -c after it on that line
# isn't seen; a quoted } inside ${...} isn't seen as quoted, so it closes the ${...} early and a ;# or ` #` after it
# in the pattern still hides a later bash -c on that line (`y=${x%"}";#*}; bash -c z` isn't named); and a quoted ${
# inside ${...} isn't seen as quoted either, so it opens a level bash doesn't, the rest of the line stays inside it,
# and a bash -c in a comment there is named, though bash never runs it (`y=${x%'${'}; true;# bash -c z` is named).
missing_norc() {
  awk '
    {
      # m is the line with what bash never reads as a comment masked to _: a space, tab, ;, & or | escaped with a
      # backslash (a \\ pair escapes nothing), and a # inside ${...} (from ${ to the } that closes it, on this line;
      # only a nested ${ opens another level, a bare { is an ordinary character).
      m = ""; depth = 0; len = length($0)
      for (p = 1; p <= len; p++) {
        c = substr($0, p, 1)
        if (c == "\\" && p < len) {
          d = substr($0, ++p, 1)
          m = m c (index(" \t;&|", d) ? "_" : d)
          continue
        }
        if (c == "$" && substr($0, p + 1, 1) == "{") { m = m "${"; p++; depth++; continue }
        if (depth > 0) {
          if (c == "}") depth--
          else if (c == "#") c = "_"
        }
        m = m c
      }
      n = split(m, w, /[ \t]+/)
      for (k = 1; k <= n; k++) {
        if (w[k] ~ /^#/) { n = k - 1; break }
        if (match(w[k], /[;&|]#/)) { w[k] = substr(w[k], 1, RSTART); n = k; break }
      }
      for (i = 1; i <= n; i++) {
        if (w[i] !~ /(^|[^A-Za-z0-9_.-])bash$/) continue
        norc = 0
        for (j = i + 1; j <= n; j++) {
          o = w[j]
          if (o == "--norc") { norc = 1; continue }
          if (o ~ /^-[A-Za-z]*c[A-Za-z]*$/) {
            if (!norc) { print FILENAME ":" FNR; next }
            break
          }
          if (o == "-o" || o == "+o" || o == "-O" || o == "+O" ||
              o == "--rcfile" || o == "--init-file") { j++; continue }
          if (o ~ /^[-+]/) continue
          break
        }
      }
    }
  ' "$@"
}

# on_socket <python> <command...>: runs the command with one end of a connected socket pair as its stdin.
on_socket() {
  local python=$1
  shift
  "$python" -c 'import socket, subprocess, sys
a, b = socket.socketpair()
sys.exit(subprocess.run(sys.argv[1:], stdin=a).returncode)' "$@"
}

# socket_case: the rule's reason, shown on this machine with a socket on bash's stdin.
socket_case() {
  local python dir
  python=$(command -v python3) ||
    fail "the socket case needs python3 to put a socket on bash's stdin, and there's no python3 on PATH"
  dir=$scratch/socket
  mkdir -p "$dir/home" "$dir/fake" "$dir/real"
  printf '#!/bin/sh\necho fake\n' >"$dir/fake/norc-probe"
  printf '#!/bin/sh\necho real\n' >"$dir/real/norc-probe"
  chmod +x "$dir/fake/norc-probe" "$dir/real/norc-probe"
  # shellcheck disable=SC2016 # $PATH is for the .bashrc to expand
  printf 'PATH=%s/real:$PATH\n' "$dir" >"$dir/home/.bashrc"

  assert_equal "the socket case: on a socket, env -i ... bash -c runs the .bashrc and finds the real command" \
    "$dir/real/norc-probe" \
    "$(on_socket "$python" env -i HOME="$dir/home" PATH="$dir/fake:/usr/bin:/bin" bash -c 'command -v norc-probe')"
  assert_equal "the socket case: on a socket, env -i ... bash --norc -c finds the fake" \
    "$dir/fake/norc-probe" \
    "$(on_socket "$python" env -i HOME="$dir/home" PATH="$dir/fake:/usr/bin:/bin" bash --norc -c 'command -v norc-probe')"
}

if [[ ${1-} == socket ]]; then
  socket_case
  exit 0
fi

# --- Fixtures ---
fixtures=$scratch/fixtures
mkdir -p "$fixtures"
# fixture <name> <text>: writes the text to $fixtures/<name>.
fixture() { printf '%s\n' "$2" >"$fixtures/$1"; }

# assert_named <what> <name> <line>: missing_norc names exactly <name>:<line>.
assert_named() {
  assert_equal "$1: named as file:line" "$fixtures/$2:$3" "$(missing_norc "$fixtures/$2")"
}
# assert_not_named <what> <name>: missing_norc names no line of it.
assert_not_named() {
  assert_equal "$1: not named" "" "$(missing_norc "$fixtures/$2")"
}

fixture c.sh "out=\$(env -i PATH=/usr/bin bash -c 'command -v tool')"
assert_named "bash -c" c.sh 1
fixture ec.sh "x=1
bash -ec 'true'"
assert_named "bash -ec" ec.sh 2
fixture e-c.sh "bash -e -c 'true'"
assert_named "bash -e -c" e-c.sh 1
fixture c-norc.sh "bash -c --norc 'true'"
assert_named "bash -c --norc (--norc is the command string there)" c-norc.sh 1
fixture continued.sh "out=\$(env -i PATH=/usr/bin \\
  bash -c 'command -v tool')"
assert_named "env -i \\ ending a line, bash -c starting the next" continued.sh 2
fixture rcfile.sh "env -i bash --rcfile /dev/null -c true"
assert_named "bash --rcfile <file> -c (the file name is --rcfile's value)" rcfile.sh 1
fixture init-file.sh "bash --init-file x -c true"
assert_named "bash --init-file <file> -c" init-file.sh 1
fixture c-comment.sh "bash -c true # note"
assert_named "bash -c with a trailing comment after it" c-comment.sh 1
fixture c-semi-comment.sh "bash -c true;# note"
assert_named "bash -c before a ;# comment" c-semi-comment.sh 1
fixture letter-hash.sh "x=a#b bash -c true"
assert_named "bash -c after a # that follows a letter (not a comment)" letter-hash.sh 1
fixture label-issue.sh "assert_equal \"label (#1036)\" \"\$(env -i bash -c true)\""
assert_named "bash -c after an issue reference (#N) in a quoted label" label-issue.sh 1
fixture paren-hash.sh "echo \$(true)# x; bash -c y"
assert_named "bash -c after \$(...)# (one word to bash, not a comment)" paren-hash.sh 1
fixture esc-semi-hash.sh 'echo a\;# ; bash -c y'
assert_named "bash -c after an escaped \\;# (a word to bash, not a comment)" esc-semi-hash.sh 1
fixture esc-amp-hash.sh 'echo a\&# ; bash -c y'
assert_named "bash -c after an escaped \\&# (a word to bash, not a comment)" esc-amp-hash.sh 1
fixture esc-pipe-hash.sh 'echo a\|# ; bash -c y'
assert_named "bash -c after an escaped \\|# (a word to bash, not a comment)" esc-pipe-hash.sh 1
fixture esc-space-hash.sh 'echo a\ #b; bash -c y'
assert_named "bash -c after an escaped space before # (one word to bash, not a comment)" esc-space-hash.sh 1
fixture brace-semi-hash.sh 'y=${x%;#*}; bash -c z'
assert_named "bash -c after a ;# inside \${...} (not a comment)" brace-semi-hash.sh 1
fixture brace-space-hash.sh 'y=${x%% #*}; bash -c z'
assert_named "bash -c after a space-# inside \${...} (not a comment)" brace-space-hash.sh 1
fixture brace-nested.sh 'y=${x:-${z%;#*}}; bash -c z'
assert_named "bash -c after a ;# inside a nested \${...\${...}}" brace-nested.sh 1
fixture brace-open-brace-named.sh 'y=${x%{}; bash -c z'
assert_named "bash -c after a \${...} holding a bare {" brace-open-brace-named.sh 1

fixture norc-c.sh "out=\$(env -i PATH=/usr/bin bash --norc -c 'command -v tool')"
assert_not_named "bash --norc -c" norc-c.sh
fixture file.sh "out=\$(env -i PATH=/usr/bin bash \"\$script\" -c)"
assert_not_named "bash <script file>" file.sh
fixture comment.sh "# a bash -c here would run the .bashrc"
assert_not_named "a comment" comment.sh
fixture trailing-comment.sh "cmd  # not bash -c here"
assert_not_named "a bash -c in a trailing comment" trailing-comment.sh
fixture norc-rcfile.sh "bash --norc --rcfile x -c true"
assert_not_named "bash --norc --rcfile <file> -c" norc-rcfile.sh
fixture rcfile-norc.sh "bash --rcfile x --norc -c true"
assert_not_named "bash --rcfile <file> --norc -c" rcfile-norc.sh
fixture semi-comment.sh "true;# bash -c x"
assert_not_named "a bash -c in a comment straight after ;" semi-comment.sh
fixture amp-comment.sh "true&# bash -c x"
assert_not_named "a bash -c in a comment straight after &" amp-comment.sh
fixture pipe-comment.sh "true |# bash -c x
cat"
assert_not_named "a bash -c in a comment straight after |" pipe-comment.sh
fixture norc-semi-comment.sh "bash --norc -c true;# bash -c x"
assert_not_named "bash --norc -c, then a bash -c in a ;# comment" norc-semi-comment.sh
fixture esc-backslash-comment.sh 'echo a\\;# bash -c y'
assert_not_named "a bash -c in a ;# comment after an escaped backslash (\\\\ escapes nothing)" esc-backslash-comment.sh
fixture brace-then-comment.sh 'y=${x%;#*}; true;# bash -c z'
assert_not_named "a bash -c in a ;# comment after a closed \${...}" brace-then-comment.sh
fixture brace-open-brace.sh 'y=${x%{}; true;# bash -c z'
assert_not_named "a bash -c in a ;# comment after a \${...} holding a bare { (the first } closes it)" brace-open-brace.sh
fixture brace-open-brace-star.sh 'y=${x%%{*}; true # bash -c z'
assert_not_named "a bash -c in a # comment after \${x%%{*}" brace-open-brace-star.sh
fixture brace-hash-open-brace.sh 'y=${x#*{}; true;# bash -c z'
assert_not_named "a bash -c in a ;# comment after \${x#*{}" brace-hash-open-brace.sh

# --- The repo's script tests ---
files=()
for file in "$root"/scripts/test/*.test.sh "$root"/scripts/test/lib/*.sh; do
  [[ $file -ef $self ]] || files+=("${file#"$root/"}")
done
problems=$(cd "$root" && missing_norc "${files[@]}")
[[ -z $problems ]] ||
  fail "every bash -c in the script tests carries --norc before the -c (#1036); these lines don't:"$'\n'"$problems"
pass "the script tests: every bash -c carries --norc before the -c (${#files[@]} files)"

# --- The socket case ---
socket_case

# --- The socket case without python3: it fails, naming what's missing ---
nopython=$scratch/no-python
mkdir -p "$nopython"
# Exactly the tools this script runs before socket_case looks for python3 (the top of the file and socket_case's
# start); add one here when either starts to use another, or this case fails for that tool instead of python3.
for tool in bash dirname mktemp rm mkdir; do ln -s "$(command -v "$tool")" "$nopython/$tool"; done
set +e
out=$(env -i PATH="$nopython" bash --norc "$self" socket 2>&1)
code=$?
set -e
[[ $code != 0 ]] || fail "the socket case without python3: exits non-zero"$'\n'"--- output"$'\n'"$out"
pass "the socket case without python3: exits non-zero"
assert_line "the socket case without python3: names what's missing" \
  "FAIL: the socket case needs python3 to put a socket on bash's stdin, and there's no python3 on PATH" "$out"

echo "bash-norc: all passed"
