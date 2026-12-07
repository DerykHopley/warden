// The RepoReader a Guard Scan reads a repo through on GitHub (Guard spec, stories 3, 4 and 15). For each repo, the App
// gets an installation token scoped to that one repo with contents read only, downloads the repo's default-branch
// tarball with it, and yields its text files one at a time through the tar reader; a repo with no commits, whose
// tarball answers 404 and whose commits answer 409, yields none. Nothing touches disk. The token is
// dropped after the repo; it, the App's JWT and the download URL GitHub redirects to (which carries its own token) are
// never logged, stored or put in an error. It needs the App's client id and private key, never its client secret.
// For a repo too large for its tarball, `readTree` gets a second token with the same scope (that one repo, contents
// read only), makes one recursive call to the Git trees API for the default branch, then fetches by SHA the blobs of
// the files it's asked for (#1273), each answer's bytes capped; that token is never put in an error either.
import { createPrivateKey } from "node:crypto";
import { z } from "zod";
import {
  BodyTooLarge,
  CallFailed,
  callJson,
  timedOut,
  type Answer,
  type Fetch,
} from "../../http-call.ts";
import type { Logger } from "../../log.ts";
import { signAppJwt } from "./app-jwt.ts";
import { GitHubInstallationUnreachable, GitHubUnavailable, type GitHubRepo } from "./github.ts";
import { TreeTooLarge, type RepoReader } from "./repo-reader.ts";
import { ARCHIVE_LIMITS, fileText, newArchiveCounts, readTarball } from "./tarball.ts";

const API = "https://api.github.com";
/** The REST API version this reader was written against (GitHub's "API versions"), as `github.ts`'s. */
const API_VERSION = "2026-03-10";
/** How long the token call may take, its answer's body included. */
const CALL_TIMEOUT_MS = 10_000;
/**
 * How long GitHub may keep a repo's download waiting: for its answer, the redirect included, or for any one chunk of
 * its body. The time the Scan spends on the files between chunks doesn't count, so a big repo isn't cut off.
 */
const ARCHIVE_TIMEOUT_MS = 5 * 60_000;

/**
 * A repo's `html_url`: `https://github.com/<owner>/<repo>` and nothing more. GitHub's owner names are letters, digits
 * and hyphens, and an Enterprise Managed User's add an `_` before the enterprise's shortcode; repo names add `.`. The
 * lengths are looser than GitHub's: the check only keeps the tarball call's path to one repo.
 */
const REPO_URL = /^https:\/\/github\.com\/([A-Za-z0-9_-]{1,100})\/([A-Za-z0-9._-]{1,100})$/;

const InstallationToken = z.object({ token: z.string().min(1) });

/**
 * The most files a tree read fetches (#1273): a tree matching more is skipped before any blob, so a read in part
 * stays well inside an installation token's 5,000 requests an hour.
 */
export const MAX_TREE_FILES = 200;

/** The most of a tree's answer the reader takes: GitHub truncates a recursive one at 7 MB. Past it, the repo's skipped. */
const MAX_TREE_BYTES = 8 * 1024 * 1024;

/**
 * The most of a blob's answer the reader takes: a file at the tar reader's limit, in base64, with room for GitHub's
 * line breaks and the answer's other fields. Past it, the file is unread.
 */
const MAX_BLOB_BYTES = Math.ceil(ARCHIVE_LIMITS.fileBytes / 3) * 4 + 128 * 1024;

/** A Git object's SHA: SHA-1, or SHA-256 for a repo that uses it. */
const GitSha = z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/);

/** The fields of GitHub's Git trees answer the reader uses. Other fields, and other entry types, are let through. */
const GitTree = z.object({
  tree: z.array(
    z.object({
      path: z.string().min(1),
      mode: z.string(),
      type: z.string(),
      sha: GitSha,
      size: z.number().int().nonnegative().optional(),
    }),
  ),
  truncated: z.boolean(),
});

/** The fields of GitHub's Git blobs answer the reader uses: GitHub documents its content as always base64. */
const GitBlob = z.object({ content: z.string(), encoding: z.literal("base64") });

/** A symbolic link's mode in a Git tree: its blob holds the link's target, not a file. */
const SYMLINK_MODE = "120000";

const apiHeaders = (token: string) => ({
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": API_VERSION,
  Authorization: `Bearer ${token}`,
  "User-Agent": "Warden",
});

/** The REST API's URL for `path` under one repo, its owner and name encoded. */
const repoApiUrl = (owner: string, name: string, path: string) =>
  `${API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/${path}`;

/**
 * `waiting`, settled as it settles, with `download` aborted by a TimeoutError if it takes `ms`. fetch then rejects, or
 * errors its answer's body, with that error.
 */
async function awaitWithin<T>(waiting: Promise<T>, download: AbortController, ms: number) {
  const timer = setTimeout(
    () => download.abort(new DOMException(`no answer in ${ms} ms`, "TimeoutError")),
    ms,
  );
  try {
    return await waiting;
  } finally {
    clearTimeout(timer);
  }
}

