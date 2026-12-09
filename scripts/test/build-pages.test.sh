#!/usr/bin/env bash
# The Pages site's build (scripts/build-pages.mjs, #1356): from the architecture map, the two eval reports and the
# cohort's feedback (#1374) it writes exactly an index, the map as it is (bar a link back to the index), the three reports rendered from their Markdown
# and their stylesheet. It fails naming a missing source file, and fails naming the page when the site would publish a
# machine-local path or an email address.
# Runs on the repo's own files, then on fixture copies with one thing planted or moved aside.
# Stops at the first failed assertion, exiting 1.
# Run from anywhere: scripts/test/build-pages.test.sh
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
build="$root/scripts/build-pages.mjs"
blob=https://github.com/DerykHopley/warden/blob/main
tree=https://github.com/DerykHopley/warden/tree/main
raw=https://raw.githubusercontent.com/DerykHopley/warden/main

# shellcheck source-path=SCRIPTDIR source=lib/assert.sh
source "$root/scripts/test/lib/assert.sh"

scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

# run_build <source root> <out dir>: the build. Output in $out, exit code in $code.
run_build() {
  set +e
  out=$(node "$build" --root "$1" "$2" 2>&1)
  code=$?
  set -e
}

# files_in <dir>: every file under it, relative, one a line, sorted.
files_in() { (cd "$1" && find . -type f -printf '%P\n' | LC_ALL=C sort); }

# outside_fences <file>: its lines outside ``` fences, as GitHub reads them.
outside_fences() { awk '/^```/ { fenced = !fenced; next } !fenced' "$1"; }

# root_tokens <css file>: each custom property its :root blocks declare, light and dark, one a line, sorted.
root_tokens() {
  awk '/:root \{/ { inside = 1; next } inside && /\}/ { inside = 0 } inside && /^ *--/' "$1" |
    sed 's/^ *//' | LC_ALL=C sort
}

# main_links <page>: each href and src inside the page's <main>, in order.
main_links() { sed -n '/^<main>$/,/^<\/main>$/p' "$1" | grep -oE '(href|src)="[^"]*"' || true; }

# --- The repo's own files: exactly the five pages and their stylesheet ---
run_build "$root" "$scratch/site"
assert_equal "the repo's sources: exit 0" 0 "$code"
assert_equal "the repo's sources: exactly an index, the map, the three reports and the stylesheet" \
  "architecture-map.html
ask-warden-eval.html
cohort-feedback.html
index.html
judge-eval.html
style.css" "$(files_in "$scratch/site")"
# The map is published as it is, bar one link back to the index in its header's slot for extra buttons.
slot='<div id="hdr-ext" class="hr-ext"></div>'
home='<div id="hdr-ext" class="hr-ext"><a class="btn" href="./" title="All of Warden'"'"'s pages" style="text-decoration:none">'
home+='<svg class="i" viewBox="0 0 24 24"><path d="M3 11l9-7 9 7M5 10v10h14V10"/></svg><span class="bl">Warden pages</span></a></div>'
python3 - "$root/docs/architecture-map.html" "$scratch/site/architecture-map.html" "$slot" "$home" <<'PY' ||
import sys
source, published, slot, home = sys.argv[1:]
want = open(source, encoding="utf-8").read().replace(slot, home)
sys.exit(0 if open(published, encoding="utf-8").read() == want else 1)
PY
  fail "the map isn't published as it is with the link back to the index"
pass "the map is published as it is, with a link back to the index in its header"

# The stylesheet uses Warden's own tokens, light and dark, as the dashboard declares them, and no other colour.
assert_equal "the stylesheet: the dashboard's :root tokens, light and dark, and no others" \
  "$(root_tokens "$root/dashboard/src/styles.css")" "$(root_tokens "$scratch/site/style.css")"
python3 "$root/scripts/design-lint.py" "$scratch/site/style.css" >/dev/null 2>&1 ||
  fail "the stylesheet: a colour outside the tokens"
pass "the stylesheet: no colour outside the tokens"

index=$(cat "$scratch/site/index.html")
for page in architecture-map.html judge-eval.html ask-warden-eval.html cohort-feedback.html; do
  assert_line "the index links to $page" "href=\"$page\"" "$index"
done

