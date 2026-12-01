// Guard Local's releases as Warden reads them from the release repo (spec #562, #660), for the public download routes:
// published `guard-local-v<x.y.z>` releases only, never a draft, a pre-release or any other release in the repo (the
// app's own). It reads through the read-only App's installation token for the one installation it's given, never a
// person's, scoped to the release repo with contents read only. The token and the release list are each kept for a
// while (the token until shortly before GitHub expires it, the list for RELEASE_LOOKUP_KEPT_MS), so a burst of installs
// makes one lookup; a failed answer is never kept. A token GitHub answers 401 to, or an asset id it answers 404 to (the
// asset re-uploaded or removed), is dropped and read again, once. The token and the App's JWT are never logged,
// returned or put in an error, as in `github.ts`; the URL GitHub redirects a download to, which carries its own token,
// isn't either. Each failure carries a short code (`timeout`, `over_cap`, fetch's own) as its cause, for the log.
import { createPrivateKey } from "node:crypto";
import { z } from "zod";
import type { Config } from "../../config.ts";
import { failureCode, timedOut, type Fetch } from "../../http-call.ts";
import { kept } from "../../kept.ts";
import { signAppJwt } from "./app-jwt.ts";
import {
  API,
  apiHeaders,
  GitHubUnavailable,
  gitHubCall,
  installationToken,
  read,
} from "./github.ts";

/** How long GitHub may take to answer a call, or to send each chunk of a download, as `github.ts`'s calls. */
const CALL_TIMEOUT_MS = 10_000;
/** GitHub's largest page of releases. */
const PER_PAGE = 100;
/** The most pages of releases read (1,000, newest first): older ones aren't read. */
const MAX_PAGES = 10;

/** A Guard Local release's tag: `guard-local-v<major>.<minor>.<patch>`, with no pre-release part. */
export const GUARD_LOCAL_TAG = /^guard-local-v([0-9]+)\.([0-9]+)\.([0-9]+)$/;

/** The assets a release may serve: the archive of each target `guard-local-release.yml` builds, and SHA256SUMS. */
export const GUARD_LOCAL_ASSETS: ReadonlySet<string> = new Set([
  "guard-local-x86_64-unknown-linux-musl.tar.gz",
  "guard-local-aarch64-unknown-linux-musl.tar.gz",
  "guard-local-aarch64-apple-darwin.tar.gz",
  "guard-local-x86_64-apple-darwin.tar.gz",
  "SHA256SUMS",
]);

/** The largest asset served; a bigger one is refused as GitHub not answering. */
export const MAX_ASSET_BYTES = 50 * 1024 * 1024;

/** How long the release list (the newest release and each one's asset ids) is kept before GitHub is asked again. */
export const RELEASE_LOOKUP_KEPT_MS = 5 * 60_000;

/** How long before GitHub expires the installation token a new one is asked for. */
const TOKEN_RENEWED_BEFORE_MS = 5 * 60_000;

/** One asset's bytes as they come from GitHub, and their length when GitHub said it. */
export type GuardLocalAsset = { body: ReadableStream<Uint8Array>; length: number | undefined };

export interface GuardLocalReleases {
  /**
   * The asset `name` of the release tagged `tag`, streamed from GitHub; undefined for a tag or name outside
   * GUARD_LOCAL_TAG and GUARD_LOCAL_ASSETS (with no call), a tag with no published, non-pre-release release, or an
   * asset missing from it. Throws GitHubUnavailable (or GitHubInstallationUnreachable) when GitHub doesn't answer in
   * time, answers non-2xx, or lists or sends an asset over the cap. The stream errors when the download stalls or runs
   * past the cap after it began.
   */
  asset(tag: string, name: string): Promise<GuardLocalAsset | undefined>;
  /** The newest published `guard-local-v<x.y.z>` release's tag, by version, or undefined when there's none. */
  newest(): Promise<string | undefined>;
}

const Releases = z.array(
  z.object({
    tag_name: z.string(),
    draft: z.boolean(),
    prerelease: z.boolean(),
    assets: z.array(
      z.object({ id: z.number().int(), name: z.string(), size: z.number().int().nonnegative() }),
    ),
  }),
);

/** One asset in a release: its id, by which it's downloaded, and its size. */
type ListedAsset = { id: number; size: number };

/** Each published Guard Local release by tag: its assets by name. */
type ReleaseList = Map<string, Map<string, ListedAsset>>;

/** A failure's cause, carrying only `code`: a short reason safe to log, as `failureCode` reads it. */
const because = (code: string): ErrorOptions => ({
  cause: Object.assign(new Error(code), { code }),
});

