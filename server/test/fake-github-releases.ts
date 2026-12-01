// A fake of the part of GitHub's REST API that Guard Local's release reader calls, as a `fetch`: the read-only App's
// installation token, the release repo's list of releases, and one asset's download. Each call is counted, the App's
// JWTs and the token request bodies are kept, and a case may make the next call of one kind fail.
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
 * download's Content-Length header (none when null).
 */
export type FakeAsset = { bytes: Uint8Array; listedSize?: number; contentLength?: number | null };

/** The repo and installation the fake answers for. */
export const RELEASE_REPO = { owner: "warden-owner", name: "warden", installationId: 4242 };

/** Each kind of call the reader makes. */
export type CallKind = "token" | "list" | "download";

/** How a failing call fails: no answer until the caller gives up, a lost connection, or an HTTP status. */
export type Failure = "timeout" | "unreachable" | number;

/** How long the fake's installation tokens last, as GitHub's: an hour. */
export const TOKEN_LIFETIME_MS = 3_600_000;

export function fakeGitHubReleases(
  releases: FakeRelease[],
  { now = Date.now }: { now?: () => number } = {},
) {
  /** A token unlike any other test's, so a search for it finds only what leaked. */
  const token = `ghs_fake_${randomUUID()}`;
  const calls: Record<CallKind, number> = { token: 0, list: 0, download: 0 };
  const jwts: string[] = [];
  const tokenBodies: unknown[] = [];
  const failing = new Map<CallKind, Failure>();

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
      const { bytes, contentLength } = found.asset;
      const headers: Record<string, string> = { "Content-Type": "application/octet-stream" };
      const length = contentLength === undefined ? bytes.length : contentLength;
      if (length !== null) headers["Content-Length"] = String(length);
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
        { status: 200, headers },
      );
    }

    return Response.json({ message: "Not Found" }, { status: 404 });
  };

  return {
    fetch,
    token,
    /** The App's JWTs each token request carried. */
    jwts,
    /** Each token request's body. */
    tokenBodies,
    /** How many calls of each kind came. */
    calls,
    /** Makes the next call of `kind` fail as `how`. */
    failNext(kind: CallKind, how: Failure) {
      failing.set(kind, how);
    },
  };
}
