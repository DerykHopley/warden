// What the Judge eval's command-line scripts share (`eval:record`, `eval:score`, `eval:regressions`, `eval:replay`):
// whether a module is the script node started, a script's arguments without the `--` pnpm passes on, and a path's
// spellings (`eval:record`'s leak check), whether two paths name one file (`eval:report`'s input check and
// `eval:judge`'s results-file check), whether a relative path leaves its folder (the report CLIs' shown paths), and
// where the report CLIs write and how: a report and its chart data together, or neither.
import {
  existsSync,
  lstatSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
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

/** Links followed before giving up on a chain of dangling links, as the kernel gives up with ELOOP. */
const MAX_LINKS = 40;

/**
 * The file a write to `path` would land on, with every link resolved: the whole path's when it exists, the target of
 * a dangling link (followed on), or else its folder's, as far as that folder exists. `writeFileSync` follows a link,
 * so a link anywhere on the path, or the path itself as a link, lands on its target.
 */
export function writeTarget(path: string, links = 0): string {
  if (existsSync(path)) return realpathSync(path);
  let link = false;
  try {
    link = lstatSync(path).isSymbolicLink();
  } catch {
    // Nothing at the path: the write makes it, in its folder.
  }
  if (link && links < MAX_LINKS)
    return writeTarget(resolve(dirname(path), readlinkSync(path)), links + 1);
  const folder = dirname(path);
  return existsSync(folder) ? join(realpathSync(folder), basename(path)) : path;
}

/**
 * Writes each file's text at its path, every one or none (a report and its chart data, #1430): each is written to a
 * file of its own beside the file a write to its path lands on (`writeTarget`), and only once every one is written are
 * they renamed into place. A path that is a folder is refused first, naming it, as a rename onto it would fail partway.
 * Throws, with nothing changed, when any can't be written.
 */
export function writeTogether(files: readonly { path: string; text: string }[]): void {
  const targets = files.map(({ path }) => writeTarget(path));
  files.forEach(({ path }, i) => {
    if (existsSync(targets[i]!) && statSync(targets[i]!).isDirectory())
      throw new Error(`${path} is a folder, not a file`);
  });
  const temps: string[] = [];
  try {
    files.forEach(({ text }, i) => {
      const temp = `${targets[i]}.${process.pid}.tmp`;
      writeFileSync(temp, text, { flag: "wx" });
      temps.push(temp);
    });
  } catch (error) {
    for (const temp of temps) rmSync(temp, { force: true });
    throw error;
  }
  temps.forEach((temp, i) => renameSync(temp, targets[i]!));
}
