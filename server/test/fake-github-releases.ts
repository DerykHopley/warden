// A fake of the part of GitHub's REST API that Guard Local's release reader calls, as a `fetch`: the read-only App's
// installation token, the release repo's list of releases, and one asset's download. Each call is counted, the App's
// JWTs, the token request bodies and the download requests' headers are kept, and a case may make the next call of one
// kind fail, revoke the token, or re-upload or remove an asset.
import { randomUUID } from "node:crypto";
import type { Fetch } from "../src/http-call.ts";

/** A release as the fake holds it: its tag, its flags and its assets' bytes by name. */
export type FakeRelease = {
  tag: string;
  draft?: boolean;
  prerelease?: boolean;
  assets?: Record<string, string | Uint8Array | FakeAsset>;
};

/**
 * An asset whose answer differs from its bytes: `listedSize` is the size the release list gives, `contentLength` the
 * download's Content-Length header (none when null), `contentEncoding` its Content-Encoding header (none when unset).
 */
export type FakeAsset = {
  bytes: Uint8Array;
  listedSize?: number;
  contentLength?: number | null;
  contentEncoding?: string;
};

/** The repo and installation the fake answers for. */
export const RELEASE_REPO = { owner: "warden-owner", name: "warden", installationId: 4242 };

/** Each kind of call the reader makes. */
export type CallKind = "token" | "list" | "download";

/** How a failing call fails: no answer until the caller gives up, a lost connection, or an HTTP status. */
export type Failure = "timeout" | "unreachable" | number;

/** How long the fake's installation tokens last, as GitHub's: an hour. */
export const TOKEN_LIFETIME_MS = 3_600_000;

/** A token unlike any other test's, so a search for it finds only what leaked. */
const newToken = () => `ghs_fake_${randomUUID()}`;

