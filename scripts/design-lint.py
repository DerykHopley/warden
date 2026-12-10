#!/usr/bin/env python3
"""Flag colour values written outside a design token, so docs/design.md and the CSS stay the one source.
Usage: design-lint.py [path ...]   (default: src)
A colour (#hex, rgb(), hsl(), and in a stylesheet a named colour such as red) may appear only where a custom property is declared or set
(`--accent: #2563eb`, `el.style.setProperty('--slot', '#cfe3ff')`). Comments are ignored; in scripts,
only string literals are read. A line holding `design-lint: allow` is skipped (say why on that line). A colour function around a token
(`hsl(var(--border))`) passes. Tailwind palette classes (`text-amber-600`, `hover:bg-red-500/50`) count as colours;
theme classes (`bg-primary`) pass. Below a folder given to it, hidden folders, build output and installed packages
are not read; a file named on the command line always is.
Exit 1 when anything is flagged, or when a path given to it (or the default src) doesn't exist. Standard library only. Colours only: sizes and spacing are left to review.
Copied from the rig (~/development/rig) by project-kickoff; a kickoff upgrade compares it with the rig's.
"""
import pathlib, re, sys

CSS = {".css", ".scss", ".sass", ".less"}
SCRIPT = {".ts", ".tsx", ".js", ".jsx", ".mjs", ".vue", ".svelte", ".html"}
COLOUR = re.compile(r"#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b|\b(?:rgba?|hsla?|oklch|oklab|lab|lch|hwb)\([^)]*\)")
# A Tailwind colour utility with a palette colour: a colour outside the tokens, written as a class.
PALETTE = re.compile(r"(?<![\w-])(?:bg|text|border|ring|fill|stroke|from|via|to|outline|decoration|divide|placeholder|caret|accent|shadow)"
                     r"-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet"
                     r"|purple|fuchsia|pink|rose)-(?:50|[1-9]00|950)(?:/\d+)?(?![\w-])")
# The 148 CSS named colours (CSS Color 4). transparent, currentColor and the CSS-wide keywords (inherit, initial, unset)
# aren't in it, so they pass. Read in a stylesheet's declaration values only, as whole words: not in a selector
# (.red, a:not(.green) {), a token (var(--red)), a name (fade-white), a path (url(red.png)) or a function (tan()).
NAMED = re.compile(r"(?<![\w.#$@%/-])(?:aliceblue|antiquewhite|aqua|aquamarine|azure|beige|bisque|black|blanchedalmond|blue"
                   r"|blueviolet|brown|burlywood|cadetblue|chartreuse|chocolate|coral|cornflowerblue|cornsilk|crimson|cyan"
                   r"|darkblue|darkcyan|darkgoldenrod|darkgray|darkgreen|darkgrey|darkkhaki|darkmagenta|darkolivegreen"
                   r"|darkorange|darkorchid|darkred|darksalmon|darkseagreen|darkslateblue|darkslategray|darkslategrey"
                   r"|darkturquoise|darkviolet|deeppink|deepskyblue|dimgray|dimgrey|dodgerblue|firebrick|floralwhite"
                   r"|forestgreen|fuchsia|gainsboro|ghostwhite|gold|goldenrod|gray|green|greenyellow|grey|honeydew|hotpink"
                   r"|indianred|indigo|ivory|khaki|lavender|lavenderblush|lawngreen|lemonchiffon|lightblue|lightcoral"
                   r"|lightcyan|lightgoldenrodyellow|lightgray|lightgreen|lightgrey|lightpink|lightsalmon|lightseagreen"
                   r"|lightskyblue|lightslategray|lightslategrey|lightsteelblue|lightyellow|lime|limegreen|linen|magenta"
                   r"|maroon|mediumaquamarine|mediumblue|mediumorchid|mediumpurple|mediumseagreen|mediumslateblue"
                   r"|mediumspringgreen|mediumturquoise|mediumvioletred|midnightblue|mintcream|mistyrose|moccasin"
                   r"|navajowhite|navy|oldlace|olive|olivedrab|orange|orangered|orchid|palegoldenrod|palegreen"
                   r"|paleturquoise|palevioletred|papayawhip|peachpuff|peru|pink|plum|powderblue|purple|rebeccapurple|red"
                   r"|rosybrown|royalblue|saddlebrown|salmon|sandybrown|seagreen|seashell|sienna|silver|skyblue|slateblue"
                   r"|slategray|slategrey|snow|springgreen|steelblue|tan|teal|thistle|tomato|turquoise|violet|wheat|white"
                   r"|whitesmoke|yellow|yellowgreen)(?![\w.(-])", re.IGNORECASE)
