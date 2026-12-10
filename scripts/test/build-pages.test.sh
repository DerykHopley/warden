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

# --- The charts (#1430): drawn at build time from the generators' chart data, as SVG with no script ---
# charts_match <judge json> <chat json> <judge page> <chat page>: each chart holds what its chart data says.
charts_match() {
  python3 - "$@" <<'PY'
import json, re, sys
from decimal import ROUND_HALF_UP, Decimal

judge_json, chat_json, judge_page, chat_page = sys.argv[1:]
judge, chat = json.load(open(judge_json)), json.load(open(chat_json))
jhtml, chtml = open(judge_page).read(), open(chat_page).read()

def check(what, ok, got=""):
    if not ok:
        print(f"FAIL: {what}" + (f"\n--- got\n{got}" if got != "" else ""), file=sys.stderr)
        sys.exit(1)
    print(f"ok: {what}")

def between(html, start, end="</svg>"):
    at = html.find(start)
    check(f"{start} is on the page", at >= 0)
    return html[at:html.find(end, at)]

def near(a, b): return abs(float(a) - b) < 0.06

# The dot plot: a row, a dev circle and a held-out diamond per run and model, placed on the 0.5 to 1.0 axis.
rows = judge["rows"]
x = lambda v: 250 + (v - 0.5) / 0.5 * (860 - 250 - 40)
dots = between(jhtml, '<div class="chart chart-dots">')
check("the dot plot: a row per run and model (9)", dots.count('class="dot-row"') == len(rows) == 9)
cx = re.findall(r'<circle class="dot-dev" cx="([\d.]+)"', dots)
check("the dot plot: a dev circle per row, at its dev precision",
      len(cx) == 9 and all(near(c, x(r["dev"]["precision"])) for c, r in zip(cx, rows)), cx)
held = re.findall(r'class="dot-held"[^>]*rotate\(45 ([\d.]+) ', dots)
check("the dot plot: a held-out diamond per row, at its held-out precision",
      len(held) == 9 and all(near(h, x(r["held_out"]["precision"])) for h, r in zip(held, rows)), held)
target = re.findall(r'<line class="dot-target" x1="([\d.]+)"', dots)
check("the dot plot: the dashed target line at 0.85",
      len(target) == 1 and near(target[0], x(judge["precision_target"])) and judge["precision_target"] == 0.85)
titles = re.findall(r'<g class="dot-row"><title>([^<]*)</title>', dots)
check("the dot plot: each row's hover names its run and model and both precisions with their passed counts",
      [t.split("\n")[0] for t in titles] == [f'{r["run"]} · {r["model"]}' for r in rows]
      and all(f'({r["dev"]["passed"]}/{r["dev"]["run"]} passed)' in t and "held-out precision" in t
              for t, r in zip(titles, rows)), titles)
check("the dot plot: a legend names both marks",
      "dev precision</span>" in jhtml and "held-out precision</span>" in jhtml)

# The heatmap: one SVG per metric, 5 Rules by 9 columns, each cell's hover holding its TP, FP and FN.
for metric in ("precision", "recall"):
    svg = between(jhtml, f'<svg class="chart-svg rules-{metric}"')
    cells = re.findall(r'<g class="rule-cell"><title>([^<]*)</title>', svg)
    check(f"the heatmap's {metric}: 5 Rules by 9 columns", len(cells) == len(judge["rules"]) * len(rows) == 45)
    want = [f'TP {r["rules"][k]["tp"]} · FP {r["rules"][k]["fp"]} · FN {r["rules"][k]["fn"]}'
            for k in range(len(judge["rules"])) for r in rows]
    check(f"the heatmap's {metric}: each cell's hover holds its TP, FP and FN",
          all(w in c for w, c in zip(want, cells)), cells[:3])
    # Each cell shows the generator's own value for the Rule, rounded to two places as JavaScript's toFixed rounds
    # (half up, on the exact value): "1" when that rounds to 1.
    def shown(v):
        if v is None: return "–"
        two = Decimal(v).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
        return "1" if two >= 1 else str(two)
    labels = re.findall(r'<g class="rule-cell">.*?<text [^>]*>([^<]*)</text></g>', svg, re.S)
    check(f"the heatmap's {metric}: each cell shows the chart data's {metric}",
          labels == [shown(r["rules"][k][metric]) for k in range(len(judge["rules"])) for r in rows], labels[:9])
    check(f"the heatmap's {metric}: 9 columns at today's width", f'rules-{metric}" viewBox="0 0 860 ' in jhtml)
check("the heatmap: a Precision/Recall switch of two radio inputs, Precision checked",
      len(re.findall(r'<input type="radio" name="rules-metric"', jhtml)) == 2
      and re.search(r'<input type="radio" name="rules-metric" id="rules-precision"[^>]* checked', jhtml))
check("the heatmap: before the first Run section", jhtml.find("chart-rules") < jhtml.find('<h2 id="run-'))
check("the dot plot: after the Summary heading", jhtml.find('<h2 id="summary">') < jhtml.find("chart-dots"))

# The case grid: a row per case with a line in some run, grouped by stratum, a column per run and model, a cell kind
# per outcome.
drawn = [c for c in chat["cases"] if any(o is not None for o in c["outcomes"])]
strata = list(dict.fromkeys(c["stratum"] for c in drawn))
drawn.sort(key=lambda c: strata.index(c["stratum"]))
grid = between(chtml, '<div class="chart chart-cases">')
check("the case grid: a row per case with a line (24)", grid.count('class="case-row"') == len(drawn) == 24)
check("the case grid: a column per run and model (9)", grid.count('class="case-col"') == len(chat["columns"]) == 9)
check("the case grid: 9 columns at today's width", '<svg class="chart-svg cases" viewBox="0 0 860 ' in grid)
kinds = {"pass": "pass", "fail": "fail", "error": "error", None: "absent", "not graded": "ungraded"}
want = [kinds[o] for c in drawn for o in c["outcomes"]]
got = re.findall(r'<g class="case-cell case-(\w+)">', grid)
check("the case grid: each cell's kind is its outcome", got == want, got[:12])
check("the case grid: pass, fail, error and a case added after its run, each drawn",
      {"pass", "fail", "error", "absent"} <= set(got))
check("the case grid: the note names the case with no line",
      '<p class="chart-note">24 of 25 cases: guard-repo-fix-pr-meaning has no line in any run yet</p>' in chtml)
check("the case grid: at the top of Results", chtml.find('<h2 id="results">') < chtml.find("chart-cases"))
PY
}
charts_match "$root/docs/eval/report.charts.json" "$root/docs/eval/chat-report.charts.json" \
  "$scratch/site/judge-eval.html" "$scratch/site/ask-warden-eval.html" || fail "the charts don't match their data"