export function fakeGitHubReleases(
  releases: FakeRelease[],
  { now = Date.now }: { now?: () => number } = {},
) {
  /** The one token GitHub takes now; each token it has granted is in `tokens`. */
  let token = newToken();
  const tokens = [token];
  const calls: Record<CallKind, number> = { token: 0, list: 0, download: 0 };
  const jwts: string[] = [];
  const tokenBodies: unknown[] = [];
  const downloadHeaders: Headers[] = [];
  const failing = new Map<CallKind, Failure>();
  /** Downloads whose body has begun and is neither read to its end nor cancelled. */
  let openDownloads = 0;

  let nextId = 1;
  const listed = releases.map((release) => ({
    tag_name: release.tag,
    draft: release.draft ?? false,
    prerelease: release.prerelease ?? false,
    assets: Object.entries(release.assets ?? {}).map(([name, value]) => {
      const asset: FakeAsset =
        typeof value === "string"
          ? { bytes: new TextEncoder().encode(value) }
          : value instanceof Uint8Array
            ? { bytes: value }
            : value;
      return { id: nextId++, name, size: asset.listedSize ?? asset.bytes.length, asset };
    }),
  }));

  /** The release tagged `tag`'s asset list, which a case changes in place. */
  const assetsOf = (tag: string) => {
    const release = listed.find(({ tag_name }) => tag_name === tag);
    if (release === undefined) throw new Error(`the fake has no release ${tag}`);
    return release.assets;
  };

  /** The answer a failing call gets, or undefined when the call isn't failing. One-shot. */
  function failure(
    kind: CallKind,
    signal: AbortSignal | null | undefined,
  ): Promise<Response> | undefined {
    const how = failing.get(kind);
    if (how === undefined) return undefined;
    failing.delete(kind);
    if (how === "unreachable") return Promise.reject(new TypeError("fetch failed"));
    if (how === "timeout") {
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason as Error));
      });
    }
    return Promise.resolve(Response.json({ message: "Server Error" }, { status: how }));
  }

  const bearer = (init: RequestInit) =>
    /^Bearer (.+)$/.exec(new Headers(init.headers).get("Authorization") ?? "")?.[1];

  /**
   * `bytes` as a body sent only as it's read, as a large download's is: open until it's read to its end or cancelled.
   */
  function body(bytes: Uint8Array): ReadableStream<Uint8Array> {
    let sent = false;
    let open = true;
    const close = () => {
      if (open) openDownloads--;
      open = false;
    };
    openDownloads++;
    return new ReadableStream(
      {
        pull(controller) {
          if (sent) {
            close();
            controller.close();
            return;
          }
          sent = true;
          controller.enqueue(bytes);
        },
        cancel: close,
        // Nothing is read ahead of the reader.
      },
      new CountQueuingStrategy({ highWaterMark: 0 }),
    );
  }

  const fetch: Fetch = async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    const repoPath = `/repos/${RELEASE_REPO.owner}/${RELEASE_REPO.name}`;

    if (pathname === `/app/installations/${RELEASE_REPO.installationId}/access_tokens`) {
      calls.token++;
      jwts.push(bearer(init) ?? "");
      tokenBodies.push(typeof init.body === "string" ? JSON.parse(init.body) : init.body);
      const failed = failure("token", init.signal);
      if (failed !== undefined) return failed;
      return Response.json(
        {
          token,
          expires_at: new Date(now() + TOKEN_LIFETIME_MS).toISOString(),
          permissions: { contents: "read" },
        },
        { status: 201 },
      );
    }

    if (bearer(init) !== token)
      return Response.json({ message: "Bad credentials" }, { status: 401 });

    if (pathname === `${repoPath}/releases`) {
      calls.list++;
      const failed = failure("list", init.signal);
      if (failed !== undefined) return failed;
      const perPage = Number(searchParams.get("per_page") ?? 30);
      const page = Number(searchParams.get("page") ?? 1);
      const items = listed.slice((page - 1) * perPage, page * perPage);
      return Response.json(
        items.map(({ assets, ...release }) => ({
          ...release,
          assets: assets.map(({ id, name, size }) => ({ id, name, size })),
        })),
      );
    }

    const assetId = new RegExp(`^${repoPath}/releases/assets/(\\d+)$`).exec(pathname)?.[1];
    if (assetId !== undefined) {
      calls.download++;
      downloadHeaders.push(new Headers(init.headers));
      const failed = failure("download", init.signal);
      if (failed !== undefined) return failed;
      const found = listed
        .flatMap((release) => release.assets)
        .find(({ id }) => id === Number(assetId));
      if (found === undefined) return Response.json({ message: "Not Found" }, { status: 404 });
      if (new Headers(init.headers).get("Accept") !== "application/octet-stream") {
        return Response.json({ id: found.id, name: found.name });
      }
      // GitHub answers 200 with the bytes, or 302 to a signed URL that fetch follows: either way, the bytes.
      const { bytes, contentLength, contentEncoding } = found.asset;
      const headers: Record<string, string> = { "Content-Type": "application/octet-stream" };
      const length = contentLength === undefined ? bytes.length : contentLength;
      if (length !== null) headers["Content-Length"] = String(length);
      if (contentEncoding !== undefined) headers["Content-Encoding"] = contentEncoding;
      return new Response(body(bytes), { status: 200, headers });
    }

    return Response.json({ message: "Not Found" }, { status: 404 });
  };

  return {
    fetch,
    /** The token GitHub takes now. */
    get token() {
      return token;
    },
    /** Every token GitHub granted. */
    tokens,
    /** The App's JWTs each token request carried. */
    jwts,
    /** Each token request's body. */
    tokenBodies,
    /** Each download request's headers. */
    downloadHeaders,
    /** How many calls of each kind came. */
    calls,
    /** How many downloads have begun and are neither read to their end nor cancelled. */
    openDownloads: () => openDownloads,
    /** Makes the next call of `kind` fail as `how`. */
    failNext(kind: CallKind, how: Failure) {
      failing.set(kind, how);
    },
    /** GitHub stops taking the token it granted (401), and grants a new one at the next token request. */
    revokeToken() {
      token = newToken();
      tokens.push(token);
    },
    /** The release's asset is uploaded again, as `--clobber` does: a new id, and the old id answers 404. */
    reupload(tag: string, name: string) {
      const asset = assetsOf(tag).find((entry) => entry.name === name);
      if (asset === undefined) throw new Error(`the fake has no asset ${name} in ${tag}`);
      asset.id = nextId++;
    },
    /** The release's asset is deleted: gone from the list, and its id answers 404. */
    remove(tag: string, name: string) {
      const assets = assetsOf(tag);
      assets.splice(
        assets.findIndex((entry) => entry.name === name),
        1,
      );
    },
  };
}
