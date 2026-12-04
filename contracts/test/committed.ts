import { readFileSync } from "node:fs";
import { expect } from "vitest";

/**
 * Fails, naming the `@warden/contracts` script that writes it, when the committed file at `file` differs from
 * `rendered`. `name` is the file's path inside `contracts/`.
 */
export function expectCommitted(file: URL, rendered: string, name: string, script: string): void {
  let committed = "";
  try {
    committed = readFileSync(file, "utf8");
  } catch {
    // A missing file reads as empty, so the message below names the script.
  }
  expect(
    committed,
    `${name} is out of date: run \`pnpm --filter @warden/contracts ${script}\``,
  ).toBe(rendered);
}
