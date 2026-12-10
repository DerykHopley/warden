// @vitest-environment node
// The signed-out overview's cards follow docs/data.md's "What leaves the machine" (spec #845, story 1), both ways: each
// service a card names is a bullet there, and each bullet there is a card's, says "none", or is on this file's short
// list of bullets with no card yet. A new bullet fails here until a card or that list takes it.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { INSTALL_CARDS, type InstallCard } from "../src/install-cards.ts";

const data = readFileSync(fileURLToPath(new URL("../../docs/data.md", import.meta.url)), "utf8");

/** The "What leaves the machine" section, up to the next heading of its level. */
const leaves = /^## What leaves the machine\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(data)?.[1] ?? "";

/** The section's top-level bullets, by their bold title, each with its text after the title. */
function bullets(section: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const [, title, text] of section.matchAll(/^- \*\*(.+?):\*\*(.*)$/gm)) {
    found.set(title!, text!.trim());
  }
  return found;
}

/** A card's Leaves for, all its lines (the Agent hook's are four, #1536) as one text. */
const leavesWords = (card: InstallCard) => card.leavesLines.join(" ");

/** Bullets with no card yet, each with its reason; each is a bullet in the section. */
const NO_CARD: Record<string, string> = {
  "Guard Local": "the spec's decision 7: its card is a follow-up once spec #562 lands",
  "Ask Warden's chat eval (developer runs only, #1082)":
    "a developer's eval run on seeded data, never the server, so nothing to install",
  "The Judge's eval (developer runs only, #556)":
    "a developer's eval run on the committed public cases, never the server, so nothing to install",
  "GitHub Pages (built, #1356)":
    "the project's public site of committed docs, published by its workflow, never a Team's data, so nothing to install",
};

/** The bullets no card names, that don't say "none", and aren't on the no-card list: each is a card still missing. */
function unnamed(section: string, cards: readonly InstallCard[]): string[] {
  const named = new Set(cards.flatMap((card) => card.leavesFor));
  return [...bullets(section)]
    .filter(([title, text]) => !named.has(title) && !/^none\b/.test(text) && !(title in NO_CARD))
    .map(([title]) => title);
}

describe("INSTALL_CARDS and docs/data.md's What leaves the machine", () => {
  it("reads the section's bullets", () => {
    expect([...bullets(leaves).keys()]).toEqual(expect.arrayContaining(["Clerk", "GitHub"]));
  });

  it.each(INSTALL_CARDS.map((card) => [card.name, card] as const))(
    "%s: each service it names is a bullet, and its Leaves for line names each one",
    (_name, card) => {
      expect(card.leavesFor.length).toBeGreaterThan(0);
      const titles = bullets(leaves);
      for (const service of card.leavesFor) {
        expect([...titles.keys()]).toContain(service);
        // A bullet for two services ("npm and PyPI") is named when the line names each of them.
        for (const part of service.split(" and ")) expect(leavesWords(card)).toContain(part);
      }
    },
  );

  it("leaves no bullet without a card, except one that says none or is on the no-card list", () => {
    expect(unnamed(leaves, INSTALL_CARDS)).toEqual([]);
  });

  // Guard Local's bullet came with spec #562's merge of main: the no-card list names no bullet the section lacks.
  it("names only bullets the section has on the no-card list", () => {
    expect(Object.keys(NO_CARD).filter((title) => !bullets(leaves).has(title))).toEqual([]);
  });

  // The hook card says how long Warden keeps an Agent event in any form, backups included, as "Retention and deletion"
  // does: the live database's limit alone would claim less than the doc.
  it("the Agent hook card's Leaves for line gives data.md's longest an Agent event lasts, in any form", () => {
    const days = /\*\*So an Agent event lasts at most (\d+) days in any form:\*\*/.exec(data)?.[1];
    expect(days).toBeDefined();
    const hook = INSTALL_CARDS.find((card) => card.name === "Agent hook")!;
    expect(leavesWords(hook)).toContain(`at most ${days} days in any form`);
  });

  it("fails a made-up extra bullet until a card or the no-card list takes it", () => {
    const extra = `${leaves}\n- **Example:** sends a person's name to example.com.\n`;
    expect(unnamed(extra, INSTALL_CARDS)).toEqual(["Example"]);
  });
});
