// Guard Local's public install route (spec #562, #704): `GET /api/guard-local/install.sh` answers the install script
// for the newest published `guard-local-v<x.y.z>` release, so `curl <warden>/api/guard-local/install.sh | sh` installs
// it. The script is the template `guard-local/install.sh`, read once at start, with two values written in: this
// Warden's origin as the request reached it, and the release's tag. Nothing in it is per Team or per person, and the
// route reads no database. The origin comes from the request's Host, so it's checked against a plain origin's pattern
// before it's written in: nothing else from a header reaches the script. It shares the asset route's release reader
// and per-address limit (`guardLocalDownloadRoutes`), and answers its 503 and 502 the same way.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { MountRoutes } from "../../app.ts";
import type { Logger } from "../../log.ts";
import { GitHubInstallationUnreachable, GitHubUnavailable } from "./github.ts";
import {
  failure,
  GITHUB_DIDNT_ANSWER,
  heldBack,
  NOT_SET_UP,
  type GuardLocalDownloadLimit,
} from "./guard-local-download-routes.ts";
import type { GuardLocalReleases } from "./guard-local-releases.ts";
import { ownOrigin } from "./own-origin.ts";

/** Where the image and a checkout keep the install script's template: `guard-local/install.sh` at the repo's root. */
export const GUARD_LOCAL_INSTALL_TEMPLATE = fileURLToPath(
  new URL("../../../../guard-local/install.sh", import.meta.url),
);

/** The placeholders the template holds, each in its own single-quoted assignment, replaced in every answer. */
const WARDEN_URL = "@WARDEN_URL@";
const RELEASE_TAG = "@RELEASE_TAG@";

/** A plain origin: a scheme, a host of letters, digits, dots and hyphens, and a port. Nothing a shell reads apart. */
const PLAIN_ORIGIN = /^https?:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?$/;

const NO_RELEASE = "No Guard Local release yet";
const FAILED = "Guard Local's install script failed: GitHub didn't answer";

/**
 * The template at `path`, read now. Throws, naming the path, when it can't be read, or doesn't hold each placeholder
 * once, in its own single-quoted assignment, so the app stops at start rather than serve a script with a placeholder
 * left in.
 */
function readTemplate(path: string): string {
  let template: string;
  try {
    template = readFileSync(path, "utf8");
  } catch (error) {
    throw new Error(`Guard Local's install template can't be read at ${path}`, { cause: error });
  }
  for (const [name, placeholder] of [
    ["WARDEN_URL", WARDEN_URL],
    ["RELEASE_TAG", RELEASE_TAG],
  ] as const) {
    if (
      !template.includes(`\n${name}='${placeholder}'\n`) ||
      template.split(placeholder).length !== 2
    ) {
      throw new Error(
        `Guard Local's install template at ${path} must hold ${placeholder} once, as ${name}='${placeholder}'`,
      );
    }
  }
  return template;
}

export function guardLocalInstallRoutes({
  releases,
  limit,
  behindCloudRun,
  logger,
  templatePath,
}: {
  /** The release repo's reader, the asset route's; without it (no settings, or no read-only App) the route answers 503. */
  releases: GuardLocalReleases | undefined;
  /** The asset route's limit, the same instance, so the two count together. */
  limit: GuardLocalDownloadLimit;
  behindCloudRun: boolean;
  /** Where GitHub failing is written: the route's one line of its own. */
  logger: Logger;
  /** The template's path, read here, once: GUARD_LOCAL_INSTALL_TEMPLATE, but in a test of a missing one. */
  templatePath: string;
}): MountRoutes {
  const template = readTemplate(templatePath);

  return (app) => {
    app.get("/api/guard-local/install.sh", async (c) => {
      c.header("Cache-Control", "no-store");
      const held = heldBack(c, limit, behindCloudRun);
      if (held !== undefined) return held;
      let origin: string | undefined;
      try {
        origin = ownOrigin(c);
      } catch {
        origin = undefined;
      }
      if (origin === undefined || !PLAIN_ORIGIN.test(origin)) {
        return c.json({ error: "This Warden's address can't be read from the request" }, 400);
      }
      if (releases === undefined) return c.json({ error: NOT_SET_UP }, 503);

      let tag;
      try {
        tag = await releases.newest();
      } catch (error) {
        if (!(error instanceof GitHubUnavailable || error instanceof GitHubInstallationUnreachable))
          throw error;
        logger.warn(FAILED, failure(error));
        return c.json({ error: GITHUB_DIDNT_ANSWER }, 502);
      }
      if (tag === undefined) return c.json({ error: NO_RELEASE }, 503);

      // Each placeholder is in the template once (readTemplate); a function replaces it, so no `$` pattern is read.
      const script = template
        .replace(`'${WARDEN_URL}'`, () => `'${origin}'`)
        .replace(`'${RELEASE_TAG}'`, () => `'${tag}'`);
      c.header("Content-Type", "text/plain; charset=utf-8");
      return c.body(script, 200);
    });
  };
}