for page in judge-eval.html ask-warden-eval.html; do
  assert_no_line "$page: no script, so the charts work with JS off" "<script" "$(cat "$scratch/site/$page")"
done
assert_line "the stylesheet: the switch shows Recall on its radio, with no script" \
  "#rules-recall:checked ~ .chart-recall" "$(cat "$scratch/site/style.css")"
# By its path in the repo: the lint skips a path through a hidden folder, as a checkout under .claude/ would be.
(cd "$root" && python3 scripts/design-lint.py scripts/build-pages.mjs >/dev/null 2>&1) ||
  fail "build-pages.mjs: a colour outside the tokens"
pass "build-pages.mjs: no colour outside the tokens"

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

# --- The charts' data, on fixtures (#1430) ---
# A report without its chart data builds without charts, warning and naming the file.
fixture no-charts
run_build "$fixture" "$scratch/no-charts-site"
assert_equal "without chart data: exit 0" 0 "$code"
for data in docs/eval/report.charts.json docs/eval/chat-report.charts.json; do
  assert_line "without $data: a warning naming it" "::warning::$data is missing" "$out"
done
assert_no_line "without chart data: no chart on the Judge's page" 'class="chart' "$(cat "$scratch/no-charts-site/judge-eval.html")"
assert_no_line "without chart data: no chart on Ask Warden's page" 'class="chart' \
  "$(cat "$scratch/no-charts-site/ask-warden-eval.html")"

