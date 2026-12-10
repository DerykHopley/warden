#!/usr/bin/env bash
# The design lint (scripts/design-lint.py, #1435): a colour outside the tokens is flagged wherever the file lives, a
# checkout under a hidden folder (.claude/worktrees/) included, and a named CSS colour (red, White) counts as a colour.
# Folders hidden or skipped below the lint root (.git, node_modules) stay unread; transparent, currentColor and the
# CSS-wide keywords pass. A path that doesn't exist is named and fails the run (#1648).
# Runs on fixture files in a scratch folder.
# Stops at the first failed assertion, exiting 1.
# Run from anywhere: scripts/test/design-lint.test.sh
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
lint="$root/scripts/design-lint.py"

# shellcheck source-path=SCRIPTDIR source=lib/assert.sh
source "$root/scripts/test/lib/assert.sh"

scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

# run_lint <path ...>: the lint. Its stdout in $out, stderr in $err, exit code in $code.
run_lint() {
  set +e
  out=$(python3 "$lint" "$@" 2>"$scratch/stderr")
  code=$?
  set -e
  err=$(<"$scratch/stderr")
}

# --- A path that doesn't exist is an error, so a typo can't turn the check off (#1648) ---
clean="$scratch/clean.css"
printf '.ok {\n  color: var(--fg);\n}\n' >"$clean"

run_lint "$scratch/nope.css"
assert_equal "a missing path: exits 1" 1 "$code"
assert_line "a missing path: names it" "$scratch/nope.css: no such file or folder" "$err"

run_lint "$clean" "$scratch/nope"
assert_equal "a missing path beside a clean file: exits 1" 1 "$code"
assert_line "a missing path beside a clean file: names it" "$scratch/nope: no such file or folder" "$err"

# --- A checkout under a hidden folder is read like any other ---
worktree="$scratch/.claude/worktrees/agent-1/dashboard/src"
mkdir -p "$worktree"
printf '.planted {\n  color: #ff0000;\n}\n' >"$worktree/planted.css"

run_lint "$worktree/planted.css"
assert_equal "a file named through a hidden folder: exits 1" 1 "$code"
assert_line "a file named through a hidden folder: names the colour" "planted.css:2: #ff0000" "$out"

run_lint "$worktree"
assert_equal "a folder under a hidden folder: exits 1" 1 "$code"
assert_line "a folder under a hidden folder: names the colour" "planted.css:2: #ff0000" "$out"

# --- Below the lint root, hidden folders and installed packages stay unread ---
tree="$scratch/tree"
mkdir -p "$tree/src" "$tree/.cache" "$tree/node_modules/pkg"
printf '.ok {\n  color: var(--fg);\n}\n' >"$tree/src/ok.css"
printf '.x {\n  color: #ff0000;\n}\n' >"$tree/.cache/x.css"
printf '.x {\n  color: red;\n}\n' >"$tree/node_modules/pkg/x.css"
run_lint "$tree"
assert_equal "a hidden folder and node_modules below the root: not read, exits 0" 0 "$code"

# --- Named colours ---
named="$scratch/named.css"
cat >"$named" <<'CSS'
.a {
  color: red;
}
.b { background: 1px solid White }
.c {
  border: 1px solid rebeccapurple;
  outline-color: transparent;
}
CSS
run_lint "$named"
assert_equal "named colours: exits 1" 1 "$code"
assert_line "named colours: red, in a declaration" "named.css:2: red is not a design token" "$out"
assert_line "named colours: White, in any case, before a closing brace" "named.css:4: White is not a design token" "$out"
assert_line "named colours: rebeccapurple, after other values" "named.css:6: rebeccapurple is not a design token" "$out"
assert_no_line "named colours: transparent passes" "transparent" "$out"

allowed="$scratch/allowed.css"
cat >"$allowed" <<'CSS'
/* A red banner, in a comment. */
.red, .text-white:hover,
a:not(.green) {
  --danger: red;
  color: currentColor;
  background: transparent;
  border-color: inherit;
  outline-color: initial;
  fill: unset;
  stroke: var(--red);
  background-image: url(red.png);
  rotate: calc(tan(45deg) * 1turn);
  grid-template-areas: "header";
  animation: fade-white 1s;
}
.legacy {
  color: white; /* design-lint: allow, the print header (#0) */
}
@media (prefers-color-scheme: dark) {
  .red {
    color: var(--fg);
  }
}
CSS
run_lint "$allowed"
assert_equal "selectors, tokens, keywords, url(), tan(), names, comments and allowed lines: nothing flagged" "" "$out"
assert_equal "selectors, tokens, keywords, url(), tan(), names, comments and allowed lines: exits 0" 0 "$code"
