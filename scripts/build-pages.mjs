// The GitHub Pages site (#1356): an index, the architecture map as it is (bar a link back to the index), and the Judge's and Ask Warden's eval reports
// and the cohort's feedback (#1374) rendered from their Markdown, so the pages stay current with no second copy in the
// repo. The site is public, so a report's raw HTML is shown as text (bar its own <a id> anchors), a link or image to
// anything but http, https, mailto, an anchor or a relative path is shown as its text, and the build checks every file
// it wrote and fails, naming the page, on a machine-local path or an email address; it never prints the value. A
// missing source fails it too, naming the file, and nothing is written. Its stylesheet takes Warden's tokens from the
// dashboard's, light and dark.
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
  },
  {
    source: "docs/eval/chat-report.md",
    page: "ask-warden-eval.html",
    title: "Ask Warden's eval",
    blurb:
      "how Ask Warden's answers are checked on labelled questions, one call against the agent.",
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
 * A machine-local path: a home folder (Linux, Fedora Atomic, root's, macOS, Windows with either slash), a temp folder
 * (Linux's two, macOS's), a login's runtime folder, a scratchpad.
 */
const LOCAL_PATH =
  /(?<![\w.~-])(?:\/home\/[^/\s"'<>]+|\/var\/home\/|\/root\/|\/Users\/[^/\s"'<>]+|\/tmp\/|\/var\/tmp\/|(?:\/private)?\/var\/folders\/|\/run\/user\/\d+\/|[A-Za-z]:[\\/]Users[\\/])|\/scratchpad\//g;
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
        return safeHref(href) ? false : this.parser.parseInline(tokens);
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

body { margin: 0; background: var(--bg); color: var(--fg); font-family: var(--font-body); line-height: 1.5; }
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
 * Each problem in the built site: its page, what it holds and the line, never the value. Each line is read as written
 * and decoded, so an address or a path spelt with character references (`&#64;`, `&commat;`) or `%40` is found too.
 */
function problems(out) {
  const found = [];
  for (const name of readdirSync(out).sort()) {
    const lines = readFileSync(join(out, name), "utf8").split("\n");
    lines.forEach((line, i) => {
      const copies = [line, decoded(line)];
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
  const stylesheet = style(readFileSync(join(root, TOKENS), "utf8"));
  const map = mapPage(readFileSync(join(root, MAP.source), "utf8"));

  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "style.css"), stylesheet);
  writeFileSync(join(out, MAP.page), map);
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
