// The main stylesheet's two token blocks: light under the top-level :root, dark under the prefers-color-scheme
// media query. Shared by the token tests, so each reads the blocks the same way.

/** The body of the first `:root { … }` at the top level, and of the one inside the dark media query. */
export function tokenBlocks(stylesheet: string) {
  const dark = /@media \(prefers-color-scheme: dark\)\s*{\s*:root\s*{([^}]*)}/.exec(
    stylesheet,
  )?.[1];
  const light = /^:root\s*{([^}]*)}/m.exec(stylesheet)?.[1];
  return { light: light ?? "", dark: dark ?? "" };
}

/** Each custom property declared in a block, with its value as written. */
export function tokenValues(block: string): Map<string, string> {
  return new Map(
    [...block.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1] ?? "", (m[2] ?? "").trim()]),
  );
}
