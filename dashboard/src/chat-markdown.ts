// Warden's answer read as a safe subset of Markdown (#1213, spec #1072; docs/design.md's Chat message row): paragraphs,
// one level of bullet and numbered lists, bold, code spans, and links whose address is an absolute http: or https: URL,
// as a Markdown link or a bare address. Anything else, raw HTML, headings, italics, fences, tables and images among it,
// stays text, as written. The reader returns plain data for `ChatAnswer` to build as React elements: nothing is ever set
// as HTML. It reads a whole text each time, so an answer read again as each piece streams in shows a token not yet
// closed (`**bold`, a backtick, `[label](https://nvd.nist.g`) as text until its close arrives, and while it still
// streams, a bare address running to the end of the text so far too. A fence's lines (``` or ~~~) are text, as written,
// none of them read as Markdown. A run of marks is read as the run it is (#1218): three or more asterisks (a masked
// secret's `********`) are text, and a code span opened by a run of backticks closes at the next run of the same length.
// Each scan for a closing `]` or `**` is remembered, so a text full of unclosed ones reads in linear time.

/** A run of text inside a block. */
export type Inline =
  | { kind: "text"; text: string }
  | { kind: "strong"; children: Inline[] }
  | { kind: "code"; text: string }
  | { kind: "link"; href: string; children: Inline[] };

/** A paragraph, or a list of items, each item a run of inlines. `start` is a numbered list's first number. */
export type Block =
  | { kind: "paragraph"; children: Inline[] }
  | { kind: "list"; ordered: false; items: Inline[][] }
  | { kind: "list"; ordered: true; start: number; items: Inline[][] };

/**
 * Whether `address` is an absolute http: or https: URL, `//` straight after its scheme: anything else is never made a
 * link. `https:/setup` or `https:evil.example` parse on their own, but as an `href` in the page they resolve against
 * the dashboard's own address, so they would link same-origin.
 */
