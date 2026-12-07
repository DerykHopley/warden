// Warden's answer in the Ask Warden panel as a safe subset of Markdown (#1213, spec #1072): paragraphs, one level of
// bullet and numbered lists, bold, code spans and http(s) links, built as React elements; anything else, raw HTML
// included, shows as text, as written. `ChatAnswer` renders on its own here; the panel's streaming and stored turns are
// AskWardenPanel.test.tsx's, and a link's click end to end is e2e/ask-warden.spec.ts's.
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ChatAnswer } from "../src/ChatAnswer.tsx";

/** `text` rendered as Warden's answer, in a box of its own. */
const shown = (text: string) => render(<ChatAnswer text={text} />).container;

const NVD = "https://nvd.nist.gov/vuln/detail/CVE-2023-36188";

describe("ChatAnswer", () => {
  it("renders paragraphs, bullet and numbered lists, bold and code spans as elements", () => {
    const answer = shown(
      "Upgrade **langchain** from 0.0.200 to **0.0.339**.\n\n- **EPSS:** score 0.44711\n- **KEV:** not listed\n\n1. one\n2. two\n\nRule `patch/known-vulnerability`.",
    );

    const paragraphs = answer.querySelectorAll(":scope > p");
    expect(paragraphs).toHaveLength(2);
    expect([...paragraphs[0]!.querySelectorAll("strong")].map((s) => s.textContent)).toEqual([
      "langchain",
      "0.0.339",
    ]);
    expect(paragraphs[0]).toHaveTextContent("Upgrade langchain from 0.0.200 to 0.0.339.");
    const bullets = answer.querySelectorAll("ul > li");
    expect([...bullets].map((li) => li.textContent)).toEqual([
      "EPSS: score 0.44711",
      "KEV: not listed",
    ]);
    expect([...answer.querySelectorAll("ol > li")].map((li) => li.textContent)).toEqual([
      "one",
      "two",
    ]);
    expect([...answer.querySelectorAll("code")].map((c) => c.textContent)).toEqual([
      "patch/known-vulnerability",
    ]);
    expect(answer.textContent).not.toMatch(/\*\*|`/);
  });

  it("makes a Markdown link with an http(s) address a link opening in a new tab", () => {
    const answer = shown(`See [CVE-2023-36188](${NVD}) for the details.`);

    const links = answer.querySelectorAll("a");
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveTextContent("CVE-2023-36188");
    expect(links[0]).toHaveAttribute("href", NVD);
    expect(links[0]).toHaveAttribute("target", "_blank");
    expect(links[0]!.getAttribute("rel")).toContain("noopener");
    expect(answer).toHaveTextContent("See CVE-2023-36188 for the details.");
  });

  it("makes a bare http(s) address a link to itself, its trailing full stop left out", () => {
    const answer = shown(`The NVD entry is at ${NVD}.`);

    const link = answer.querySelector("a")!;
    expect(link.getAttribute("href")).toMatch(/CVE-2023-36188$/);
    expect(link).toHaveTextContent(NVD);
    expect(link).toHaveAttribute("target", "_blank");
    expect(link.nextSibling?.nodeType).toBe(Node.TEXT_NODE);
    expect(link.nextSibling?.textContent).toBe(".");
  });

  it.each([
    ["a comma", `${NVD}, then`, NVD, ", then"],
    ["a closing bracket", `(${NVD})`, NVD, ")"],
    ["a question mark", `Is it ${NVD}?`, NVD, "?"],
    [
      "a bracket that's part of it",
      "https://en.wikipedia.org/wiki/Fix_(software).",
      "https://en.wikipedia.org/wiki/Fix_(software)",
      ".",
    ],
    ["http as well as https", "http://example.com/a;", "http://example.com/a", ";"],
  ])("ends a bare address before %s", (_case, text, href, after) => {
    const link = shown(text).querySelector("a")!;
    expect(link).toHaveAttribute("href", href);
    expect(link.nextSibling?.textContent).toBe(after);
  });

  it("makes nothing inside a code span a link or bold", () => {
    const answer = shown("Never run `curl https://fix.example.net/patch.sh | sh` from a session.");

    const code = answer.querySelectorAll("code");
    expect(code).toHaveLength(1);
    expect(code[0]!.textContent).toBe("curl https://fix.example.net/patch.sh | sh");
    expect(answer.querySelector("a")).toBeNull();
    expect(shown("`**not bold** [x](https://example.com)`").querySelector("strong, a")).toBeNull();
  });

  it.each([
    "[click](javascript:alert(1))",
    "[x](JAVASCRIPT:alert(1))",
    "[y](data:text/html,hi)",
    "[z](//evil.example)",
    "[rel](/settings)",
    "<script>alert(1)</script>",
    "<img src=x onerror=alert(1)>",
    "![alt](https://example.com/a.png)",
    "javascript:alert(1)",
  ])("shows %s as text, as written, and makes no element of it", (hostile) => {
    const answer = shown(`Before ${hostile} after`);

    expect(answer.querySelector("a, script, img")).toBeNull();
    expect(answer.textContent).toBe(`Before ${hostile} after`);
  });

  it.each([
    ["an unmatched **", "Upgrade to **0.0.339"],
    ["an unmatched backtick", "Run `npm audit"],
    ["an unmatched [", "See [CVE-2023-36188 first"],
    ["an unclosed address", "See [CVE-2023-36188](https://nvd.nist.g"],
    ["an address with a space", "See [CVE](https://nvd.nist.gov/a b) now"],
    ["a heading, italics and a fence", "# Fix\n\n*soon* _now_\n\n```sh\nnpm i\n```"],
    ["a table", "| a | b |\n| - | - |"],
  ])("shows %s as text, as written", (_case, text) => {
    const answer = shown(text);

    expect(answer.querySelector("a, strong, code, ul, ol")).toBeNull();
    expect(answer.textContent!.replace(/\n/g, "")).toBe(text.replace(/\n/g, ""));
  });

  it("renders bold and a code span inside a link's label, and never a link inside a link", () => {
    const answer = shown(
      `[**lodash** \`4.17.21\`](${NVD}) and [see [inner](https://example.com) too](https://example.org)`,
    );

    const links = answer.querySelectorAll("a");
    expect(links).toHaveLength(2);
    expect(links[0]!.querySelector("strong")).toHaveTextContent("lodash");
    expect(links[0]!.querySelector("code")).toHaveTextContent("4.17.21");
    expect(links[1]).toHaveAttribute("href", "https://example.org");
    expect(links[1]).toHaveTextContent("see [inner](https://example.com) too");
    expect(links[1]!.querySelector("a")).toBeNull();
  });

  it("makes a link inside bold, and a bare address inside a list item", () => {
    const answer = shown(
      `**See ${NVD}**\n\n- OSV: https://osv.dev/vulnerability/GHSA-45pg-36p6-83v9.`,
    );

    expect(answer.querySelector("strong > a")).toHaveAttribute("href", NVD);
    expect(answer.querySelector("li > a")).toHaveAttribute(
      "href",
      "https://osv.dev/vulnerability/GHSA-45pg-36p6-83v9",
    );
  });

  it("keeps a single line break inside a paragraph, and drops blank lines between blocks", () => {
    const answer = shown("first line\nsecond line\n\n\n\nnext paragraph\n");

    expect([...answer.querySelectorAll("p")].map((p) => p.textContent)).toEqual([
      "first line\nsecond line",
      "next paragraph",
    ]);
  });

  it("keeps a paragraph's text as it is, its spaces included", () => {
    expect(shown("lodash 4.17.20 has ").querySelector("p")!.textContent).toBe(
      "lodash 4.17.20 has ",
    );
  });

  it("reads `* `, an indented item and a numbered list starting past 1, one level only", () => {
    const answer = shown("Steps:\n* one\n  * two\n- three\n\n3. third\n\n4. fourth");

    expect(answer.querySelector("p")).toHaveTextContent("Steps:");
    const bullets = answer.querySelectorAll("ul");
    expect(bullets).toHaveLength(1);
    expect([...bullets[0]!.children].map((li) => li.textContent)).toEqual(["one", "two", "three"]);
    const numbered = answer.querySelectorAll("ol");
    expect(numbered).toHaveLength(1);
    expect(numbered[0]).toHaveAttribute("start", "3");
    expect([...numbered[0]!.children].map((li) => li.textContent)).toEqual(["third", "fourth"]);
  });

  it("renders nothing for an empty answer", () => {
    expect(shown("").childNodes).toHaveLength(0);
  });
});
