// @vitest-environment node
// The line under the first-day path's steps (spec #1275, story 13, #1401) links README.md's "What Warden reads and
// keeps" on GitHub. Its fragment is GitHub's anchor for one of the README's headings, so renaming the heading fails
// here rather than leaving the link landing at the top of the README.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { README_DOCS_URL, README_KEEPS_URL } from "../src/install-cards.ts";

const readme = readFileSync(fileURLToPath(new URL("../../README.md", import.meta.url)), "utf8");

/** GitHub's anchor for a heading: lower case, punctuation but hyphens dropped, each space a hyphen. */
function anchorOf(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/ /g, "-");
}

/** Each heading's anchor in the README, at any level. */
const anchors = [...readme.matchAll(/^#{1,6} (.+)$/gm)].map(([, heading]) => anchorOf(heading!));

describe("README_KEEPS_URL and README.md's What Warden reads and keeps", () => {
  it("names a fragment that is one of the README's headings", () => {
    expect(anchors).toContain(new URL(README_KEEPS_URL).hash.slice(1));
  });

  // The landing footer's Docs link (#1522) lands on the README's Docs section the same way.
  it("names, in README_DOCS_URL, a fragment that is one of the README's headings", () => {
    expect(anchors).toContain(new URL(README_DOCS_URL).hash.slice(1));
  });

  it("anchors a heading as GitHub does", () => {
    expect(anchorOf("What Warden reads and keeps")).toBe("what-warden-reads-and-keeps");
    expect(anchorOf("Ask Warden's chat: the eval")).toBe("ask-wardens-chat-the-eval");
  });
});
