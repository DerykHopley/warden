// What the Judge eval's command-line scripts share (`eval:record`, `eval:score`, `eval:regressions`, `eval:replay`):
// whether a module is the script node started, a script's arguments without the `--` pnpm passes on, and a path's
// spellings (`eval:record`'s leak check), whether two paths name one file (`eval:report`'s input check and
// `eval:judge`'s results-file check), and whether a relative path leaves its folder (the report CLIs' shown paths).
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** Whether the module at `moduleUrl` (its `import.meta.url`) is the script node was started with, not an import. */
export const isMain = (moduleUrl: string) =>
  process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(moduleUrl);

/** A path's spellings: as given and, when it exists, its real path (links followed). */
export function spellings(path: string): string[] {
  let real = path;
  try {
    real = realpathSync(path);
  } catch {
    // a path that isn't on this machine
  }
  return [...new Set([path, real])];
}

/** Whether `a` and `b` name the same file on disk, however each is reached (a symlink, a hard link): the same device
 * and inode once links are followed. False when either can't be `stat`ed (a path that doesn't exist yet, a folder
 * that can't be entered). */
export function sameFile(a: string, b: string): boolean {
  try {
    const [one, other] = [statSync(a), statSync(b)];
    return one.dev === other.dev && one.ino === other.ino;
  } catch {
    return false;
  }
}

/**
 * Whether `relativePath` (a `relative` from a folder) leaves that folder (#1115): its first segment is `..`, or it's
 * absolute (another drive). A name that only starts with two dots (`..old.jsonl`) stays inside.
 */
export function leavesFolder(relativePath: string): boolean {
  return relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath);
}

/** A script's arguments (`process.argv.slice(2)`), without the `--` that `pnpm <script> --` passes on before them. */
export const cliArgs = (argv: readonly string[]) => (argv[0] === "--" ? argv.slice(1) : argv);

/** Where a report generator writes the chart data for the report at `report` (#1430): beside it, its `.md` swapped
 * for `.charts.json`. */
export const chartsFileFor = (report: string) => report.replace(/(?:\.md)?$/, ".charts.json");