export function isHttpAddress(address: string): boolean {
  if (!/^https?:\/\//i.test(address)) return false;
  try {
    const { protocol } = new URL(address);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

const BULLET = /^\s*[-*] (.*)$/;
const NUMBERED = /^\s*(\d{1,9})\. (.*)$/;
const BLANK = /^\s*$/;
/** A fence's opening line: 3 or more backticks or tildes, then its info, which for backticks holds none. */
const FENCE = /^\s*(`{3,}|~{3,})(.*)$/;

/** Whether `line` closes a fence opened with `mark`: a run of the same character, at least as long, alone on it. */
function closesFence(line: string, mark: string): boolean {
  const run = /^\s*(`{3,}|~{3,})\s*$/.exec(line)?.[1];
  return run !== undefined && run[0] === mark[0] && run.length >= mark.length;
}

/**
 * `text` as blocks. A blank line ends a paragraph, and a single line break inside one is kept. A line starting `- ` or
 * `* ` is a bullet item, `1. ` a numbered one; an indented item is an item of the same list (one level only), a blank
 * line between two items of the same kind keeps the list, an indented line after an item continues it (after a blank
 * line too, the blank line kept), and any other line ends it. A fence line (``` or ~~~) ends the block before it, and it
 * and every line up to its closing fence, or the end, are one paragraph of text, as written. While the answer is still
 * `streaming`, a bare address running to the end of the text stays text, as more of it may be on its way.
 */
export function chatMarkdown(text: string, streaming = false): Block[] {
  type Open =
    | { kind: "paragraph"; lines: string[] }
    | { kind: "list"; ordered: boolean; start: number; items: string[] }
    | { kind: "fence"; mark: string; lines: string[] };
  const blocks: Block[] = [];
  let open: Open | null = null;
  let blankSince = false;
  /** Closes the open block; `last` when it's the text's last, its end the end of the text. */
  const close = (last = false) => {
    if (open?.kind === "paragraph") {
      blocks.push({ kind: "paragraph", children: inlines(open.lines.join("\n"), false, last) });
    } else if (open?.kind === "list") {
      const items = open.items.map((item, i, all) =>
        inlines(item, false, last && i === all.length - 1),
      );
      blocks.push(
        open.ordered
          ? { kind: "list", ordered: true, start: open.start, items }
          : { kind: "list", ordered: false, items },
      );
    } else if (open?.kind === "fence") {
      blocks.push({ kind: "paragraph", children: [{ kind: "text", text: open.lines.join("\n") }] });
    }
    open = null;
  };

  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    if (open?.kind === "fence") {
      open.lines.push(line);
      if (closesFence(line, open.mark)) close();
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence !== null && !(fence[1]!.startsWith("`") && fence[2]!.includes("`"))) {
      close();
      open = { kind: "fence", mark: fence[1]!, lines: [line] };
      blankSince = false;
      continue;
    }
    if (BLANK.test(line)) {
      if (open?.kind === "paragraph") close();
      blankSince = true;
      continue;
    }
    const bullet = BULLET.exec(line);
    const numbered = bullet === null ? NUMBERED.exec(line) : null;
    if (bullet !== null || numbered !== null) {
      const ordered = numbered !== null;
      const item = bullet?.[1] ?? numbered![2]!;
      if (open?.kind === "list" && open.ordered === ordered) {
        open.items.push(item);
      } else {
        close();
        open = { kind: "list", ordered, start: ordered ? Number(numbered![1]) : 1, items: [item] };
      }
    } else if (open?.kind === "list" && /^\s/.test(line)) {
      open.items[open.items.length - 1] += `${blankSince ? "\n\n" : "\n"}${line.trim()}`;
    } else if (open?.kind === "paragraph") {
      open.lines.push(line);
    } else {
      close();
      open = { kind: "paragraph", lines: [line] };
    }
    blankSince = false;
  }
  close(streaming && !/\s$/.test(text));
  return blocks;
}

/** How long the run of `char` at `at` is. */
function runOf(text: string, at: number, char: string): number {
  let end = at;
  while (text[end] === char) end++;
  return end - at;
}

/** Not scanned from here yet. */
const UNKNOWN = -2;

/**
 * One text's scans for a closing `]` or `**`, each answer remembered by where its scan passed. A scan from a given
 * index always goes the same way, so a later scan reaching an index an earlier one passed has its answer already: each
 * index is scanned about once, and a text full of unclosed `[` or `**` reads in linear time, not quadratic. Each run of
 * backticks has its closing run found once, up front.
 */
class Scans {
  private readonly text: string;
  /** For each `[` a label scan passed: the index of its `]`, or -1 when it never closes. */
  private readonly labels: Int32Array;
  /** For each index a bold scan passed: the first `**` that is a bold mark, from there on, or -1. */
  private readonly bolds: Int32Array;
  /** For each run of backticks, at its first: the first of the next run of exactly its length, or -1. */
  private readonly spanCloses: Int32Array;

  constructor(text: string) {
    this.text = text;
    this.labels = new Int32Array(text.length).fill(UNKNOWN);
    this.bolds = new Int32Array(text.length).fill(UNKNOWN);
    this.spanCloses = new Int32Array(text.length).fill(-1);
    const runs: { at: number; length: number }[] = [];
    for (let i = text.indexOf("`"); i !== -1;) {
      const length = runOf(text, i, "`");
      runs.push({ at: i, length });
      i = text.indexOf("`", i + length);
    }
    const nextOfLength = new Map<number, number>();
    for (const { at, length } of runs.reverse()) {
      this.spanCloses[at] = nextOfLength.get(length) ?? -1;
      nextOfLength.set(length, at);
    }
  }

  /**
   * The code span the run of backticks at `at` opens: where its text starts and ends, and the index just past its
   * closing run, the next run of exactly the same length (CommonMark's rule); or null when it never meets one.
   */
  codeSpan(at: number): { from: number; to: number; end: number } | null {
    const run = runOf(this.text, at, "`");
    const close = this.text[at - 1] === "`" ? -1 : this.spanCloses[at]!;
    return close === -1 ? null : { from: at + run, to: close, end: close + run };
  }

  /** The index just past the backticks at `at`: past its code span when it opens one, else past the run. */
  pastBackticks(at: number): number {
    return this.codeSpan(at)?.end ?? at + runOf(this.text, at, "`");
  }

  /**
   * The index of the `]` that closes the label opened at `at`, brackets inside it matched, outside code spans, or -1.
   * Every `[` met on the way is matched too, so its own scan is never run.
   */
  labelClose(at: number): number {
    const { text, labels } = this;
    if (labels[at] === UNKNOWN) {
      const opened: number[] = [];
      let i = at;
      while (i < text.length) {
        const c = text[i];
        if (c === "`") {
          i = this.pastBackticks(i);
          continue;
        }
        if (c === "[") opened.push(i);
        if (c === "]" && opened.length > 0) {
          labels[opened.pop()!] = i;
          if (opened.length === 0) break;
        }
        i++;
      }
      for (const never of opened) labels[never] = -1;
    }
    return labels[at]!;
  }

  /**
   * The bold mark whose run of asterisks starts at `at`: whether it can open bold (no space after it) and close it (no
   * space before it); or null when it isn't one. A bold mark is a run of exactly two asterisks, not three or more (a
   * masked secret's `********`, a glob's `/***`), and not one with a space on both sides (`2 ** 3 ** 4`).
   */
  private boldMark(at: number): { opens: boolean; closes: boolean } | null {
    const { text } = this;
    if (runOf(text, at, "*") !== 2) return null;
    const opens = !/\s/.test(text[at + 2] ?? " ");
    const closes = !/\s/.test(text[at - 1] ?? " ");
    return opens || closes ? { opens, closes } : null;
  }

  /**
   * The index of the `**` that closes bold opened by the run of asterisks at `at`, outside any code span or whole link,
   * or -1. Bold opens at a bold mark that can open, and closes at the next bold mark when that mark can close: a `**`
   * closing bold pairs with the nearest open one before it, so when the next mark only opens (a space before it), the
   * bold at `at` has no partner and stays text. A link is skipped whole, as `inlines` reads it, so a `**` in its address
   * never closes the bold.
   */
  boldClose(at: number): number {
    if (this.boldMark(at)?.opens !== true) return -1;
    const close = this.nextBoldMark(at + 2);
    return close !== -1 && this.boldMark(close)!.closes ? close : -1;
  }

  /** The first bold mark at or after `from`, or -1. */
  private nextBoldMark(from: number): number {
    const { text, bolds } = this;
    const passed: number[] = [];
    let found = -1;
    let i = from;
    while (i < text.length - 1) {
      if (bolds[i] !== UNKNOWN) {
        found = bolds[i]!;
        break;
      }
      passed.push(i);
      const c = text[i];
      if (c === "`") {
        i = this.pastBackticks(i);
      } else if (c === "[") {
        const label = this.labelClose(i);
        i = label !== -1 && text[label + 1] === "(" ? destination(text, label + 2).end : i + 1;
      } else if (c === "*") {
        if (this.boldMark(i) !== null) {
          found = i;
          break;
        }
        i += runOf(text, i, "*");
      } else {
        i++;
      }
    }
    for (const index of passed) bolds[index] = found;
    return found;
  }
}

/**
 * The address after a label's `](`, starting at `from`: its end (just past its `)`, brackets inside it matched) when it
 * closes before any space, else `closed: false` and where the run without a space ends.
 */
function destination(text: string, from: number): { closed: boolean; end: number } {
  const { found, at } = unopenedClose(text, from, "(", ")", (c) => /\s/.test(c));
  return found ? { closed: true, end: at + 1 } : { closed: false, end: at };
}

/**
 * From `from` in `text`, the first `close` that no `open` after `from` opens: `found` and its index, or, when a
 * character that `stops` the scan or the end of the text comes first, `found: false` and where the scan stopped.
 */
function unopenedClose(
  text: string,
  from: number,
  open: string,
  close: string,
  stops: (c: string) => boolean = () => false,
): { found: boolean; at: number } {
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    const c = text[i]!;
    if (stops(c)) return { found: false, at: i };
    if (c === open) depth++;
    if (c === close && depth-- === 0) return { found: true, at: i };
  }
  return { found: false, at: text.length };
}