# charts_fixture <name>: a fixture whose reports have the charts' headings and small chart data, run, model and case
# names holding < and &, a Rule whose precision rounds up to 1, a "Run list" heading before the first "Run:" one, and
# a case grid with each kind of cell, its cases' strata interleaved as a case file's name can sort them.
charts_fixture() {
  fixture "$1"
  printf '# The Judge'"'"'s eval\n\n## Summary\n\nText.\n\n## Run list\n\nText.\n\n## Run: a<b&c\n\nText.\n' \
    >"$fixture/docs/eval/report.md"
  printf '# Ask Warden'"'"'s eval\n\n## Results\n\nText.\n' >"$fixture/docs/eval/chat-report.md"
  cat >"$fixture/docs/eval/report.charts.json" <<'JSON'
{
  "precision_target": 0.85,
  "rules": ["guard/r<1>&", "guard/near"],
  "rows": [
    {
      "run": "a<b&c",
      "model": "m<1>&",
      "provider": "local",
      "dev": { "passed": 3, "run": 4, "precision": 0.75 },
      "held_out": { "passed": 1, "run": 2, "precision": null },
      "rules": [
        { "tp": 1, "fp": 1, "fn": 0, "precision": 0.5, "recall": 1 },
        { "tp": 249, "fp": 1, "fn": 0, "precision": 0.996, "recall": 1 }
      ]
    }
  ]
}
JSON
  cat >"$fixture/docs/eval/chat-report.charts.json" <<'JSON'
{
  "columns": [{ "run": "r<1>&", "model": "local:m<1>&" }, { "run": "r2", "model": "m2" }],
  "cases": [
    { "name": "s-passes", "split": "dev", "stratum": "s", "outcomes": ["pass", "fail"] },
    { "name": "t-newer", "split": "dev", "stratum": "t", "outcomes": [null, "pass"] },
    { "name": "s-x<y&z", "split": "held-out", "stratum": "s", "outcomes": ["error", "not graded"] },
    { "name": "t-unrun", "split": "dev", "stratum": "t", "outcomes": [null, null] }
  ]
}
JSON
}

# edit_json <file> <python edit of `d`>: the JSON file, edited in place.
edit_json() {
  python3 - "$1" "$2" <<'PY'
import json, sys
path, edit = sys.argv[1:]
d = json.load(open(path))
exec(edit)
json.dump(d, open(path, "w"))
PY
}

charts_fixture charts
run_build "$fixture" "$scratch/charts-site"
assert_equal "chart data with < and &: exit 0" 0 "$code"
fjudge=$(cat "$scratch/charts-site/judge-eval.html")
fchat=$(cat "$scratch/charts-site/ask-warden-eval.html")
assert_line "a run name with < and &: escaped in its hover" "a&lt;b&amp;c · m&lt;1&gt;&amp;" "$fjudge"
assert_line "a Rule name with < and &: escaped" "r&lt;1&gt;&amp;" "$fjudge"
assert_no_line "a run name with < and &: never raw" "a<b&c" "$fjudge"
assert_no_line "a Rule name with < and &: never raw" "r<1>&" "$fjudge"
assert_line "a case name with < and &: escaped" "s-x&lt;y&amp;z" "$fchat"
assert_no_line "a case name with < and &: never raw" "x<y&z" "$fchat"
assert_no_line "a run name with < and &: never raw in the grid" "r<1>&" "$fchat"
assert_line "a held-out precision of none: its dev circle drawn" '<circle class="dot-dev"' "$fjudge"
assert_no_line "a held-out precision of none: no diamond" 'class="dot-held"' "$fjudge"
assert_equal "the grid fixture: a cell of each kind, in order" \
  "pass fail error ungraded absent pass" \
  "$(grep -oE '<g class="case-cell case-[a-z]+">' <<<"$fchat" | sed -E 's/.*case-([a-z]+).*/\1/' | xargs)"
