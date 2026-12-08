// The GitHub Pages site (#1356): an index, the architecture map as it is, and the Judge's and Ask Warden's eval reports
// rendered from their Markdown, so the pages stay current with no second copy in the repo. The site is public, so the
// build checks every file it wrote and fails, naming the page, on a machine-local path or an email address; it never
// prints the value. A missing source fails it too, naming the file, and nothing is written.
//
// Usage: node scripts/build-pages.mjs [--root <repo root>] <out dir>
// The out dir must not exist yet, or be empty. The Pages workflow (.github/workflows/pages.yml) uploads it.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  copyFileSync,
} from "node:fs";
import { dirname, join, posix } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { Marked } from "marked";

const REPO = "https://github.com/DerykHopley/warden";
const BLOB = `${REPO}/blob/main`;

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
  },
  {
    source: "docs/eval/chat-report.md",
    page: "ask-warden-eval.html",
    title: "Ask Warden's eval",
    blurb:
      "how Ask Warden's answers are checked on labelled questions, one call against the agent.",
  },
];
const PAGES = [MAP, ...REPORTS];

/** A machine-local path: a home folder (Linux, Fedora Atomic, macOS, Windows), a temp folder, a scratchpad. */
const LOCAL_PATH =
  /(?<![\w.~-])(?:\/home\/[^/\s"'<>]+|\/var\/home\/|\/Users\/[^/\s"'<>]+|\/tmp\/|\/private\/var\/folders\/|[A-Za-z]:\\Users\\)|\/scratchpad\//g;
const EMAIL = /(?<![\w.%+-])[A-Za-z0-9._%+-]+@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})(?![\w-])/g;
/** Domains reserved for examples (RFC 2606, RFC 6761): an address at one is no one's. */
const RESERVED_DOMAIN = /(?:^|\.)(?:example\.(?:com|net|org)|example|test|invalid|localhost)$/i;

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

/** A heading's anchor as GitHub writes it: lower case, punctuation dropped, each space a hyphen. */
const slug = (text) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "")
    .replace(/ /g, "-");

/**
 * Where a link in `source` should point on the site: a page the site publishes, or the file on GitHub, so a relative
 * link to a repo file outside the site never 404s. Absolute links and in-page anchors are kept.
 */
function siteHref(href, source) {
  if (
    /^[a-z][a-z0-9+.-]*:/i.test(href) ||
    href.startsWith("#") ||
    href.startsWith("//") ||
    href === ""
  )
    return href;
  const [, path, rest] = /^([^?#]*)(.*)$/.exec(href);
  const target = path.startsWith("/")
    ? path.slice(1)
    : posix.normalize(posix.join(posix.dirname(source), path));
  if (target.startsWith("../")) return href;
  const page = PAGES.find((p) => p.source === target);
  return page ? `${page.page}${rest}` : `${BLOB}/${target}${rest}`;
}

function render(markdown, source) {
  const anchors = new Map();
  const marked = new Marked({
    gfm: true,
    walkTokens(token) {
      if (token.type === "link" || token.type === "image")
        token.href = siteHref(token.href, source);
    },
    renderer: {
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

const STYLE = `:root {
  color-scheme: light dark;
  --text: light-dark(#1f2328, #e6edf3);
  --muted: light-dark(#59636e, #9198a1);
  --bg: light-dark(#ffffff, #0d1117);
  --subtle: light-dark(#f6f8fa, #151b23);
  --border: light-dark(#d1d9e0, #3d444d);
  --link: light-dark(#0969da, #4493f8);
  font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  line-height: 1.5;
  color: var(--text);
  background: var(--bg);
}
body { margin: 0; }
a { color: var(--link); }
.site-header {
  display: flex; flex-wrap: wrap; gap: 0.5rem 1.5rem; align-items: baseline;
  padding: 0.75rem 1.5rem; border-bottom: 1px solid var(--border); background: var(--subtle);
}
.site-name { font-weight: 600; color: var(--text); text-decoration: none; }
.site-header nav { display: flex; flex-wrap: wrap; gap: 0.25rem 1rem; }
.site-header nav a[aria-current="page"] { color: var(--text); font-weight: 600; text-decoration: none; }
main, footer { max-width: 72rem; margin: 0 auto; padding: 0 1.5rem; }
footer { margin-block: 3rem 2rem; color: var(--muted); font-size: 0.875rem; }
h1, h2 { border-bottom: 1px solid var(--border); padding-bottom: 0.3em; }
h1, h2, h3, h4 { margin-top: 1.5em; line-height: 1.25; }
table { display: block; max-width: 100%; overflow-x: auto; border-collapse: collapse; margin-block: 1rem; }
th, td { border: 1px solid var(--border); padding: 0.375rem 0.75rem; text-align: left; vertical-align: top; }
tr:nth-child(2n) td { background: var(--subtle); }
code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.875em; }
:not(pre) > code { background: var(--subtle); padding: 0.1em 0.3em; border-radius: 4px; }
pre { background: var(--subtle); padding: 1rem; overflow-x: auto; border-radius: 6px; }
.pages { padding-left: 1.25rem; }
.pages li { margin-block: 0.5rem; }
`;

/** Each problem in the built site: its page, what it holds and the line, never the value. */
function problems(out) {
  const found = [];
  for (const name of readdirSync(out).sort()) {
    const text = readFileSync(join(out, name), "utf8");
    const lineOf = (index) => text.slice(0, index).split("\n").length;
    for (const m of text.matchAll(LOCAL_PATH))
      found.push(`${name} holds a machine-local path (line ${lineOf(m.index)})`);
    for (const m of text.matchAll(EMAIL)) {
      if (!RESERVED_DOMAIN.test(m[1]))
        found.push(`${name} holds an email address (line ${lineOf(m.index)})`);
    }
  }
  return found;
}

function main() {
  const { root, out } = parseArgs(process.argv.slice(2));
  for (const { source } of PAGES) {
    if (!existsSync(join(root, source))) fail(`The site can't build: ${source} is missing`);
  }
  if (existsSync(out) && readdirSync(out).length > 0)
    fail(`The site can't build: ${out} isn't empty`);

  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "style.css"), STYLE);
  copyFileSync(join(root, MAP.source), join(out, MAP.page));
  for (const report of REPORTS) {
    const body = render(readFileSync(join(root, report.source), "utf8"), report.source);
    const footer = `Rendered from <a href="${BLOB}/${report.source}">${report.source}</a> in the <a href="${REPO}">Warden repository</a>.`;
    writeFileSync(
      join(out, report.page),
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
  writeFileSync(
    join(out, "index.html"),
    page({
      title: "Warden",
      current: "",
      body: index,
      footer: `<a href="${REPO}">The Warden repository</a>.`,
    }),
  );

  const found = problems(out);
  if (found.length > 0) {
    for (const problem of found) console.error(`::error::The site can't publish: ${problem}`);
    rmSync(out, { recursive: true, force: true });
    process.exit(1);
  }
  for (const name of readdirSync(out).sort()) console.log(join(out, name));
}

main();