/** The body's chunks, GitHub given `ms` to send each one. */
async function* chunksWithin(
  body: ReadableStream<Uint8Array>,
  download: AbortController,
  ms: number,
): AsyncGenerator<Uint8Array> {
  const iterator = body[Symbol.asyncIterator]();
  for (;;) {
    const next = await awaitWithin(iterator.next(), download, ms);
    if (next.done) return;
    yield next.value;
  }
}

function checkInstallationId(id: number) {
  if (!(Number.isSafeInteger(id) && id > 0)) {
    throw new RangeError(`${id} isn't an installation id (a positive integer)`);
  }
}

/** The repo's owner and name from its ref, or GitHubUnavailable for a ref that isn't a GitHub repo's URL. */
function ownerAndName(ref: string): [string, string] {
  const match = REPO_URL.exec(ref);
  const [, owner, name] = match ?? [];
  if (owner === undefined || name === undefined || name === "." || name === "..") {
    const step = "the repo's ref";
    throw new GitHubUnavailable(step, undefined, `${step} isn't https://github.com/<owner>/<repo>`);
  }
  return [owner, name];
}

export function createGitHubReader({
  clientId,
  privateKey,
  logger,
  fetch = globalThis.fetch,
  timeoutMs = CALL_TIMEOUT_MS,
  archiveTimeoutMs = ARCHIVE_TIMEOUT_MS,
}: {
  clientId: string;
  /** The App's private key as GitHub downloads it, a PKCS#1 PEM. */
  privateKey: string;
  logger: Logger;
  fetch?: Fetch;
  timeoutMs?: number;
  archiveTimeoutMs?: number;
}): RepoReader {
  const key = createPrivateKey(privateKey);

  /**
   * A token for this one repo, contents read only. Throws GitHubInstallationUnreachable on a 403 or 404, and on a 422,
   * GitHub's answer for a repo the installation no longer reaches.
   */
  async function repoToken(installationId: number, repo: GitHubRepo): Promise<string> {
    const step = `GitHub's installation token for installation ${installationId}`;
    let answer: Answer;
    try {
      answer = await callJson(fetch, {
        step,
        url: `${API}/app/installations/${installationId}/access_tokens`,
        init: {
          method: "POST",
          headers: { ...apiHeaders(signAppJwt(clientId, key)), "Content-Type": "application/json" },
          body: JSON.stringify({
            repository_ids: [repo.githubId],
            permissions: { contents: "read" },
          }),
        },
        timeoutMs,
      });
    } catch (error) {
      if (!(error instanceof CallFailed)) throw error;
      // fetch's own error, from before any token came, is kept as the cause.
      throw new GitHubUnavailable(step, error.status, error.message, { cause: error.cause });
    }
    if (answer.status === 403 || answer.status === 404 || answer.status === 422) {
      throw new GitHubInstallationUnreachable(installationId, answer.status);
    }
    // The answer's body isn't repeated: a 2xx one holds the token.
    if (!answer.ok) {
      throw new GitHubUnavailable(step, answer.status, `${step} answered HTTP ${answer.status}`);
    }
    const parsed = InstallationToken.safeParse(answer.body);
    if (!parsed.success) {
      throw new GitHubUnavailable(
        step,
        answer.status,
        `${step} answered HTTP ${answer.status} in a shape it doesn't document`,
      );
    }
    return parsed.data.token;
  }

  /**
   * Whether the repo has no commits, asked after its tarball answered 404: GitHub answers its commits 409 then, with a
   * JSON body. Any other answer, or none, is "not known to be empty", so the tarball's 404 stands.
   */
  async function hasNoCommits(owner: string, name: string, token: string): Promise<boolean> {
    try {
      const answer = await callJson(fetch, {
        step: "GitHub's commits check",
        url: repoApiUrl(owner, name, "commits?per_page=1"),
        init: { headers: apiHeaders(token) },
        timeoutMs,
      });
      return answer.status === 409 && answer.body !== undefined;
    } catch (error) {
      if (error instanceof CallFailed) return false;
      throw error;
    }
  }

  /**
   * A GET of `url` with the repo's token, as the named step, within `ms`, its body read up to `maxBytes`: undefined
   * past that. A call that fails or times out throws GitHubUnavailable without fetch's error, which may name the URL.
   */
  async function getJson(
    step: string,
    url: string,
    token: string,
    ms: number,
    maxBytes: number,
  ): Promise<Answer | undefined> {
    try {
      return await callJson(fetch, {
        step,
        url,
        init: { headers: apiHeaders(token) },
        timeoutMs: ms,
        maxBytes,
      });
    } catch (error) {
      if (error instanceof BodyTooLarge) return undefined;
      if (!(error instanceof CallFailed)) throw error;
      const why = timedOut(error.cause) ? `timed out after ${ms} ms` : "failed";
      throw new GitHubUnavailable(step, error.status, `${step} ${why}`);
    }
  }

  /** GitHubUnavailable for an answer that isn't the one the step documents: not 2xx, or not in its shape. */
  const unexpected = (step: string, answer: Answer) =>
    new GitHubUnavailable(
      step,
      answer.status,
      answer.ok
        ? `${step} answered HTTP ${answer.status} in a shape it doesn't document`
        : `${step} answered HTTP ${answer.status}`,
    );

  return {
    async *readTree(installationId, repo, wanted) {
      checkInstallationId(installationId);
      const [owner, name] = ownerAndName(repo.ref);
      const token = await repoToken(installationId, repo);

      // One recursive call: GitHub answers up to 100,000 entries (7 MB), and says `truncated` past that. HEAD names
      // the default branch, as the tarball's URL does.
      const treeStep = `GitHub's tree of ${repo.ref}`;
      const answer = await getJson(
        treeStep,
        repoApiUrl(owner, name, "git/trees/HEAD?recursive=1"),
        token,
        archiveTimeoutMs,
        MAX_TREE_BYTES,
      );
      if (answer === undefined) throw new TreeTooLarge(treeStep, "treeBytes");
      // A repo with no commits has no tree; only an empty one's commits answer 409. It's read as no files.
      if (
        (answer.status === 404 || answer.status === 409) &&
        (await hasNoCommits(owner, name, token))
      ) {
        logger.info("guard scan: repo empty", { repo: repo.ref });
        return;
      }
      const parsed = answer.ok ? GitTree.safeParse(answer.body) : undefined;
      if (!parsed?.success) throw unexpected(treeStep, answer);
      if (parsed.data.truncated) throw new TreeTooLarge(treeStep, "truncated");
      // Folders and submodules hold no file of their own: their files are listed in full.
      const files = parsed.data.tree.filter((entry) => entry.type === "blob");
      const matched = files.filter((entry) => wanted(entry.path)).length;
      if (matched > MAX_TREE_FILES) throw new TreeTooLarge(treeStep, "matchedFiles");

      const blobStep = `GitHub's blob of ${repo.ref}`;
      let fetched = 0;
      let unread = 0;
      for (const { path, mode, sha, size } of files) {
        if (!wanted(path)) {
          yield { path, listed: true };
          continue;
        }
        // A link's blob is its target, never followed; a file over the tar reader's limit isn't fetched.
        if (mode === SYMLINK_MODE || size === undefined || size > ARCHIVE_LIMITS.fileBytes) {
          unread += 1;
          yield { path, unread: true };
          continue;
        }
        const blob = await getJson(
          blobStep,
          repoApiUrl(owner, name, `git/blobs/${sha}`),
          token,
          timeoutMs,
          MAX_BLOB_BYTES,
        );
        fetched += 1;
        // An answer past its cap is a file past the limit, so it's unread, as is one larger than the tree said.
        let text: string | undefined;
        if (blob !== undefined) {
          const body = blob.ok ? GitBlob.safeParse(blob.body) : undefined;
          if (!body?.success) throw unexpected(blobStep, blob);
          const bytes = Buffer.from(body.data.content, "base64");
          text = bytes.length > ARCHIVE_LIMITS.fileBytes ? undefined : fileText(bytes);
        }
        if (text === undefined) {
          unread += 1;
          yield { path, unread: true };
          continue;
        }
        yield { path, text };
      }
      logger.info("guard scan: tree read", {
        repo: repo.ref,
        entries: files.length,
        matched,
        fetched,
        unread,
      });
    },

    async *readRepo(installationId, repo) {
      checkInstallationId(installationId);
      const [owner, name] = ownerAndName(repo.ref);
      const token = await repoToken(installationId, repo);

      const step = `GitHub's tarball of ${repo.ref}`;
      // GitHub answers with a redirect to a short-lived download URL, which fetch follows; one signal covers the
      // redirect and the body. It fires when GitHub keeps the download waiting too long, and once the read stops for
      // any reason (the archive's end, a limit, a bad archive, the Scan stopping), so the connection never lingers.
      // fetch's errors aren't kept: one on the redirect's leg may name that URL.
      const download = new AbortController();
      try {
        let response: Response;
        try {
          response = await awaitWithin(
            fetch(repoApiUrl(owner, name, "tarball"), {
              headers: apiHeaders(token),
              signal: download.signal,
            }),
            download,
            archiveTimeoutMs,
          );
        } catch (error) {
          const why = timedOut(error) ? `timed out after ${archiveTimeoutMs} ms` : "failed";
          throw new GitHubUnavailable(step, undefined, `${step} ${why}`);
        }
        // A repo with no commits has no archive, and its tarball answers 404 (GitHub documents it for the zip archive),
        // as a repo gone or out of reach does; only an empty one's commits answer 409. It's read as no files.
        if (response.status === 404 && (await hasNoCommits(owner, name, token))) {
          logger.info("guard scan: repo empty", { repo: repo.ref });
          return;
        }
        if (!response.ok || response.body === null) {
          throw new GitHubUnavailable(
            step,
            response.status,
            `${step} answered HTTP ${response.status}`,
          );
        }

        const counts = newArchiveCounts();
        yield* readTarball(chunksWithin(response.body, download, archiveTimeoutMs), {
          step,
          counts,
        });
        logger.info("guard scan: archive read", { repo: repo.ref, ...counts });
      } finally {
        download.abort();
      }
    },
  };
}