assert_line "the grid fixture: the note names the case with no line" \
  '<p class="chart-note">3 of 4 cases: t-unrun has no line in any run yet</p>' "$fchat"
assert_line "the grid fixture: a held-out case marked" "x&lt;y&amp;z ◆</text>" "$fchat"
# fixture_charts_hold: the fixture's charts sit where they should and draw what their data says, past three traps:
# a "Run list" heading before the first "Run:" one, a precision that rounds up to 1, and strata out of order.
python3 - "$scratch/charts-site/judge-eval.html" "$scratch/charts-site/ask-warden-eval.html" <<'PY' ||
import re, sys
judge, chat = (open(path).read() for path in sys.argv[1:])
def check(what, ok, got=""):
    if not ok:
        print(f"FAIL: {what}" + (f"\n--- got\n{got}" if got != "" else ""), file=sys.stderr)
        sys.exit(1)
    print(f"ok: {what}")
run = re.search(r'<h2 id="[^"]*">Run: ', judge)
check("the heatmap: just before the first Run: heading, not the Run list one",
      run is not None and judge[:run.start()].rstrip().endswith("</div>")
      and judge.find('id="run-list"') < judge.find("chart-rules") < run.start(), judge)
cells = re.findall(r'<g class="rule-cell"><title>([^\n]*)\n.*?</title><rect [^>]* fill="([^"]*)"/><text [^>]*>([^<]*)</text>',
                   judge, re.S)
check("the heatmap: a precision that rounds to 1 shows 1 on --chip, as an exact 1 does",
      ("guard/near", "var(--chip)", "1") in cells and ("guard/near", "var(--chip)", "1") == cells[1], cells)
check("the heatmap: a precision below 1 shows two places on a shade of --s1",
      cells[0][0] == "guard/r&lt;1&gt;&amp;" and cells[0][1].startswith("color-mix(in oklab, var(--s1)")
      and cells[0][2] == "0.50", cells)
# design.md's 4.5:1 text floor: --fg on at most 64% of --s1 holds it in both themes (light 4.89:1, dark 4.61:1).
shades = [int(m) for m in re.findall(r'var\(--s1\) (\d+)%', judge)]
check("the heatmap: no shade past 64% of --s1", shades != [] and max(shades) <= 64, shades)
inks = re.findall(r'<g class="rule-cell">.*?<text [^>]*style="fill:([^;"]*)', judge, re.S)
check("the heatmap: every value in --fg", inks != [] and set(inks) == {"var(--fg)"}, inks)
svg = chat[chat.find('<svg class="chart-svg cases"'):]
svg = svg[:svg.find("</svg>")]
headers = re.findall(r'font-weight="600">([^<]*)</text>', svg)
check("the case grid: one header per stratum, in first-seen order", headers == ["s", "t"], headers)
rows = re.findall(r'<g class="case-row"><text [^>]*>([^<]*)</text>', svg)
check("the case grid: each stratum's cases together, in the data's order", rows == ["passes", "x&lt;y&amp;z ◆", "newer"], rows)
height = float(re.search(r'viewBox="0 0 [\d.]+ ([\d.]+)"', svg).group(1))
bottom = max(float(y) + float(h) for y, h in re.findall(r'<rect x="[\d.]+" y="([\d.]+)" width="[\d.]+" height="([\d.]+)"', svg))
check("the case grid: its height holds its last row", bottom <= height, (bottom, height))
PY
  fail "the fixture's charts don't hold their data"