/**
 * Two GUARD_LOCAL_TAG tags compared by their major, minor and patch numbers, each as a number (so `0.10.0` is after
 * `0.9.0`): negative, zero or positive, as `a` is before, the same as, or after `b`.
 */
function compareVersions(a: string, b: string): number {
  const parts = (tag: string) =>
    (GUARD_LOCAL_TAG.exec(tag) ?? []).slice(1).map((part) => BigInt(part));
  const [left, right] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) {
    const [x = 0n, y = 0n] = [left[i], right[i]];
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

/** `waiting`, with `download` aborted by a TimeoutError if it takes `ms`; fetch then rejects with that error. */
async function within<T>(waiting: Promise<T>, download: AbortController, ms: number): Promise<T> {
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

/**
 * `body` passed on chunk by chunk, GitHub given `ms` for each; past `max` bytes, or when a chunk doesn't come, it's
 * cancelled and the stream errors with the step's GitHubUnavailable. Its cause carries only a code: fetch's own error
 * may name the URL GitHub redirected to.
 */
function capped(
  body: ReadableStream<Uint8Array>,
  download: AbortController,
  { ms, max, step }: { ms: number; max: number; step: string },
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let total = 0;
  const fail = (out: ReadableStreamDefaultController<Uint8Array>, why: string, code: string) => {
    reader.cancel().catch(() => {});
    out.error(new GitHubUnavailable(step, undefined, `${step} ${why}`, because(code)));
  };
  return new ReadableStream<Uint8Array>({
    async pull(out) {
      let next: Awaited<ReturnType<typeof reader.read>>;
      try {
        next = await within(reader.read(), download, ms);
      } catch (error) {
        if (timedOut(error)) fail(out, `stalled for ${ms} ms`, "timeout");
        else fail(out, "was cut off", failureCode(error) ?? "cut_off");
        return;
      }
      if (next.done) {
        out.close();
        return;
      }
      total += next.value.byteLength;
      if (total > max) {
        fail(out, `ran past ${max} bytes`, "over_cap");
        return;
      }
      out.enqueue(next.value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

export function createGuardLocalReleases({
  clientId,
  privateKey,
  owner,
  name,
  installationId,
  fetch = globalThis.fetch,
  now = Date.now,
  timeoutMs = CALL_TIMEOUT_MS,
  maxAssetBytes = MAX_ASSET_BYTES,
}: {
  /** The read-only App's client id: its JWT's issuer. */
  clientId: string;
  /** The read-only App's private key as GitHub downloads it, a PKCS#1 PEM. */
  privateKey: string;
  /** The release repo's owner and name. */
  owner: string;
  name: string;
  /** The read-only App's installation on the release repo. */
  installationId: number;
  fetch?: Fetch;
  /** The caches' clock, in milliseconds: a test moves it. */
  now?: () => number;
  timeoutMs?: number;
  maxAssetBytes?: number;
}): GuardLocalReleases {
  const key = createPrivateKey(privateKey);
  const call = gitHubCall(fetch, timeoutMs);
  const repoUrl = `${API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;

  /** A token for the release repo alone, contents read only, kept until shortly before GitHub expires it. */
  const token = kept(async () => {
    const granted = await installationToken(call, () => signAppJwt(clientId, key), installationId, {
      repositories: [name],
      permissions: { contents: "read" },
    });
    const expiresAt = Date.parse(granted.expires_at ?? "");
    if (Number.isNaN(expiresAt)) {
      const step = `GitHub's installation token for installation ${installationId}`;
      throw new GitHubUnavailable(step, undefined, `${step} answered with no expiry time`);
    }
    return { value: granted.token, until: expiresAt - TOKEN_RENEWED_BEFORE_MS };
  }, now);

  /**
   * What `use` answers with the kept token. When GitHub answers it 401 (revoked, or expired early), it's dropped and
   * `use` runs once more with a new one; a second 401 stands.
   */
  async function withToken<T>(use: (bearer: string) => Promise<T>): Promise<T> {
    const bearer = await token.get();
    try {
      return await use(bearer);
    } catch (error) {
      if (!(error instanceof GitHubUnavailable && error.status === 401)) throw error;
      token.drop(bearer);
      return use(await token.get());
    }
  }

  /** Every published Guard Local release, newest first as GitHub lists them, kept for RELEASE_LOOKUP_KEPT_MS. */
  const releases = kept(async () => {
    const started = now();
    const step = `GitHub's list of ${owner}/${name}'s releases`;
    const list = await withToken(async (bearer) => {
      const published: ReleaseList = new Map();
      for (let page = 1; page <= MAX_PAGES; page++) {
        const answer = await call(step, `${repoUrl}/releases?per_page=${PER_PAGE}&page=${page}`, {
          headers: apiHeaders(bearer),
        });
        const items = read(Releases, step, answer);
        for (const release of items) {
          if (release.draft || release.prerelease || !GUARD_LOCAL_TAG.test(release.tag_name))
            continue;
          published.set(
            release.tag_name,
            new Map(release.assets.map(({ id, name: asset, size }) => [asset, { id, size }])),
          );
        }
        if (items.length < PER_PAGE) break;
      }
      return published;
    });
    return { value: list, until: started + RELEASE_LOOKUP_KEPT_MS };
  }, now);

  /** The listed asset's bytes from GitHub, as `asset` answers them; a non-2xx answer is GitHubUnavailable. */
  async function download(tag: string, asset: string, found: ListedAsset) {
    const step = `GitHub's download of ${tag}'s ${asset}`;
    const overCap = () =>
      new GitHubUnavailable(
        step,
        undefined,
        `${step} is over ${maxAssetBytes} bytes`,
        because("over_cap"),
      );
    if (found.size > maxAssetBytes) throw overCap();

    const aborter = new AbortController();
    const response = await withToken(async (bearer) => {
      let answer: Response;
      try {
        // GitHub answers the bytes, or a redirect to them that fetch follows; fetch drops the Authorization header
        // when the redirect leaves api.github.com. `identity` asks for the bytes as stored, so Content-Length is theirs.
        answer = await within(
          fetch(`${repoUrl}/releases/assets/${found.id}`, {
            headers: {
              ...apiHeaders(bearer),
              Accept: "application/octet-stream",
              "Accept-Encoding": "identity",
            },
            signal: aborter.signal,
          }),
          aborter,
          timeoutMs,
        );
      } catch (error) {
        // fetch's own error isn't kept, only its code: it may name the URL GitHub redirected to, which carries a token.
        const why = timedOut(error) ? `timed out after ${timeoutMs} ms` : "failed";
        throw new GitHubUnavailable(
          step,
          undefined,
          `${step} ${why}`,
          because(failureCode(error) ?? "failed"),
        );
      }
      if (!answer.ok) {
        await answer.body?.cancel().catch(() => {});
        throw new GitHubUnavailable(step, answer.status, `${step} answered HTTP ${answer.status}`);
      }
      return answer;
    });
    // A length GitHub gave for an encoded body is the encoded one's, not the bytes fetch hands on.
    const encoding = response.headers.get("Content-Encoding");
    const header =
      encoding === null || /^identity$/i.test(encoding)
        ? response.headers.get("Content-Length")
        : null;
    const length = header === null || !/^[0-9]+$/.test(header) ? undefined : Number(header);
    if (length !== undefined && length > maxAssetBytes) {
      await response.body?.cancel().catch(() => {});
      throw overCap();
    }
    const body = response.body ?? new ReadableStream<Uint8Array>({ start: (out) => out.close() });
    return { body: capped(body, aborter, { ms: timeoutMs, max: maxAssetBytes, step }), length };
  }

  return {
    async asset(tag, asset) {
      // The route checks these too; the reader keeps its own check so no caller can have it fetch a file the
      // release's assets don't name (another repo's asset id, a source archive) through the App's token.
      if (!GUARD_LOCAL_TAG.test(tag) || !GUARD_LOCAL_ASSETS.has(asset)) return undefined;
      const list = await releases.get();
      const found = list.get(tag)?.get(asset);
      if (found === undefined) return undefined;
      try {
        return await download(tag, asset, found);
      } catch (error) {
        if (!(error instanceof GitHubUnavailable && error.status === 404)) throw error;
        // The asset was re-uploaded (a new id) or removed since the list was read: the list is read again, once.
        releases.drop(list);
        const relisted = (await releases.get()).get(tag)?.get(asset);
        if (relisted === undefined) return undefined;
        // Still listed under the id GitHub just answered 404 to: GitHub disagrees with itself, so it stands as a 502.
        if (relisted.id === found.id) throw error;
        return download(tag, asset, relisted);
      }
    },

    async newest() {
      let newest: string | undefined;
      for (const tag of (await releases.get()).keys()) {
        if (newest === undefined || compareVersions(tag, newest) > 0) newest = tag;
      }
      return newest;
    },
  };
}

/**
 * The release reader as the start-up file wires it: through the read-only App on the release repo when both are set,
 * or undefined (the download routes answer 503) when either isn't.
 */
export function guardLocalReleasesFor(
  config: Pick<Config, "github" | "guardLocalRelease">,
  options: { fetch?: Fetch } = {},
): GuardLocalReleases | undefined {
  if (config.github === undefined || config.guardLocalRelease === undefined) return undefined;
  return createGuardLocalReleases({
    clientId: config.github.clientId,
    privateKey: config.github.privateKey,
    ...config.guardLocalRelease,
    ...options,
  });
}
