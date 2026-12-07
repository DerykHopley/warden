// Warden's answer read as a safe subset of Markdown (#1213, spec #1072; docs/design.md's Chat message row): paragraphs,
// one level of bullet and numbered lists, bold, code spans, and links whose address is an absolute http: or https: URL,
// as a Markdown link or a bare address. Anything else, raw HTML, headings, italics, fences, tables and images among it,
// stays text, as written. The reader returns plain data for `ChatAnswer` to build as React elements: nothing is ever set
// as HTML. It reads a whole text each time, so an answer read again as each piece streams in shows a token not yet
// closed (`**bold`, a backtick, `[label](https://nvd.nist.g`) as text until its close arrives.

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

/** Whether `address` parses as an absolute http: or https: URL: anything else is never made a link. */
export function isHttpAddress(address: string): boolean {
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

/**
 * `text` as blocks. A blank line ends a paragraph, and a single line break inside one is kept. A line starting `- ` or
 * `* ` is a bullet item, `1. ` a numbered one; an indented item is an item of the same list (one level only), a blank
 * line between two items of the same kind keeps the list, an indented line after an item continues it, and any other
 * line ends it.
 */
export function chatMarkdown(text: string): Block[] {
  type Open =
    | { kind: "paragraph"; lines: string[] }
    | { kind: "list"; ordered: boolean; start: number; items: string[] };
  const blocks: Block[] = [];
  let open: Open | null = null;
  let blankSince = false;
  const close = () => {
    if (open?.kind === "paragraph") {
      blocks.push({ kind: "paragraph", children: inlines(open.lines.join("\n")) });
    } else if (open?.kind === "list") {
      const items = open.items.map((item) => inlines(item));
      blocks.push(
        open.ordered
          ? { kind: "list", ordered: true, start: open.start, items }
          : { kind: "list", ordered: false, items },
      );
    }
    open = null;
  };

  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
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
    } else if (open?.kind === "list" && !blankSince && /^\s/.test(line)) {
      open.items[open.items.length - 1] += `\n${line.trim()}`;
    } else if (open?.kind === "paragraph") {
      open.lines.push(line);
    } else {
      close();
      open = { kind: "paragraph", lines: [line] };
    }
    blankSince = false;
  }
  close();
  return blocks;
}

/** The index of the next single backtick (not one of a longer run) at or after `from`, or -1. */
function singleBacktick(text: string, from: number): number {
  for (let i = text.indexOf("`", from); i !== -1; i = text.indexOf("`", i + 1)) {
    if (text[i - 1] !== "`" && text[i + 1] !== "`") return i;
    while (text[i + 1] === "`") i++;
  }
  return -1;
}

/** How long the run of backticks at `at` is. */
function backtickRun(text: string, at: number): number {
  let end = at;
  while (text[end] === "`") end++;
  return end - at;
}

/** The index just past the code span starting at `at` (a single backtick), or -1 when it never closes. */
function codeSpanEnd(text: string, at: number): number {
  const end = singleBacktick(text, at + 1);
  return end === -1 ? -1 : end + 1;
}

/**
 * The index of the `**` that closes bold opened at `at`, outside any code span, or -1. Bold opens before a character
 * that isn't a space, and closes after one, so `2 ** 3 ** 4` stays text.
 */
function boldClose(text: string, at: number): number {
  if (/\s/.test(text[at + 2] ?? " ")) return -1;
  let i = at + 2;
  while (i < text.length - 1) {
    if (text[i] === "`") {
      const run = backtickRun(text, i);
      const end = run === 1 ? codeSpanEnd(text, i) : -1;
      i = end === -1 ? i + run : end;
    } else if (text.startsWith("**", i) && !/\s/.test(text[i - 1]!)) {
      return i > at + 2 ? i : -1;
    } else {
      i++;
    }
  }
  return -1;
}

/** The index of the `]` that closes the label opened at `at`, brackets inside it matched, outside code spans, or -1. */
function labelClose(text: string, at: number): number {
  let depth = 0;
  let i = at;
  while (i < text.length) {
    const c = text[i];
    if (c === "`") {
      const run = backtickRun(text, i);
      const end = run === 1 ? codeSpanEnd(text, i) : -1;
      i = end === -1 ? i + run : end;
      continue;
    }
    if (c === "[") depth++;
    if (c === "]" && --depth === 0) return i;
    i++;
  }
  return -1;
}

/**
 * The address after a label's `](`, starting at `from`: its end (just past its `)`, brackets inside it matched) when it
 * closes before any space, else `closed: false` and where the run without a space ends.
 */
function destination(text: string, from: number): { closed: boolean; end: number } {
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    const c = text[i]!;
    if (/\s/.test(c)) return { closed: false, end: i };
    if (c === "(") depth++;
    if (c === ")" && depth-- === 0) return { closed: true, end: i + 1 };
  }
  return { closed: false, end: text.length };
}

/** A bare address: http(s)://, then anything but a space, `<`, `>`, a quote, a backtick or `*`. */
const BARE = /^https?:\/\/[^\s<>"'`*]+/i;
const TRAILING = ".,;:)!?";

/** The bare address at the start of `text`, trailing punctuation that isn't part of it left out, or null. */
function bareAddress(text: string): string | null {
  let address = BARE.exec(text)?.[0];
  if (address === undefined) return null;
  while (address.length > 0 && TRAILING.includes(address.at(-1)!)) {
    if (address.endsWith(")")) {
      const opened = address.split("(").length - 1;
      const closed = address.split(")").length - 1;
      if (opened >= closed) break;
    }
    address = address.slice(0, -1);
  }
  return isHttpAddress(address) ? address : null;
}

/** `text`'s inline runs. Inside a link's label (`inLink`), nothing is a link: a label's link or address is text. */
function inlines(text: string, inLink = false): Inline[] {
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
      const run = backtickRun(text, i);
      const end = run === 1 ? codeSpanEnd(text, i) : -1;
      if (end === -1) {
        plain += text.slice(i, i + run);
        i += run;
      } else {
        push({ kind: "code", text: text.slice(i + 1, end - 1) });
        i = end;
      }
      continue;
    }
    if (text.startsWith("**", i)) {
      const end = boldClose(text, i);
      if (end === -1) {
        plain += "**";
        i += 2;
      } else {
        push({ kind: "strong", children: inlines(text.slice(i + 2, end), inLink) });
        i = end + 2;
      }
      continue;
    }
    if (c === "[" || (c === "!" && text[i + 1] === "[")) {
      const image = c === "!";
      const open = image ? i + 1 : i;
      const label = labelClose(text, open);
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
      const address = bareAddress(text.slice(i));
      if (address !== null) {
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
