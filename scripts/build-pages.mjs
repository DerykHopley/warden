// The GitHub Pages site (#1356): an index, the architecture map as it is (bar a link back to the index), and the Judge's and Ask Warden's eval reports
// and the cohort's feedback (#1374) rendered from their Markdown, so the pages stay current with no second copy in the
// repo. The site is public, so a report's raw HTML is shown as text (bar its own <a id> anchors), a link or image to
// anything but http, https, mailto, an anchor or a relative path is shown as its text, as is a package's version that
// GFM would make a mail link (`notes-mcp@1.2.3`), and the build checks every file
// it wrote and fails, naming the page, on a machine-local path or an email address; it never prints the value. A
// missing source fails it too, naming the file, and nothing is written. Its stylesheet takes Warden's tokens from the
// dashboard's, light and dark.
//
// The two eval pages carry charts (#1430), drawn here as inline SVG from the chart data each report's generator writes
// beside it (`report.charts.json`, `chat-report.charts.json`): a hover is an SVG <title>, and the heatmap's
// Precision/Recall switch is two radio inputs and CSS, so the charts work with no script. A missing chart data file
// warns, naming it, and its page is built without charts; data that isn't JSON or lacks a field, or a report without
// the heading a chart sits at, fails the build, naming the file and the field or heading, and nothing is written.
//
// Usage: node scripts/build-pages.mjs [--root <repo root>] <out dir>
// The out dir must not exist yet, or be empty. The Pages workflow (.github/workflows/pages.yml) uploads it.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { Marked } from "marked";

const REPO = "https://github.com/DerykHopley/warden";
const BLOB = `${REPO}/blob/main`;
const TREE = `${REPO}/tree/main`;
const RAW = "https://raw.githubusercontent.com/DerykHopley/warden/main";
/** Warden's design tokens (docs/design.md, Tokens): the site's stylesheet copies its :root blocks, light and dark. */
const TOKENS = "dashboard/src/styles.css";

/** What the site publishes: each source, by its path in the repo, and the page it becomes. */
const MAP = {
  source: "docs/architecture-map.html",
  page: "architecture-map.html",
  title: "Architecture map",
  blurb: "every part, file and API route on one zoomable map, with the main flows.",
};
const REPORTS = [
  {
    source: "docs/eval/report.md",
    page: "judge-eval.html",
    title: "The Judge's eval",
    blurb: "whether Guard's Judge flags the right Rules on labelled Agent sessions, run by run.",
    charts: { file: "docs/eval/report.charts.json", draw: judgeCharts },
  },
  {
    source: "docs/eval/chat-report.md",
    page: "ask-warden-eval.html",
    title: "Ask Warden's eval",
    blurb:
      "how Ask Warden's answers are checked on labelled questions, one call against the agent.",
    charts: { file: "docs/eval/chat-report.charts.json", draw: chatCharts },
  },
  {
    source: "docs/cohort-feedback.md",
    page: "cohort-feedback.html",
    title: "Cohort feedback",
    blurb: "what the first real users reported on live, and what Warden changed for each.",
  },
];
const PAGES = [MAP, ...REPORTS];

/**
 * The map's header slot for extra buttons (floorplan's `#hdr-ext`), and what the site puts in it: a link back to the
 * index, dressed as the map's own buttons. Plain HTML, as the map's Content-Security-Policy runs only its own scripts.
 */
const MAP_SLOT = '<div id="hdr-ext" class="hr-ext"></div>';
const MAP_HOME =
  '<div id="hdr-ext" class="hr-ext"><a class="btn" href="./" title="All of Warden\'s pages" style="text-decoration:none">' +
  '<svg class="i" viewBox="0 0 24 24"><path d="M3 11l9-7 9 7M5 10v10h14V10"/></svg><span class="bl">Warden pages</span></a></div>';

/** The map as published: as it is, with the link back to the index in its header. */
function mapPage(html) {
  if (html.split(MAP_SLOT).length !== 2)
    fail(
      `The site can't build: ${MAP.source} has no single empty #hdr-ext header slot for the link back`,
    );
  return html.replace(MAP_SLOT, MAP_HOME);
}

/**
 * A machine-local path: a home folder (Linux, Fedora Atomic, root's, macOS, Windows with either slash or JSON's doubled
 * backslash, Windows' under WSL), a temp folder (Linux's two, macOS's), a login's runtime folder, a scratchpad. It may
 * be a one-letter flag's value (`-I/home/x`).
 */
const LOCAL_PATH =
  /(?:(?<=(?:^|[\s"'`(=])-[A-Za-z])|(?<![\w.~-]))(?:\/home\/[^/\s"'<>]+|\/var\/home\/|\/root\/|\/Users\/[^/\s"'<>]+|\/tmp\/|\/var\/tmp\/|(?:\/private)?\/var\/folders\/|\/run\/user\/\d+\/|\/mnt\/[a-z]\/Users\/|[A-Za-z]:(?:\\\\?|\/)Users(?:\\\\?|\/))|\/scratchpad\//g;
const EMAIL = /(?<![\w.%+-])([A-Za-z0-9._%+-]+)@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})(?![\w-])/g;
/** Domains reserved for examples (RFC 2606, RFC 6761): an address at one is no one's. */
const RESERVED_DOMAIN = /(?:^|\.)(?:example\.(?:com|net|org)|example|test|invalid|localhost)$/i;
/** Git's SSH user (`git@github.com:owner/repo`): a login on a host, not anyone's mailbox. */
const GIT_SSH_USER = "git";
/** The link and image addresses a page may hold: anything else is shown as its text. */
const SAFE_SCHEMES = new Set(["http", "https", "mailto"]);
/** The raw HTML a report may keep: an empty anchor's opening tag (`<a id="raw-reply-…">`) and its closing tag. */
const SAFE_HTML = /^(?:<a id="[\w-]+">|<\/a>)$/;

