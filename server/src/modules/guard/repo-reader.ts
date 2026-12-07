// The port a Guard Scan reads a repo through (Guard spec, story 3). Tests fake it; slice 3b builds the GitHub one.
import type { GitHubRepo } from "./github.ts";

/** One of a repo's text files: its path relative to the repo, and its text. */
export type RepoFile = { path: string; text: string };

/**
 * One of a repo's files whose text the reader couldn't read (too large, binary, not UTF-8): what it holds now is
 * unknown, so the Findings in it stay as they are.
 */
export type UnreadFile = { path: string; unread: true };

/** One of a repo's files a tree read listed but didn't fetch (#1273): only its path is known. */
export type ListedFile = { path: string; listed: true };

/**
 * What cut a tree read short: GitHub truncated the tree, its answer ran past the bytes the reader takes, or it matched
 * more files than the read fetches.
 */
export type TreeLimit = "truncated" | "treeBytes" | "matchedFiles";

/** A repo whose tree is too large to read in part (#1273): the Scan skips it, as a repo too large for its tarball. */
export class TreeTooLarge extends Error {
  override name = "TreeTooLarge";
  readonly limit: TreeLimit;
  constructor(step: string, limit: TreeLimit) {
    super(
      limit === "truncated"
        ? `${step} came back truncated`
        : limit === "treeBytes"
          ? `${step} is larger than a read in part takes`
          : `${step} matches more files than a read in part fetches`,
    );
    this.limit = limit;
  }
}

export interface RepoReader {
  /**
   * The repo's files, one at a time, read through the installation the Team linked: each text file, and each file it
   * couldn't read as text. A repo with no commits yields nothing, as a repo with no files. Throws, before or during the
   * files, when the repo can't be read: a Scan reads a repo whole or not at all.
   */
  readRepo(installationId: number, repo: GitHubRepo): AsyncIterable<RepoFile | UnreadFile>;

  /**
   * The repo's default-branch tree, for a repo too large for `readRepo` (#1273): each of its files, one at a time, with
   * the text of each one `wanted` matches (or unread, as `readRepo` gives it), and the rest listed by path alone. A repo
   * with no commits yields nothing. Throws TreeTooLarge, before any file is read, for a tree too large to read in part;
   * otherwise as `readRepo` does. A reader without it (a fake that serves tarballs only) leaves such a repo skipped.
   */
  readTree?(
    installationId: number,
    repo: GitHubRepo,
    wanted: (path: string) => boolean,
  ): AsyncIterable<RepoFile | UnreadFile | ListedFile>;
}
