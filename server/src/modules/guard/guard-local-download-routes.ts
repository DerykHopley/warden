// Guard Local's public asset route (spec #562, #660): `GET /api/guard-local/releases/:tag/:asset` streams one asset of
// one published `guard-local-v<x.y.z>` release from the release repo, so a plain `curl` installs Guard Local while the
// repo is read only through the read-only App. Mounted by the app through `moduleRoutes`, like the hook endpoint, with
// no session and no token. The tag and the asset are checked against a fixed pattern and list before any GitHub call,
// so no other release, file or path of the repo can be reached; the route reads no database and no Team, person or
// Device data. Each address may ask 60 times a minute (`createGuardLocalDownloadLimit`, which the install route shares),
// counted in this instance's memory, as the other limits are (threat A5). Its one line of its own is GitHub failing,
// before the answer or while the bytes stream, naming the step, status and a failure code only. HEAD (which Hono runs
// through this GET handler) answers the same headers and cancels GitHub's download unread.
import type { Context } from "hono";
import type { AppEnv, MountRoutes } from "../../app.ts";
import { createAttemptLimit } from "../../attempt-limit.ts";
import { failureCode } from "../../http-call.ts";
import type { Logger } from "../../log.ts";
import { limitKey, requestAddress } from "../../sign-in-limit.ts";
import { GitHubInstallationUnreachable, GitHubUnavailable } from "./github.ts";
import {
  GUARD_LOCAL_ASSETS,
  GUARD_LOCAL_TAG,
  type GuardLocalReleases,
} from "./guard-local-releases.ts";

/** Requests an address may make to Guard Local's download routes in a minute; the next answers 429. */
export const GUARD_LOCAL_DOWNLOADS_PER_MINUTE = 60;

const MINUTE_MS = 60_000;

export type GuardLocalDownloadLimit = {
  /**
   * Counts a request from `address` (an IPv6 /64 as one address, as the sign-in limit counts them); or, when the
   * address is held back, the whole seconds until it may ask again, and nothing is counted.
   */
  attempt(address: string): number | undefined;
};

/** The one per-address limit Guard Local's download routes share, kept in this instance's memory. */
export function createGuardLocalDownloadLimit({
  now = Date.now,
}: { now?: () => number } = {}): GuardLocalDownloadLimit {
  const limit = createAttemptLimit({
    max: GUARD_LOCAL_DOWNLOADS_PER_MINUTE,
    windowMs: MINUTE_MS,
    now,
  });
  return { attempt: (address) => limit.attempt(limitKey(address)) };
}

/**
 * Counts the request against `limit`, under its client address as the sign-in limit reads it: the 429 answer when the
 * address is held back, else undefined.
 */
export function heldBack(
  c: Context<AppEnv>,
  limit: GuardLocalDownloadLimit,
  behindCloudRun: boolean,
): Response | undefined {
  const retryAfter = limit.attempt(requestAddress(c, behindCloudRun));
  if (retryAfter === undefined) return undefined;
  c.header("Retry-After", String(retryAfter));
  return c.json({ error: "Too many downloads" }, 429);
}

export const NOT_SET_UP = "Guard Local downloads aren't set up here";
export const GITHUB_DIDNT_ANSWER = "GitHub didn't answer";

const FAILED = "A Guard Local download failed: GitHub didn't answer";

/** What the log says of GitHub failing: the step, GitHub's status and a short code, never the error itself. */
function failure(error: GitHubUnavailable | GitHubInstallationUnreachable) {
  return error instanceof GitHubUnavailable
    ? { step: error.step, status: error.status, code: failureCode(error) }
    : { step: "GitHub's installation token", status: error.status };
}

/**
 * A Guard Local route's answer to `error`, thrown while it asked GitHub before answering: when GitHub failed
 * (unreachable, timed out, 5xx, or no installation token), the 502, logged as `message`; anything else is rethrown.
 */
export function gitHubFailed(
  c: Context<AppEnv>,
  error: unknown,
  logger: Logger,
  message: string,
): Response {
  if (!(error instanceof GitHubUnavailable || error instanceof GitHubInstallationUnreachable))
    throw error;
  logger.warn(message, failure(error));
  return c.json({ error: GITHUB_DIDNT_ANSWER }, 502);
}

export function guardLocalDownloadRoutes({
  releases,
  limit,
  behindCloudRun,
  logger,
}: {
  /** The release repo's reader; without it (no settings, or no read-only App) the route answers 503. */
  releases: GuardLocalReleases | undefined;
  limit: GuardLocalDownloadLimit;
  behindCloudRun: boolean;
  /** Where GitHub failing is written: the route's one line of its own. */
  logger: Logger;
}): MountRoutes {
  return (app) => {
    app.get("/api/guard-local/releases/:tag/:asset", async (c) => {
      const held = heldBack(c, limit, behindCloudRun);
      if (held !== undefined) return held;
      const tag = c.req.param("tag");
      const name = c.req.param("asset");
      if (!GUARD_LOCAL_TAG.test(tag) || !GUARD_LOCAL_ASSETS.has(name)) {
        return c.json({ error: "Not found" }, 404);
      }
      if (releases === undefined) return c.json({ error: NOT_SET_UP }, 503);

      let asset;
      try {
        asset = await releases.asset(tag, name);
      } catch (error) {
        return gitHubFailed(c, error, logger, FAILED);
      }
      if (asset === undefined) return c.json({ error: "Not found" }, 404);
      c.header(
        "Content-Type",
        name === "SHA256SUMS" ? "text/plain; charset=utf-8" : "application/octet-stream",
      );
      if (asset.length !== undefined) c.header("Content-Length", String(asset.length));
      if (c.req.method === "HEAD") {
        await asset.body.cancel();
        return c.body(null, 200);
      }
      // Past the headers, a failure can only cut the answer short: it's logged here, as one before them is.
      const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
      asset.body.pipeTo(writable).catch((error: unknown) => {
        if (error instanceof GitHubUnavailable) logger.warn(FAILED, failure(error));
      });
      return c.body(readable, 200);
    });
  };
}