# More runs than today's 9 widen a chart rather than narrow its columns: each column keeps its width, and the chart
# keeps its scale, scrolling in its box.
charts_fixture wide
edit_json "$fixture/docs/eval/report.charts.json" \
  'd["rows"] = [dict(d["rows"][0], run=f"run{k}") for k in range(20)]'
edit_json "$fixture/docs/eval/chat-report.charts.json" \
  'd["columns"] = d["columns"] * 10; [c.update(outcomes=c["outcomes"] * 10) for c in d["cases"]]'
run_build "$fixture" "$scratch/wide-site"
assert_equal "20 runs: exit 0" 0 "$code"
wjudge=$(cat "$scratch/wide-site/judge-eval.html")
wchat=$(cat "$scratch/wide-site/ask-warden-eval.html")
assert_line "20 runs: the heatmap widens, at its scale" \
  '<svg class="chart-svg rules-precision" viewBox="0 0 1650 130" style="min-width:1228px"' "$wjudge"
assert_line "20 runs: each heatmap column keeps its width" 'width="68" height="30" rx="4"' "$wjudge"
assert_line "20 columns: the case grid widens, at its scale" \
  '<svg class="chart-svg cases" viewBox="0 0 1630 166" style="min-width:1213px"' "$wchat"
assert_line "20 columns: each case grid column keeps its width" 'width="64" height="18" rx="3"' "$wchat"
assert_no_line "the 9-column fixture: no wider chart" 'style="min-width' "$(cat "$scratch/charts-site/judge-eval.html")"

# Chart data that isn't JSON, or lacks a field, fails the build, naming the file and the field, and writes nothing.
# broken <what> <data file> <python edit of `d`> <error>: the edited data fails the build with that error.
broken() {
  local what=$1 data=$2 edit=$3 error=$4
  charts_fixture broken
  rm -rf "$scratch/broken-site"
  edit_json "$fixture/$data" "$edit"
  run_build "$fixture" "$scratch/broken-site"
  assert_equal "$what: exit 1" 1 "$code"
  assert_line "$what: an error naming the file and field" "::error::The site can't build: $data $error" "$out"
  [[ ! -e "$scratch/broken-site" ]] || fail "$what: a site was written"
  pass "$what: no site written"
  rm -rf "$fixture"
}
broken "a Judge row without its dev precision" docs/eval/report.charts.json \
  'del d["rows"][0]["dev"]["precision"]' "has no valid rows[0].dev.precision"
broken "a Judge row's Rule without its FN" docs/eval/report.charts.json \
  'del d["rows"][0]["rules"][0]["fn"]' "has no valid rows[0].rules[0].fn"
broken "Judge chart data without its Rules" docs/eval/report.charts.json 'del d["rules"]' "has no valid rules"
broken "a Judge row's Rule without its precision" docs/eval/report.charts.json \
  'del d["rows"][0]["rules"][1]["precision"]' "has no valid rows[0].rules[1].precision"
broken "a Judge row's Rule with a recall above 1" docs/eval/report.charts.json \
  'd["rows"][0]["rules"][0]["recall"] = 2' "has no valid rows[0].rules[0].recall"
broken "a case with an outcome that isn't one" docs/eval/chat-report.charts.json \
  'd["cases"][1]["outcomes"][0] = "maybe"' "has no valid cases[1].outcomes[0]"
broken "a case with too few outcomes" docs/eval/chat-report.charts.json \
  'd["cases"][0]["outcomes"].pop()' "has no valid cases[0].outcomes"
broken "a column without its model" docs/eval/chat-report.charts.json \
  'del d["columns"][1]["model"]' "has no valid columns[1].model"
charts_fixture not-json
printf '{"rows": [' >"$fixture/docs/eval/chat-report.charts.json"
run_build "$fixture" "$scratch/broken-site"
assert_equal "chart data that isn't JSON: exit 1" 1 "$code"
assert_line "chart data that isn't JSON: an error naming it" \
  "::error::The site can't build: docs/eval/chat-report.charts.json isn't JSON" "$out"