# A declaration's value: ends at ; or }, so a selector (a:hover {) or a media query never counts as one.
DECLARATION = re.compile(r"(?<![\w-])[a-zA-Z][\w-]*\s*:([^;{}]*)(?=[;}])")
TOKEN = re.compile(r"--[\w-]+\s*:[^;{}]*|setProperty\(\s*['\"`]--[^)]*")
ALLOW = "design-lint: allow"
# Build output, tool state and installed packages: not the project's own code.
SKIP = {"node_modules", "dist", "build", "coverage", "playwright-report", "test-results", "site-packages"}


def split(text, script):
    """Return (code, strings): the text with comments blanked, and with everything but string contents blanked.
    Newlines are kept in both, so line numbers stay true."""
    code, strings, i, n = [], [], 0, len(text)
    quote = None
    while i < n:
        c = text[i]
        if quote:
            if c == "\\" and i + 1 < n:
                code.append(text[i:i + 2]); strings.append(text[i:i + 2]); i += 2; continue
            if c == quote or (c == "\n" and quote != "`"):  # ' and " end at a line's end: JSX text ("ntfy's") isn't a string
                quote = None
            code.append(c); strings.append(c if quote else " "); i += 1; continue
        if text.startswith("/*", i):
            end = text.find("*/", i + 2); end = n if end < 0 else end + 2
            blank = re.sub(r"[^\n]", " ", text[i:end]); code.append(blank); strings.append(blank); i = end; continue
        if script and text.startswith("//", i):
            end = text.find("\n", i); end = n if end < 0 else end
            blank = " " * (end - i); code.append(blank); strings.append(blank); i = end; continue
        if c in "'\"" or (script and c == "`"):
            quote = c
        code.append(c); strings.append("\n" if c == "\n" else " "); i += 1
    return "".join(code), "".join(strings)


def line_of(text, pos):
    """The 1-based line number of a position in the text."""
    return text.count("\n", 0, pos) + 1


def check(name, text):
    """Yield (line number, colour) for each colour outside a token."""
    script = pathlib.Path(name).suffix in SCRIPT
    code, strings = split(text, script)
    raw_lines = text.split("\n")
    token_lines = set()  # every line a token declaration spans, so a value over several lines counts whole
    for m in TOKEN.finditer(code):
        first = line_of(code, m.start())
        token_lines.update(range(first, first + m.group(0).count("\n") + 1))
    named = {}  # line number -> the named colours a stylesheet's declaration values hold on it
    if not script:
        for d in DECLARATION.finditer(code):
            for m in NAMED.finditer(code, d.start(1), d.end(1)):
                named.setdefault(line_of(code, m.start()), []).append(m.group(0))
    for number, line in enumerate((strings if script else code).split("\n"), 1):
        if ALLOW in raw_lines[number - 1] or number in token_lines:
            continue
        for m in COLOUR.finditer(line):
            if "var(--" not in m.group(0):  # hsl(var(--border)) wraps a token
                yield number, m.group(0)
        for m in PALETTE.finditer(line):
            yield number, m.group(0)
        for value in named.get(number, []):
            yield number, value


def message(value):
    if PALETTE.fullmatch(value):
        return f"{value} is a Tailwind palette class, not a design token; use a theme class from docs/design.md"
    return f"{value} is not a design token; use a var(--…) from docs/design.md"


def skipped(rel):
    """A folder the lint never reads, below the folder it was given: hidden ones (.astro, .git, .venv) and SKIP.
    Only the path below that folder counts, so a checkout under a hidden folder (.claude/worktrees/) is read whole."""
    return any(part in SKIP or part.startswith(".") for part in rel.parts[:-1])


def main(argv):
    roots = [pathlib.Path(a) for a in argv] or [pathlib.Path("src")]
    # A path that doesn't exist is an error: a typo or a moved folder would otherwise turn the check off while it reads green.
    missing = [r for r in roots if not r.exists()]
    for r in missing:
        print(f"{r}: no such file or folder", file=sys.stderr)
    if missing:
        return 1
    # A file named on the command line is always read; a folder's files are, bar the skipped folders below it.
    files = [p for r in roots for p in ([r] if r.is_file() else sorted(r.rglob("*")))
             if p.is_file() and p.suffix in CSS | SCRIPT and (r.is_file() or not skipped(p.relative_to(r)))]
    flagged = 0
    for path in files:
        for number, value in check(path.name, path.read_text(encoding="utf-8", errors="replace")):
            print(f"{path}:{number}: {message(value)}")
            flagged += 1
    print(f"{flagged} colour(s) outside tokens in {len(files)} file(s)", file=sys.stderr)
    return 1 if flagged else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