# Each report keeps its Markdown's headings and tables, one for one.
for pair in eval/report.md:judge-eval.html eval/chat-report.md:ask-warden-eval.html; do
  md="$root/docs/${pair%%:*}"
  html="$scratch/site/${pair##*:}"
  assert_equal "${pair##*:}: as many headings as ${pair%%:*}" \
    "$(outside_fences "$md" | grep -cE '^#{1,6} ')" "$(grep -oE '<h[1-6][ >]' "$html" | wc -l)"
  assert_equal "${pair##*:}: as many tables as ${pair%%:*}" \
    "$(outside_fences "$md" | grep -cE '^\| ?-{3}')" "$(grep -o '<table>' "$html" | wc -l)"
  assert_line "${pair##*:}: links its stylesheet" '<link rel="stylesheet" href="style.css">' "$(cat "$html")"
done
judge=$(cat "$scratch/site/judge-eval.html")
assert_line "the Judge's report: its title as GitHub anchors it" '<h1 id="the-judges-eval">' "$judge"
assert_line "the Judge's report: an issue link kept" 'href="https://github.com/DerykHopley/warden/issues/556"' "$judge"
chat=$(cat "$scratch/site/ask-warden-eval.html")
# The report's own anchors, written as HTML in its Markdown, and the links to them.
assert_line "Ask Warden's report: a raw-reply anchor kept" \
  '<a id="raw-reply-paid-regression-agent-repeat-anthropic-claude-haiku-5-5-patch-cve-why-fixed"></a>' "$chat"
assert_line "Ask Warden's report: a link to it kept" \
  'href="#raw-reply-paid-regression-agent-repeat-anthropic-claude-haiku-5-5-patch-cve-why-fixed"' "$chat"

# --- Fixtures: a copy of the five sources, to plant in or move aside ---
# fixture <name>: a fresh source root holding the four pages' files and the dashboard's tokens, its path in $fixture.
fixture() {
  fixture="$scratch/$1"
  mkdir -p "$fixture/docs/eval" "$fixture/dashboard/src"
  printf '<!doctype html><title>map</title><header><div id="hdr-ext" class="hr-ext"></div></header><p>The map.</p>\n' \
    >"$fixture/docs/architecture-map.html"
  printf '# The Judge'"'"'s eval\n\nSome text.\n' >"$fixture/docs/eval/report.md"
  printf '# Ask Warden'"'"'s eval\n\nSome text.\n' >"$fixture/docs/eval/chat-report.md"
  printf '# Cohort feedback\n\nSome text.\n' >"$fixture/docs/cohort-feedback.md"
  printf ':root {\n  --fg: #222;\n}\n\n@media (prefers-color-scheme: dark) {\n  :root {\n    --fg: #eee;\n  }\n}\n' \
    >"$fixture/dashboard/src/styles.css"
}

# Relative links point at the file on GitHub, or at the site's own page for a file the site publishes.
fixture links
cat >"$fixture/docs/eval/report.md" <<'MD'
# Links

## Links