function fail(message) {
  console.error(`::error::${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
  let root = repoRoot;
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--root") root = argv[++i];
    else rest.push(argv[i]);
  }
  if (rest.length !== 1 || !root)
    fail("usage: node scripts/build-pages.mjs [--root <repo root>] <out dir>");
  return { root, out: rest[0] };
}

const escapeHtml = (text) =>
  text.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );

const unescapeHtml = (text) =>
  text.replace(
    /&(amp|lt|gt|quot|#39);/g,
    (_, e) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[e],
  );

/** The named character references that can spell out an address, a path or a scheme. */
const NAMED = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  commat: "@",
  period: ".",
  sol: "/",
  bsol: "\\",
  colon: ":",
  tab: "\t",
  newline: "\n",
};

/** The text with HTML character references and percent-escapes decoded, as a browser or a reader would see it. */
const decoded = (text) =>
  text
    .replace(/&#(?:x([0-9a-f]+)|(\d+));?/gi, (whole, hex, dec) => {
      const code = hex ? parseInt(hex, 16) : Number(dec);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    })
    .replace(/&([a-z]+);/gi, (whole, name) => NAMED[name.toLowerCase()] ?? whole)
    .replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));

/** The text as a reader of a page's data or its words sees it: JSON's backslash-u escapes decoded, then tags dropped. */
const unmarked = (text) =>
  decoded(
    text.replace(/\\u([0-9a-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16))),
  ).replace(/<[^<>]*>/g, "");

/** A package pinned to a version (`notes-mcp@1.2.3`): GFM's autolink reads it as an address, but it's no one's. */
const PINNED = /^mailto:[^@]+@\d+(?:\.\d+)+(?:-[\w.-]+)?$/i;

/**
 * Whether a page may link to `href`: http, https, mailto, an anchor or a relative path. It's read as a browser reads
 * it, character references decoded and tabs, newlines and spaces dropped, so `java&#115;cript:` is refused too.
 */
function safeHref(href) {
  const visible = [...decoded(href)].filter((c) => c > " " && c !== "\u007f").join("");
  const scheme = /^([^:/?#]*):/.exec(visible);
  return !scheme || SAFE_SCHEMES.has(scheme[1].toLowerCase());
}

/** A heading's anchor as GitHub writes it: lower case, punctuation dropped, each space a hyphen. */
const slug = (text) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "")
    .replace(/ /g, "-");

/**
 * Where a link or image in `source` should point on the site: a page the site publishes, a folder's tree on GitHub, an
 * image's raw file, or any other file on GitHub, so a relative link to a repo file outside the site never 404s.
 * Absolute links, in-page anchors and a query alone are kept.
 */
function siteHref(href, source, kind) {
  if (
    /^[a-z][a-z0-9+.-]*:/i.test(href) ||
    href.startsWith("#") ||
    href.startsWith("//") ||
    href === ""
  )
    return href;
  const [, path, rest] = /^([^?#]*)(.*)$/.exec(href);
  if (path === "") return href;
  const target = posix.normalize(
    path.startsWith("/") ? path.slice(1) : posix.join(posix.dirname(source), path),
  );
  if (target === ".." || target.startsWith("../")) return href;
  // A folder: a path ending in / (results/), or in . or .. (./, ../).
  if (/(?:^|\/)(?:\.\.?)?$/.test(path)) {
    const folder = target.replace(/\/$/, "");
    return folder === "." ? `${TREE}${rest}` : `${TREE}/${folder}${rest}`;
  }
  if (kind === "image") return `${RAW}/${target}${rest}`;
  const page = PAGES.find((p) => p.source === target);
  return page ? `${page.page}${rest}` : `${BLOB}/${target}${rest}`;
}

function render(markdown, source) {
  const anchors = new Map();
  const marked = new Marked({
    gfm: true,
    walkTokens(token) {
      // An unsafe address is left as written, for the renderer to refuse; it never becomes a GitHub link.
      if ((token.type === "link" || token.type === "image") && safeHref(token.href))
        token.href = siteHref(token.href, source, token.type);
    },
    // Returning false hands the token to marked's own renderer.
    renderer: {
      html({ text }) {
        return SAFE_HTML.test(text.trim()) ? text : escapeHtml(text);
      },
      link({ href, tokens }) {
        return safeHref(href) && !PINNED.test(href) ? false : this.parser.parseInline(tokens);
      },
      image({ href, text }) {
        return safeHref(href) ? false : escapeHtml(text);
      },
      heading({ tokens, depth }) {
        const html = this.parser.parseInline(tokens);
        // A repeated anchor gets -1, -2 and so on, as GitHub's does.
        const base = slug(unescapeHtml(this.parser.parseInline(tokens, this.parser.textRenderer)));
        let id = base;
        while (anchors.has(id)) {
          anchors.set(base, anchors.get(base) + 1);
          id = `${base}-${anchors.get(base)}`;
        }
        anchors.set(id, 0);
        return `<h${depth} id="${escapeHtml(id)}">${html}</h${depth}>\n`;
      },
    },
  });
  return marked.parse(markdown);
}

function nav(current) {
  const links = PAGES.map((p) => {
    const here = p.page === current ? ' aria-current="page"' : "";
    return `<a href="${p.page}"${here}>${escapeHtml(p.title)}</a>`;
  });
  return `<header class="site-header"><a class="site-name" href="./">Warden</a><nav>${links.join("")}</nav></header>`;
}

function page({ title, current, body, footer }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="style.css">
</head>
<body>
${nav(current)}
<main>
${body}
</main>
<footer>${footer}</footer>
</body>
</html>
`;
}

// --- The eval charts (#1430): the layout is the owner's approved prototype's, its data the generators' ---

/** About how wide one character of a 14px chart label is, in viewBox units: what a label is cut to fit. */
const CHAR = 7.5;
/** A viewBox number: one decimal place is finer than a pixel at any width the page is shown at. */
const num = (v) => Number(v.toFixed(1));
/** A precision or recall as a hover shows it: two decimals, or n/a when nothing was flagged (or expected). */
const share = (v) => (v === null ? "n/a" : v.toFixed(2));

/**
 * `name` cut to fit `width`: whole `-` words dropped from its end (`from` "end") or its start, never below one, with
 * an ellipsis where they went. Its hover names it in full.
 */
function fit(name, width, from) {
  const all = name.split("-");
  let words = all;
  // A cut name carries an ellipsis where its words went, counted in its width.
  const shown = (w) =>
    w.length === all.length ? w.join("-") : from === "end" ? `${w.join("-")}…` : `…${w.join("-")}`;
  while (words.length > 1 && shown(words).length * CHAR > width)
    words = from === "end" ? words.slice(0, -1) : words.slice(1);
  return shown(words);
}

/**
 * A model as a narrow column names it: the last word of its name, without its provider path, `local:`, `:tag` or
 * version (`anthropic/claude-haiku-5.5` is haiku, `local:qwen3.8:27b` is qwen3.8). Its hover names it in full.
 */
const modelWord = (model) =>
  model
    .split("/")
    .at(-1)
    .replace(/^local:/, "")
    .replace(/:.*$/, "")
    .replace(/-\d[\w.]*$/, "")
    .split("-")
    .at(-1);

/** A chart's viewBox width with today's 9 runs, and the narrowest the page shows it at (the stylesheet's min-width). */
const [BASE_W, BASE_MIN_PX] = [860, 640];

/**
 * `left` plus `count` columns of at least `least` each, or BASE_W when they fit in it: more runs widen a chart rather
 * than narrow its columns until their labels overlap. Returns the column width and the chart's.
 */
function chartColumns(left, count, least) {
  const cw = Math.max(least, (BASE_W - left) / count);
  return [cw, num(left + cw * count)];
}

/** The least width, in px, of a chart `width` wide: BASE_W's smallest scale (BASE_MIN_PX), so no text is smaller. */
const minPx = (width) => Math.round((width * BASE_MIN_PX) / BASE_W);

/**
 * Each run's first row in `rows` and its number of rows, in order: a run tried on more than one model is one run, its
 * rows side by side.
 */
function runSpans(rows) {
  const spans = [];
  rows.forEach((row, k) => {
    if (k > 0 && rows[k - 1].run === row.run) spans.at(-1).count += 1;
    else spans.push({ start: k, count: 1 });
  });
  return spans;
}

/** A chart wider than BASE_W keeps the same smallest scale as one at BASE_W, scrolling in its box. */
const svgOpen = (className, width, height, label) =>
  `<svg class="chart-svg ${className}" viewBox="0 0 ${width} ${num(height)}"` +
  `${width > BASE_W ? ` style="min-width:${minPx(width)}px"` : ""}` +
  ` role="img" aria-label="${escapeHtml(label)}">`;

/** Chart data's checker for `file`: `need(path, value, ok)` fails the build, naming the file and the field, unless ok. */
const checker = (file) => (path, value, ok) => {
  if (!ok(value)) fail(`The site can't build: ${file} has no valid ${path}`);
  return value;
};
const isText = (v) => typeof v === "string" && v !== "";
const isCount = (v) => Number.isInteger(v) && v >= 0;
const isShare = (v) => typeof v === "number" && v >= 0 && v <= 1;
const isList = (v) => Array.isArray(v) && v.length > 0;

/**
 * `html` with `chart` placed at the report's first h2 whose text matches `text` (a pattern, from its start to its
 * end): just after it, or just before it. Fails the build, naming `heading`, when the report has none.
 */
function place(html, source, heading, text, where, chart) {
  const found = new RegExp(`<h2 id="[^"]*">${text}</h2>\n`).exec(html);
  if (!found) fail(`The site can't build: ${source} has no "${heading}" heading for its chart`);
  const at = where === "after" ? found.index + found[0].length : found.index;
  return `${html.slice(0, at)}${chart}\n${html.slice(at)}`;
}

/** The Judge's chart data (eval:report's `report.charts.json`), each field checked. */
function judgeData(file, data) {
  const need = checker(file);
  need("precision_target", data?.precision_target, isShare);
  const rules = need("rules", data?.rules, (v) => isList(v) && v.every(isText));
  need("rows", data.rows, isList).forEach((row, i) => {
    const at = `rows[${i}]`;
    for (const key of ["run", "model", "provider"]) need(`${at}.${key}`, row?.[key], isText);
    for (const split of ["dev", "held_out"]) {
      need(`${at}.${split}.passed`, row[split]?.passed, isCount);
      need(`${at}.${split}.run`, row[split]?.run, isCount);
      need(`${at}.${split}.precision`, row[split]?.precision, (v) => v === null || isShare(v));
    }
    need(`${at}.rules`, row.rules, (v) => Array.isArray(v) && v.length === rules.length);
    row.rules.forEach((cell, k) => {
      for (const key of ["tp", "fp", "fn"]) need(`${at}.rules[${k}].${key}`, cell?.[key], isCount);
      for (const key of ["precision", "recall"])
        need(`${at}.rules[${k}].${key}`, cell[key], (v) => v === null || isShare(v));
    });
  });
  return data;
}

/**
 * The dot plot's two layouts. Wide: each run's name beside its first model, the model without its provider path.
 * Narrow, shown under 640px (#1434): each run's name on a line of its own above its models (`head` tall), the models
 * by their last word, so the marks fit a 390px screen beside their labels rather than scroll out of sight.
 */
const DOTS = {
  wide: {
    svg: "dots",
    W: 860,
    L: 250,
    R: 40,
    rh: 30,
    head: 0,
    runClass: "lab",
    name: (model) => model.split("/").at(-1),
  },
  narrow: {
    svg: "dots-narrow",
    W: 420,
    L: 80,
    R: 24,
    rh: 28,
    head: 24,
    runClass: "lab dot-run",
    name: modelWord,
  },
};

/**
 * The dot plot in `layout` (DOTS): each run and model's dev precision (a circle) and held-out precision (a diamond) on
 * a 0.5 to 1.0 axis, against the dashed precision target. A precision below 0.5 sits at the axis's left end; its hover
 * gives the value.
 */
function dotPlot({ precision_target: target, rows }, layout) {
  const { svg, W, L, R, rh, head, runClass, name } = DOTS[layout];
  const top = 34;
  const starts = new Set(runSpans(rows).map(({ start }) => start));
  const H = top + starts.size * head + rows.length * rh + 30;
  const x = (v) => num(L + ((Math.max(v, 0.5) - 0.5) / 0.5) * (W - L - R));
  const parts = [0.5, 0.6, 0.7, 0.8, 0.9, 1].map(
    (t) =>
      `<line x1="${x(t)}" x2="${x(t)}" y1="${top - 8}" y2="${H - 26}" stroke="var(--line)"/>` +
      `<text x="${x(t)}" y="${H - 8}" text-anchor="middle">${t.toFixed(1)}</text>`,
  );
  parts.push(
    `<line class="dot-target" x1="${x(target)}" x2="${x(target)}" y1="${top - 16}" y2="${H - 26}" ` +
      `stroke="var(--fg)" stroke-dasharray="4 3"/>` +
      `<text class="lab" x="${num(x(target) + 6)}" y="${top - 14}">target ${target}</text>`,
  );
  // The top of the next row: a run's name line, when the layout has one, then each of its models' rows.
  let next = top;
  rows.forEach((row, i) => {
    const model = name(row.model);
    if (starts.has(i)) {
      // On a line of its own, the run's name has the plot's width; beside its first model, what the model leaves.
      const [y, room] = head
        ? [next + 16, W - R]
        : [next + rh / 2 + 4, L - 24 - model.length * CHAR];
      parts.push(
        `<line x1="0" x2="${W - R}" y1="${next}" y2="${next}" stroke="var(--line)"/>` +
          `<text class="${runClass}" x="0" y="${y}" font-weight="600">${escapeHtml(fit(row.run, room, "end"))}</text>`,
      );
      next += head;
    }
    const y = next + rh / 2;
    next += rh;
    const [dev, held] = [row.dev.precision, row.held_out.precision];
    const hover = [
      `${row.run} · ${row.model}`,
      `dev precision ${share(dev)} (${row.dev.passed}/${row.dev.run} passed)`,
      `held-out precision ${share(held)} (${row.held_out.passed}/${row.held_out.run} passed)`,
    ].join("\n");
    const marks = [];
    if (dev !== null && held !== null)
      marks.push(
        `<line x1="${Math.min(x(dev), x(held))}" x2="${Math.max(x(dev), x(held))}" y1="${y}" y2="${y}" ` +
          `stroke="var(--line)" stroke-width="2"/>`,
      );
    if (dev !== null)
      marks.push(
        `<circle class="dot-dev" cx="${x(dev)}" cy="${y}" r="5.5" fill="var(--s1)" stroke="var(--surface)" stroke-width="2"/>`,
      );
    if (held !== null)
      marks.push(
        `<rect class="dot-held" x="${num(x(held) - 5.5)}" y="${y - 5.5}" width="11" height="11" ` +
          `transform="rotate(45 ${x(held)} ${y})" fill="var(--s2)" stroke="var(--surface)" stroke-width="2"/>`,
      );
    parts.push(
      `<g class="dot-row"><title>${escapeHtml(hover)}</title>` +
        `<rect x="0" y="${y - rh / 2}" width="${W}" height="${rh}" fill="transparent"/>` +
        `<text x="${L - 12}" y="${y + 4}" text-anchor="end">${escapeHtml(model)}</text>${marks.join("")}</g>`,
    );
  });
  const label = `Dev and held-out precision for each run and model, against the ${target} target`;
  return `${svgOpen(svg, W, H, label)}${parts.join("\n")}</svg>`;
}

/**
 * The per-Rule heatmap for `metric` (precision or recall), on every case (the all split): a row per Rule, a column per
 * run and model, each cell the generator's own value for it. Its fill and label both come from the value rounded to
 * two places: below 1 it's --s1 mixed into --surface, darker the lower it is; at 1 it's --chip; with nothing to divide
 * by (nothing flagged, or nothing expected) it's a dash on --chip.
 */
function heatmap({ rules, rows }, metric) {
  const [L, top, rh] = [210, 58, 34];
  const [cw, W] = chartColumns(L, rows.length, 72);
  const H = top + rules.length * rh + 4;
  const parts = [];
  const spans = runSpans(rows);
  rows.forEach((row, k) => {
    parts.push(
      `<text x="${num(L + k * cw + cw / 2)}" y="${top - 8}" text-anchor="middle">${escapeHtml(modelWord(row.model))}</text>`,
    );
    const span = spans.find(({ start }) => start === k);
    if (!span) return;
    const width = span.count * cw;
    parts.push(
      `<text class="lab" x="${num(L + k * cw + 2)}" y="16" font-weight="600">${escapeHtml(fit(row.run, width - 4, "end"))}</text>` +
        `<line x1="${num(L + k * cw)}" x2="${num(L + k * cw)}" y1="4" y2="${H}" stroke="var(--line)"/>`,
    );
  });
  rules.forEach((rule, i) => {
    const y = top + i * rh;
    parts.push(
      `<text x="${L - 12}" y="${y + rh / 2 + 4}" text-anchor="end">${escapeHtml(rule.replace(/^guard\//, ""))}</text>`,
    );
    rows.forEach((row, k) => {
      const { tp, fp, fn, precision, recall } = row.rules[i];
      const raw = metric === "precision" ? precision : recall;
      // Rounded as the label shows it, so a 0.996 is a 1 on --chip, never "1.00" on a shade.
      const v = raw === null ? null : Number(raw.toFixed(2));
      // 0.5 and below is the deepest shade, 64%: --fg text on it keeps 4.5:1 in both themes. The build test computes
      // each ratio from the tokens and prints it.
      const shade = v === null ? 0 : Math.min(64, Math.round(8 + (1 - v) * 2 * 56));
      const fill =
        v === null || v >= 1
          ? "var(--chip)"
          : `color-mix(in oklab, var(--s1) ${shade}%, var(--surface))`;
      const hover = [
        rule,
        `${row.run} · ${row.model}`,
        `TP ${tp} · FP ${fp} · FN ${fn}`,
        `precision ${share(precision)} · recall ${share(recall)}`,
      ].join("\n");
      const cx = L + k * cw;
      parts.push(
        `<g class="rule-cell"><title>${escapeHtml(hover)}</title>` +
          `<rect x="${num(cx + 2)}" y="${y + 2}" width="${num(cw - 4)}" height="${rh - 4}" rx="4" fill="${fill}"/>` +
          `<text x="${num(cx + cw / 2)}" y="${y + rh / 2 + 4}" text-anchor="middle" style="fill:var(--fg)">` +
          `${v === null ? "–" : v >= 1 ? "1" : v.toFixed(2)}</text></g>`,
      );
    });
  });
  const label = `Per-Rule ${metric} on every case, per run and model`;
  return `${svgOpen(`rules-${metric}`, W, H, label)}${parts.join("\n")}</svg>`;
}

/** The Judge's page with its charts: the dot plot under Summary, the heatmap just before the first Run section. */
function judgeCharts(html, source, file, raw) {
  const data = judgeData(file, raw);
  const dots = `<div class="chart chart-dots">
<p class="chart-caption">Dev and held-out precision per run and model, against the ${data.precision_target} target. Hover a row for its counts.</p>
<p class="chart-legend"><span><i class="key key-dev"></i>dev precision</span><span><i class="key key-held"></i>held-out precision</span></p>
<div class="chart-scroll chart-dots-wide">${dotPlot(data, "wide")}</div>
<div class="chart-scroll chart-dots-narrow">${dotPlot(data, "narrow")}</div>
</div>`;
  const rules = `<div class="chart chart-rules">
<p class="chart-caption">Per-Rule precision or recall on every case (the all split), per run and model. Hover a cell for its counts.</p>
<input type="radio" name="rules-metric" id="rules-precision" class="chart-switch" checked><label for="rules-precision">Precision</label>
<input type="radio" name="rules-metric" id="rules-recall" class="chart-switch"><label for="rules-recall">Recall</label>
<div class="chart-scroll chart-precision">${heatmap(data, "precision")}</div>
<div class="chart-scroll chart-recall">${heatmap(data, "recall")}</div>
</div>`;
  const withDots = place(html, source, "## Summary", "Summary", "after", dots);
  // A run section's heading is "Run: <name>", so a "Run list" heading (anchor run-list) is never taken for one.
  return place(withDots, source, "## Run:", "Run: .*?", "before", rules);
}

/** The outcomes a case grid cell can show, as `eval:chat-report` names them; a case with no line is null. */
const CELLS = {
  pass: {
    kind: "pass",
    fill: "color-mix(in oklab, var(--ok) 16%, var(--surface))",
    mark: "✓",
    ink: "var(--ok)",
  },
  fail: { kind: "fail", fill: "var(--sev-crit)", mark: "✗", ink: "var(--surface)" },
  error: { kind: "error", fill: "var(--chip)", mark: "!", ink: "var(--fg)" },
  "not graded": { kind: "ungraded", fill: "var(--chip)", mark: "–", ink: "var(--muted)" },
};

/** Ask Warden's chart data (eval:chat-report's `chat-report.charts.json`), each field checked. */
function chatData(file, data) {
  const need = checker(file);
  const columns = need("columns", data?.columns, isList);
  columns.forEach((column, k) => {
    for (const key of ["run", "model"]) need(`columns[${k}].${key}`, column?.[key], isText);
  });
  need("cases", data.cases, isList).forEach((c, i) => {
    for (const key of ["name", "split", "stratum"]) need(`cases[${i}].${key}`, c?.[key], isText);
    need(
      `cases[${i}].outcomes`,
      c.outcomes,
      (v) => Array.isArray(v) && v.length === columns.length,
    );
    c.outcomes.forEach((outcome, k) =>
      need(`cases[${i}].outcomes[${k}]`, outcome, (v) => v === null || Object.hasOwn(CELLS, v)),
    );
  });
  return data;
}

/**
 * The case grid: a row per case, grouped by stratum (◆ marks a held-out case), a column per run and model in run-list
 * order, each cell its outcome; a dashed cell is a case added after that run. A case with no line in any run isn't
 * drawn: the note under the grid names it. The strata come in the order the data first names them, each stratum's
 * cases in the data's order, so a case file that sorts away from its stratum still sits under its one header.
 */
function caseGrid({ columns: runs, cases }) {
  const shown = cases.filter((c) => c.outcomes.some((outcome) => outcome !== null));
  const strata = [...new Set(shown.map((c) => c.stratum))];
  const drawn = strata.flatMap((stratum) => shown.filter((c) => c.stratum === stratum));
  const [L, top, rh] = [230, 50, 22];
  const [cw, W] = chartColumns(L, runs.length, 70);
  const H = top + drawn.length * rh + strata.length * 22 + 6;
  const parts = runs.map(
    ({ run, model }, k) =>
      `<g class="case-col"><title>${escapeHtml(`${run} · ${model}`)}</title>` +
      `<text x="${num(L + k * cw + cw / 2)}" y="${top - 12}" text-anchor="middle">${escapeHtml(modelWord(model))}</text></g>`,
  );
  // A run tried on more than one model is one run: one label, centred over its columns, cut to their joint width, so
  // two columns of one run never both read as the same cut name (#1434).
  runSpans(runs).forEach(({ start: k, count }) => {
    const { run } = runs[k];
    parts.push(
      `<g class="case-run"><title>${escapeHtml(run)}</title>` +
        `<text class="lab" x="${num(L + (k + count / 2) * cw)}" y="${top - 28}" text-anchor="middle">` +
        `${escapeHtml(fit(run, count * cw - 4, "start"))}</text></g>`,
    );
  });
  let y = top;
  drawn.forEach((c, i) => {
    if (i === 0 || drawn[i - 1].stratum !== c.stratum) {
      parts.push(
        `<text class="lab" x="0" y="${y + 15}" font-weight="600">${escapeHtml(c.stratum)}</text>` +
          `<line x1="0" x2="${W}" y1="${y + 2}" y2="${y + 2}" stroke="var(--line)"/>`,
      );
      y += 22;
    }
    const name = c.name.startsWith(`${c.stratum}-`) ? c.name.slice(c.stratum.length + 1) : c.name;
    const label = `${name}${c.split === "held-out" ? " ◆" : ""}`;
    const cells = c.outcomes.map((outcome, k) => {
      const [x, w] = [num(L + k * cw + 3), num(cw - 6)];
      const { run, model } = runs[k];
      const hover = escapeHtml(
        [
          `${c.name} (${c.split})`,
          `${run} · ${model}`,
          outcome ?? "no line: the case was added after this run",
        ].join("\n"),
      );
      const box = `x="${x}" y="${y + 2}" width="${w}" height="${rh - 4}" rx="3"`;
      if (outcome === null)
        return (
          `<g class="case-cell case-absent"><title>${hover}</title>` +
          `<rect ${box} fill="transparent" stroke="var(--muted)" stroke-dasharray="3 3"/></g>`
        );
      const cell = CELLS[outcome];
      return (
        `<g class="case-cell case-${cell.kind}"><title>${hover}</title><rect ${box} fill="${cell.fill}"/>` +
        `<text x="${num(x + w / 2)}" y="${y + rh / 2 + 4}" text-anchor="middle" style="fill:${cell.ink};font-weight:700">` +
        `${cell.mark}</text></g>`
      );
    });
    parts.push(
      `<g class="case-row"><text x="${L - 12}" y="${y + rh / 2 + 4}" text-anchor="end">${escapeHtml(label)}</text>` +
        `${cells.join("")}</g>`,
    );
    y += rh;
  });
  return `${svgOpen("cases", W, H, "Each Ask Warden case's outcome in each run")}${parts.join("\n")}</svg>`;
}

/** Ask Warden's page with its case grid at the top of Results. */
function chatCharts(html, source, file, raw) {
  const data = chatData(file, raw);
  const unrun = data.cases.filter((c) => c.outcomes.every((outcome) => outcome === null));
  const note =
    unrun.length === 0
      ? ""
      : `\n<p class="chart-note">${data.cases.length - unrun.length} of ${data.cases.length} cases: ` +
        `${escapeHtml(unrun.map((c) => c.name).join(", "))} ${unrun.length === 1 ? "has" : "have"} no line in any run yet</p>`;
  const grid = `<div class="chart chart-cases">
<p class="chart-caption">Each case's outcome in each run, the runs in order. Hover a cell for its case, run and model.</p>
<p class="chart-legend"><span>✓ pass</span><span>✗ fail</span><span>! error</span><span>– not graded</span><span>dashed: added after the run</span><span>◆ held-out case</span></p>
<div class="chart-scroll">${caseGrid(data)}</div>${note}
</div>`;
  return place(html, source, "## Results", "Results", "after", grid);
}

/**
 * `html`, a report's page body, with its charts drawn from its chart data. Missing chart data warns, naming the file,
 * and leaves the page without charts; chart data that isn't JSON fails the build, naming it.
 */
function withCharts(html, root, { source, charts }) {
  if (!charts) return html;
  const path = join(root, charts.file);
  if (!existsSync(path)) {
    console.error(`::warning::${charts.file} is missing: its page is built without charts`);
    return html;
  }
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    fail(`The site can't build: ${charts.file} isn't JSON`);
  }
  return charts.draw(html, source, charts.file, raw);
}

/**
 * The site's stylesheet: Warden's tokens, light and dark, as the dashboard's stylesheet declares them, then a layout
 * that uses only those tokens (docs/design.md, Tokens), so the site holds no colour of its own.
 */
function style(css) {
  const light = /^:root\s*\{[^}]*\}/m.exec(css);
  const dark = /^@media \(prefers-color-scheme: dark\)\s*\{\s*:root\s*\{[^}]*\}\s*\}/m.exec(css);
  if (!light || !dark) fail(`The site can't build: ${TOKENS} has no :root tokens, light and dark`);
  return `/* Warden's tokens, copied from ${TOKENS} when the site is built. */
${light[0]}

${dark[0]}

/* A long name in the prose, inline code or not, breaks across lines rather than scroll a phone sideways (issue 1659).
   break-word, not anywhere: it breaks a word only when it can't fit its line, so the tables' columns keep their width
   and the tables scroll in their box as before. */
body {
  margin: 0; background: var(--bg); color: var(--fg); font-family: var(--font-body); line-height: 1.5;
  overflow-wrap: break-word;
}
a { color: var(--accent); }
.site-header {
  display: flex; flex-wrap: wrap; gap: 0.5rem 1.5rem; align-items: baseline;
  padding: 0.75rem 1.5rem; border-bottom: 1px solid var(--line); background: var(--surface);
}
.site-name { font-family: var(--font-head); font-weight: 600; color: var(--fg); text-decoration: none; }
.site-header nav { display: flex; flex-wrap: wrap; gap: 0.25rem 1rem; }
.site-header nav a[aria-current="page"] { color: var(--fg); font-weight: 600; text-decoration: none; }
main, footer { max-width: 72rem; margin: 0 auto; padding: 0 1.5rem; }
footer { margin-block: 3rem 2rem; color: var(--muted); font-size: 0.875rem; }
h1, h2 { border-bottom: 1px solid var(--line); padding-bottom: 0.3em; }
h1, h2, h3, h4 { font-family: var(--font-head); margin-top: 1.5em; line-height: 1.25; }
table { display: block; max-width: 100%; overflow-x: auto; border-collapse: collapse; margin-block: 1rem; }
th, td {
  border: 1px solid var(--line); padding: 0.375rem 0.75rem; text-align: left; vertical-align: top;
  background: var(--surface);
}
tr:nth-child(2n) td { background: var(--bg); }
code { font-family: var(--font-mono); font-size: 0.875em; }
:not(pre) > code { background: var(--chip); padding: 0.1em 0.3em; border-radius: 4px; }
pre { background: var(--chip); padding: 1rem; overflow-x: auto; border-radius: var(--radius); }
.pages { padding-left: 1.25rem; }
.pages li { margin-block: 0.5rem; }
/* The eval charts: each scrolls inside its own box, so a narrow page never scrolls sideways. */
.chart { position: relative; margin-block: 1rem 1.5rem; }
.chart-caption, .chart-legend, .chart-note { color: var(--muted); font-size: 0.875rem; margin-block: 0.5rem; }
.chart-legend { display: flex; flex-wrap: wrap; gap: 0.25rem 1rem; }
.key { display: inline-block; width: 10px; height: 10px; margin-right: 6px; vertical-align: -1px; }
.key-dev { background: var(--s1); border-radius: 50%; }
.key-held { background: var(--s2); border-radius: 2px; transform: rotate(45deg); }
.chart-scroll {
  overflow-x: auto; background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius);
  padding: 0.75rem;
}
.chart-svg { display: block; width: 100%; min-width: 640px; height: auto; }
.chart-svg text { fill: var(--muted); font-size: 14px; font-family: var(--font-body); }
.chart-svg .lab { fill: var(--fg); }
/* The dot plot under 640px (docs/design.md, Layout): its narrow layout, so its marks fit a phone's screen (issue 1434). A
   run's name sits on the axis's grid lines, so a halo of the box's colour keeps it clear of them. */
.chart-dots-narrow { display: none; }
.chart-svg.dots-narrow { min-width: ${minPx(DOTS.narrow.W)}px; }
.chart-svg .dot-run { stroke: var(--surface); stroke-width: 4px; stroke-linejoin: round; paint-order: stroke; }
@media (max-width: 639px) {
  .chart-dots-wide { display: none; }
  .chart-dots-narrow { display: block; }
}
/* The heatmap's Precision/Recall switch: two radio inputs and their labels, with no script. */
.chart-switch { position: absolute; opacity: 0; width: 1px; height: 1px; margin: 0; }
.chart-switch + label {
  display: inline-block; margin: 0 0.25rem 0.5rem 0; padding: 0.2rem 0.75rem; border: 1px solid var(--line);
  border-radius: 999px; background: var(--surface); color: var(--fg); font-size: 0.875rem; cursor: pointer;
}
.chart-switch:checked + label { background: var(--fg); color: var(--bg); border-color: var(--fg); }
.chart-switch:focus-visible + label { outline: 2px solid var(--accent); outline-offset: 2px; }
.chart-recall { display: none; }
#rules-recall:checked ~ .chart-recall { display: block; }
#rules-recall:checked ~ .chart-precision { display: none; }
`;
}

/**
 * Whether an EMAIL match in `text` is someone's address: not at a reserved example domain, and not git's SSH login
 * (`git@github.com:owner/repo`, `ssh://git@github.com/…`).
 */
function isAddress(match, text) {
  const [whole, user, domain] = match;
  if (RESERVED_DOMAIN.test(domain)) return false;
  const after = text[match.index + whole.length];
  const sshUrl = text.slice(0, match.index).endsWith("://");
  return !(user === GIT_SSH_USER && (after === ":" || sshUrl));
}

/**
 * Each problem in the built site: its page, what it holds and the line, never the value. Each line is read as written,
 * decoded, and unmarked, so an address or a path spelt with character references (`&#64;`, `&commat;`), `%40`, JSON's
 * backslash-u escape, or split by an inline tag (`a@<em>b</em>.com`) is found too.
 */
function problems(out) {
  const found = [];
  for (const name of readdirSync(out).sort()) {
    const lines = readFileSync(join(out, name), "utf8").split("\n");
    lines.forEach((line, i) => {
      const copies = [line, decoded(line), unmarked(line)];
      if (copies.some((text) => text.search(LOCAL_PATH) >= 0))
        found.push(`${name} holds a machine-local path (line ${i + 1})`);
      if (copies.some((text) => [...text.matchAll(EMAIL)].some((m) => isAddress(m, text))))
        found.push(`${name} holds an email address (line ${i + 1})`);
    });
  }
  return found;
}

function main() {
  const { root, out } = parseArgs(process.argv.slice(2));
  for (const source of [...PAGES.map((p) => p.source), TOKENS]) {
    if (!existsSync(join(root, source))) fail(`The site can't build: ${source} is missing`);
  }
  if (existsSync(out) && readdirSync(out).length > 0)
    fail(`The site can't build: ${out} isn't empty`);
  // Every page is built before anything is written, so a build that fails writes nothing.
  const files = new Map([
    ["style.css", style(readFileSync(join(root, TOKENS), "utf8"))],
    [MAP.page, mapPage(readFileSync(join(root, MAP.source), "utf8"))],
  ]);
  for (const report of REPORTS) {
    const body = withCharts(
      render(readFileSync(join(root, report.source), "utf8"), report.source),
      root,
      report,
    );
    const footer = `Rendered from <a href="${BLOB}/${report.source}">${report.source}</a> in the <a href="${REPO}">Warden repository</a>.`;
    files.set(
      report.page,
      page({ title: `${report.title} · Warden`, current: report.page, body, footer }),
    );
  }
  const list = PAGES.map(
    (p) => `<li><a href="${p.page}">${escapeHtml(p.title)}</a>: ${escapeHtml(p.blurb)}</li>`,
  );
  const index = `<h1>Warden</h1>
<p>Warden is a security and compliance suite for teams that build software with AI coding agents. These pages are
published from its repository, each time one of them changes on <code>main</code>.</p>
<ul class="pages">
${list.join("\n")}
</ul>`;
  files.set(
    "index.html",
    page({
      title: "Warden",
      current: "",
      body: index,
      footer: `<a href="${REPO}">The Warden repository</a>.`,
    }),
  );

  mkdirSync(out, { recursive: true });
  for (const [name, text] of files) writeFileSync(join(out, name), text);

  const found = problems(out);
  if (found.length > 0) {
    for (const problem of found) console.error(`::error::The site can't publish: ${problem}`);
    rmSync(out, { recursive: true, force: true });
    process.exit(1);
  }
  for (const name of readdirSync(out).sort()) console.log(join(out, name));
}

main();