/**
 * A bare address: http(s)://, then anything but a space, `<`, `>`, a quote, a backtick, `*` or a table cell's `|`.
 * Sticky: read at an index.
 */
const BARE = /https?:\/\/[^\s<>"'`*|]+/iy;
const TRAILING = ".,;:)!?";

/** How many times `char` is in `text`. */
function count(text: string, char: string): number {
  let n = 0;
  for (let i = text.indexOf(char); i !== -1; i = text.indexOf(char, i + 1)) n++;
  return n;
}

/**
 * The bare address at `at` in `text`, ended before a `]` that no `[` inside it opens and trailing punctuation that isn't
 * part of it left out, and how long its run is with that punctuation; or null. Its brackets are counted once, so a long
 * run of `)` after it reads in linear time.
 */
function bareAddress(text: string, at: number): { address: string; run: number } | null {
  BARE.lastIndex = at;
  let run = BARE.exec(text)?.[0];
  if (run === undefined) return null;
  run = run.slice(0, unopenedClose(run, 0, "[", "]").at);
  const opened = count(run, "(");
  let closed = count(run, ")");
  let end = run.length;
  while (end > 0 && TRAILING.includes(run[end - 1]!)) {
    if (run[end - 1] === ")") {
      if (opened >= closed) break;
      closed--;
    }
    end--;
  }
  const address = run.slice(0, end);
  return isHttpAddress(address) ? { address, run: run.length } : null;
}

/**
 * `text`'s inline runs. Inside a link's label (`inLink`), nothing is a link: a label's link or address is text. When
 * `streamingTail`, `text` runs to the end of an answer still streaming, so a bare address running to its end stays text.
 */
function inlines(text: string, inLink = false, streamingTail = false): Inline[] {
  const scans = new Scans(text);
  const out: Inline[] = [];
  let plain = "";
  const push = (inline: Inline) => {
    if (plain !== "") out.push({ kind: "text", text: plain });
    plain = "";
    out.push(inline);
  };
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === "`") {
      const span = scans.codeSpan(i);
      if (span === null) {
        const run = runOf(text, i, "`");
        plain += text.slice(i, i + run);
        i += run;
      } else {
        push({ kind: "code", text: text.slice(span.from, span.to) });
        i = span.end;
      }
      continue;
    }
    if (c === "*") {
      const end = scans.boldClose(i);
      if (end === -1) {
        const run = runOf(text, i, "*");
        plain += text.slice(i, i + run);
        i += run;
      } else {
        push({ kind: "strong", children: inlines(text.slice(i + 2, end), inLink) });
        i = end + 2;
      }
      continue;
    }
    if (c === "[" || (c === "!" && text[i + 1] === "[")) {
      const image = c === "!";
      const open = image ? i + 1 : i;
      const label = scans.labelClose(open);
      if (label !== -1 && text[label + 1] === "(") {
        const { closed, end } = destination(text, label + 2);
        const address = text.slice(label + 2, end - 1);
        if (closed && !image && !inLink && isHttpAddress(address)) {
          push({
            kind: "link",
            href: address,
            children: inlines(text.slice(open + 1, label), true),
          });
        } else {
          // Not a link (an image, another scheme, a link in a label, or an address not closed yet): all of it as text,
          // so no part of it becomes a link either.
          plain += text.slice(i, end);
        }
        i = end;
        continue;
      }
      plain += text.slice(i, open + 1);
      i = open + 1;
      continue;
    }
    if (!inLink && (c === "h" || c === "H") && !/[\p{L}\p{N}]/u.test(text[i - 1] ?? "")) {
      const bare = bareAddress(text, i);
      if (bare !== null && streamingTail && i + bare.run === text.length) {
        // Mid-stream, an address at the end of the text so far may be cut off mid-host: text until more arrives.
        plain += text.slice(i);
        i = text.length;
        continue;
      }
      if (bare !== null) {
        const { address } = bare;
        push({ kind: "link", href: address, children: [{ kind: "text", text: address }] });
        i += address.length;
        continue;
      }
    }
    plain += c;
    i++;
  }
  if (plain !== "") out.push({ kind: "text", text: plain });
  return out;
}
