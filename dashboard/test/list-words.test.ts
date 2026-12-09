// A list of words in a sentence, as What Warden checked and the first day's conversation both say one.
import { describe, expect, it } from "vitest";
import { listed } from "../src/list-words.ts";

describe("listed", () => {
  it.each<[string[], string]>([
    [[], ""],
    [["Guard"], "Guard"],
    [["Guard", "Vouch"], "Guard and Vouch"],
    [["Guard", "Patch", "Vouch"], "Guard, Patch and Vouch"],
  ])("says %j as %j", (words, said) => {
    expect(listed(words)).toBe(said);
  });
});
