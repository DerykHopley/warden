// The server tests' temp folders (#1636): `tempFolder` makes one, and `setup.ts`, which the vitest config runs before
// each test file, removes every one the file made once its tests are done, pass or fail. Before, each test app's
// stand-in dashboard and each eval test's results folder stayed in the temp directory, and runs filled its inodes.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The folders `tempFolder` made that aren't removed yet. */
const made: string[] = [];

/** A new, empty folder in the temp directory, named `prefix` and six random characters, removed after its test file. */
export function tempFolder(prefix: string): string {
  const folder = mkdtempSync(join(tmpdir(), prefix));
  made.push(folder);
  return folder;
}

/** Removes every folder `tempFolder` made, with what's in it; one already gone is passed over. */
export function removeTempFolders(): void {
  for (const folder of made.splice(0)) rmSync(folder, { recursive: true, force: true });
}
