// Lists of words as the dashboard says them in a sentence: one place, so every page joins a list the same way.

/** "Guard", "Guard and Vouch", "Guard, Patch and Vouch"; nothing for an empty list. */
export function listed(words: readonly string[]): string {
  if (words.length <= 1) return words.join("");
  return `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}