[[ ! -e "$scratch/broken-site" ]] || fail "chart data that isn't JSON: a site was written"
pass "chart data that isn't JSON: no site written"

# A report with chart data but without the heading its chart sits at fails the build, naming the heading.
# no_anchor <report> <heading>: the report without that heading fails the build, naming it.
no_anchor() {
  local report=$1 heading=$2
  charts_fixture no-anchor
  grep -vF -- "$heading" "$fixture/$report" >"$fixture/$report.new"
  mv "$fixture/$report.new" "$fixture/$report"
  run_build "$fixture" "$scratch/broken-site"
  assert_equal "$report without $heading: exit 1" 1 "$code"
  assert_line "$report without $heading: an error naming it" \
    "::error::The site can't build: $report has no \"$heading\" heading for its chart" "$out"
  [[ ! -e "$scratch/broken-site" ]] || fail "$report without $heading: a site was written"
  pass "$report without $heading: no site written"
  rm -rf "$fixture"
}
no_anchor docs/eval/report.md "## Summary"
no_anchor docs/eval/report.md "## Run:"
no_anchor docs/eval/chat-report.md "## Results"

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
# Forms the verifier on #1356 found past the check (#1364): a path after a flag, a WSL path, a Windows path and an
# address in the map's embedded JSON (its backslashes doubled, its @ escaped), and an address split by an inline tag.
plant "a machine-local path" docs/eval/report.md judge-eval.html "Built with -I/home/someone/include."
plant "a machine-local path" docs/eval/report.md judge-eval.html "On WSL: /mnt/c/Users/someone/warden."
plant "a machine-local path" docs/architecture-map.html architecture-map.html \
  '<script type="application/json">{"file":"C:\\Users\\someone\\warden"}</script>'
plant "an email address" docs/architecture-map.html architecture-map.html \
  '<script type="application/json">{"owner":"someone\u0040gmail.com"}</script>'
plant "an email address" docs/architecture-map.html architecture-map.html '<p>someone@<em>gmail</em>.com</p>'

# A reserved example address (RFC 2606), as the map's form placeholder holds, is no one's: it builds.
fixture example
printf '\n<input type="email" placeholder="you@example.com">\n' >>"$fixture/docs/architecture-map.html"
printf '\nWrite to team@example.org or a@b.example.\n' >>"$fixture/docs/eval/report.md"
run_build "$fixture" "$scratch/example-site"
assert_equal "a reserved example address: exit 0" 0 "$code"
# A package pinned with @ is no email address.
fixture pinned
printf '\nRun `npx @acme/notes-mcp@1.2.3`.\n' >>"$fixture/docs/eval/report.md"
# Outside code too, as Ask Warden's report names one (#1364): text, never a mail link.
printf '\nIt pinned notes-mcp@1.2.3 and notes-mcp@2.0.0-beta.1.\n' >>"$fixture/docs/eval/chat-report.md"
run_build "$fixture" "$scratch/pinned-site"
assert_equal "a package pinned with @: exit 0" 0 "$code"
pinned=$(cat "$scratch/pinned-site/ask-warden-eval.html")
assert_line "a package pinned with @: shown as text" "It pinned notes-mcp@1.2.3 and notes-mcp@2.0.0-beta.1." "$pinned"
assert_no_line "a package pinned with @: no mail link" "mailto:" "$pinned"
# Git's SSH address (git@github.com:owner/repo) is no one's email address.
fixture git-ssh
printf '\nClone it: `git clone git@github.com:DerykHopley/warden.git`.\n' >>"$fixture/docs/eval/report.md"
printf '\n<p>git@github.com:DerykHopley/warden.git</p>\n' >>"$fixture/docs/architecture-map.html"
run_build "$fixture" "$scratch/git-ssh-site"
assert_equal "git's SSH address: exit 0" 0 "$code"

echo "build-pages: all passed"