- [results](results/baseline.jsonl), [an ADR](../adr/0002-one-postgres-with-pgvector.md#context), [the guide](./README.md)
- [Ask Warden's report](chat-report.md#runs), [the map](../architecture-map.html), [the root](../../GLOSSARY.md)
- [a section](#links-1), [an issue](https://github.com/DerykHopley/warden/issues/1356), [mail](mailto:)
- [the results folder](results/), [docs](../), [this folder](.), [the repo](../../), [plain](?plain=1)
- ![a diagram](images/flow.png), ![an outside image](https://example.com/x.png)
MD
run_build "$fixture" "$scratch/links-site"
assert_equal "relative links: exit 0" 0 "$code"
links=$(cat "$scratch/links-site/judge-eval.html")
assert_line "a results file: on GitHub" "href=\"$blob/docs/eval/results/baseline.jsonl\"" "$links"
assert_line "a file up a folder, with its anchor: on GitHub" \
  "href=\"$blob/docs/adr/0002-one-postgres-with-pgvector.md#context\"" "$links"
assert_line "a ./ file: on GitHub" "href=\"$blob/docs/eval/README.md\"" "$links"
assert_line "the other report: its page, with its anchor" 'href="ask-warden-eval.html#runs"' "$links"
assert_line "the map: its page" 'href="architecture-map.html"' "$links"
assert_line "the repo root's file: on GitHub" "href=\"$blob/GLOSSARY.md\"" "$links"
assert_line "an anchor: kept" 'href="#links-1"' "$links"
assert_line "a repeated heading: GitHub's -1 anchor" '<h2 id="links-1">' "$links"
assert_line "an absolute link: kept" 'href="https://github.com/DerykHopley/warden/issues/1356"' "$links"
assert_line "a folder: its tree on GitHub" "href=\"$tree/docs/eval/results\"" "$links"
assert_line "a folder up: its tree on GitHub" "href=\"$tree/docs\"" "$links"
assert_line "this folder: its tree on GitHub" "href=\"$tree/docs/eval\"" "$links"
assert_line "the repo's root folder: its tree on GitHub" "href=\"$tree\"" "$links"
assert_line "a query alone: kept" 'href="?plain=1"' "$links"
assert_line "an image: its raw file" "src=\"$raw/docs/eval/images/flow.png\"" "$links"
assert_line "an absolute image: kept" 'src="https://example.com/x.png"' "$links"

# Raw HTML and unsafe links never reach the public site: the HTML is shown as text, a link or image whose address
# isn't http, https, mailto, an anchor or relative is shown as its text. The report's own <a id> anchors are kept.
fixture unsafe
cat >"$fixture/docs/eval/report.md" <<'MD'
# Unsafe

<script>alert("block")</script>

Inline <img src=x onerror=alert(1)>, a kept <a id="ok-anchor"></a> and <a id="x" onclick="alert(1)">a handler</a>.

- [js](javascript:alert(1)), [mixed case](JaVaScRiPt:alert(1)), [encoded](java&#115;cript:alert(1))
- [tabbed](<java&#9;script:alert(1)>), [data](data:text/html;base64,PHNjcmlwdD4=), [vb](vbscript:msgbox(1))
- <javascript:alert(1)>, ![an image](javascript:alert(1)), [refused](javascript:alert(1) "a title")
- [web](https://example.com/a), [mail](mailto:team@example.com), [rel](notes.md), [anchor](#unsafe)
MD
run_build "$fixture" "$scratch/unsafe-site"
assert_equal "unsafe HTML and links: exit 0" 0 "$code"
unsafe=$(cat "$scratch/unsafe-site/judge-eval.html")
assert_no_line "a <script> block: never raw" "<script" "$unsafe"
assert_line "a <script> block: shown as text" "&lt;script&gt;alert(" "$unsafe"
assert_no_line "an inline <img> handler: never raw" "<img" "$unsafe"
assert_line "an inline <img> handler: shown as text" "&lt;img src=x onerror=alert(1)&gt;" "$unsafe"
assert_line "an <a id> anchor: kept" '<a id="ok-anchor"></a>' "$unsafe"
assert_no_line "an <a> with a handler: never raw" "<a id=\"x\" onclick" "$unsafe"
assert_line "a refused link: its text kept" "mixed case" "$unsafe"
assert_equal "unsafe links: only the safe ones are links" "href=\"https://example.com/a\"
href=\"mailto:team@example.com\"
href=\"$blob/docs/eval/notes.md\"
href=\"#unsafe\"" "$(main_links "$scratch/unsafe-site/judge-eval.html")"

# A missing source fails the build, naming it, and publishes nothing.
for source in docs/architecture-map.html docs/eval/report.md docs/eval/chat-report.md docs/cohort-feedback.md; do
  fixture "missing-${source//\//-}"
  mv "$fixture/$source" "$fixture/$source.aside"
  run_build "$fixture" "$scratch/missing-site"
  assert_equal "without $source: exit 1" 1 "$code"
  assert_line "without $source: an error naming it" "::error::The site can't build: $source is missing" "$out"
  [[ ! -e "$scratch/missing-site" ]] || fail "without $source: a site was written"
  pass "without $source: no site written"
done
# A map without its header slot for the link back (floorplan's #hdr-ext) fails the build, naming it, and publishes nothing.
fixture no-slot
printf '<!doctype html><title>map</title><p>The map.</p>\n' >"$fixture/docs/architecture-map.html"
run_build "$fixture" "$scratch/missing-site"
assert_equal "a map without its header slot: exit 1" 1 "$code"
assert_line "a map without its header slot: an error naming it" \
  "::error::The site can't build: docs/architecture-map.html has no single empty #hdr-ext header slot for the link back" "$out"
[[ ! -e "$scratch/missing-site" ]] || fail "a map without its header slot: a site was written"
pass "a map without its header slot: no site written"
# The dashboard's stylesheet, where the site's tokens come from, is a source too.
fixture missing-tokens
mv "$fixture/dashboard/src/styles.css" "$fixture/dashboard/src/styles.css.aside"
run_build "$fixture" "$scratch/missing-site"
assert_equal "without dashboard/src/styles.css: exit 1" 1 "$code"
assert_line "without dashboard/src/styles.css: an error naming it" \
  "::error::The site can't build: dashboard/src/styles.css is missing" "$out"
[[ ! -e "$scratch/missing-site" ]] || fail "without dashboard/src/styles.css: a site was written"
pass "without dashboard/src/styles.css: no site written"
fixture no-tokens
printf 'body { margin: 0; }\n' >"$fixture/dashboard/src/styles.css"
run_build "$fixture" "$scratch/missing-site"
assert_equal "a stylesheet without :root tokens: exit 1" 1 "$code"
assert_line "a stylesheet without :root tokens: an error naming it" \
  "::error::The site can't build: dashboard/src/styles.css has no :root tokens, light and dark" "$out"
[[ ! -e "$scratch/missing-site" ]] || fail "a stylesheet without :root tokens: a site was written"
pass "a stylesheet without :root tokens: no site written"

# A machine-local path or an email address in the output fails the build, naming the page, never the value.
# plant <what> <source> <page> <text>: the text in that source fails the build, naming the page.
plant() {
  local what=$1 source=$2 page=$3 text=$4
  fixture "planted"
  rm -rf "$scratch/planted-site"
  printf '\n%s\n' "$text" >>"$fixture/$source"
  run_build "$fixture" "$scratch/planted-site"
  assert_equal "$what in $source: exit 1" 1 "$code"
  assert_line "$what in $source: an error naming $page" "::error::The site can't publish: $page" "$out"
  assert_line "$what in $source: says what it holds" "$what" "$out"
  assert_no_line "$what in $source: the error doesn't hold the value" "$text" "$out"
  rm -rf "$fixture"
}
plant "a machine-local path" docs/eval/report.md judge-eval.html "Read /home/someone/warden/notes.txt first."
plant "a machine-local path" docs/eval/chat-report.md ask-warden-eval.html "See /var/home/someone/x."
plant "a machine-local path" docs/eval/report.md judge-eval.html "On a Mac: /Users/someone/warden."
plant "a machine-local path" docs/eval/report.md judge-eval.html "Saved to /tmp/claude-1000/run.jsonl."
plant "a machine-local path" docs/architecture-map.html architecture-map.html '<p>C:\Users\someone\warden</p>'
plant "an email address" docs/eval/report.md judge-eval.html "Mail someone.else@gmail.com about it."
plant "an email address" docs/architecture-map.html architecture-map.html '<p>owner@warden.dev</p>'
# More temp and home folders: Linux's other temp and root's home, a login's runtime folder, macOS's temp, Windows' /.
plant "a machine-local path" docs/eval/report.md judge-eval.html "Kept in /var/tmp/warden-run/x.jsonl."
plant "a machine-local path" docs/eval/report.md judge-eval.html "Kept in /var/folders/zz/abc123/T/x.jsonl."
plant "a machine-local path" docs/eval/chat-report.md ask-warden-eval.html "Read /root/.config/warden.json."
plant "a machine-local path" docs/eval/report.md judge-eval.html "The socket is /run/user/1000/keyring/control."
plant "a machine-local path" docs/architecture-map.html architecture-map.html '<p>C:/Users/someone/warden</p>'
# An address written with HTML entities or percent-encoding, as the map's bytes can hold it.
plant "an email address" docs/architecture-map.html architecture-map.html '<p>someone&#64;gmail.com</p>'
plant "an email address" docs/architecture-map.html architecture-map.html '<p>someone&#x40;gmail&#46;com</p>'
plant "an email address" docs/architecture-map.html architecture-map.html '<p>someone&commat;gmail.com</p>'
plant "an email address" docs/architecture-map.html architecture-map.html '<a href="mailto:someone%40gmail.com">m</a>'

# A reserved example address (RFC 2606), as the map's form placeholder holds, is no one's: it builds.
fixture example
printf '\n<input type="email" placeholder="you@example.com">\n' >>"$fixture/docs/architecture-map.html"
printf '\nWrite to team@example.org or a@b.example.\n' >>"$fixture/docs/eval/report.md"
run_build "$fixture" "$scratch/example-site"
assert_equal "a reserved example address: exit 0" 0 "$code"
# A package pinned with @ is no email address.
fixture pinned
printf '\nRun `npx @acme/notes-mcp@1.2.3`.\n' >>"$fixture/docs/eval/report.md"
run_build "$fixture" "$scratch/pinned-site"
assert_equal "a package pinned with @: exit 0" 0 "$code"
# Git's SSH address (git@github.com:owner/repo) is no one's email address.
fixture git-ssh
printf '\nClone it: `git clone git@github.com:DerykHopley/warden.git`.\n' >>"$fixture/docs/eval/report.md"
printf '\n<p>git@github.com:DerykHopley/warden.git</p>\n' >>"$fixture/docs/architecture-map.html"
run_build "$fixture" "$scratch/git-ssh-site"
assert_equal "git's SSH address: exit 0" 0 "$code"

echo "build-pages: all passed"
