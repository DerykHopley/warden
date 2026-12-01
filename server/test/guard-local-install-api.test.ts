// Guard Local's public install route (#704): `GET /api/guard-local/install.sh` answers the install script for the
// newest published `guard-local-v<x.y.z>` release, the template `guard-local/install.sh` with this Warden's origin and
// that release's tag written in, with no session and no token. Through the real app with the route, and #660's asset
// route sharing its limit, against a fake GitHub (`fake-github-releases.ts`) and a clock each case moves; each case has
// an app, so a cache and a limit, of its own.
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { createLogger } from "../src/log.ts";
import {
  createGuardLocalDownloadLimit,
  GUARD_LOCAL_DOWNLOADS_PER_MINUTE,
  guardLocalDownloadRoutes,
} from "../src/modules/guard/guard-local-download-routes.ts";
import {
  GUARD_LOCAL_INSTALL_TEMPLATE,
  guardLocalInstallRoutes,
} from "../src/modules/guard/guard-local-install-routes.ts";
import { createGuardLocalReleases } from "../src/modules/guard/guard-local-releases.ts";
import {
  fakeGitHubReleases,
  RELEASE_REPO,
  type CallKind,
  type FakeRelease,
} from "./fake-github-releases.ts";
import { testApp, testKey } from "./helpers.ts";

let publicPem: string;

beforeAll(async () => {
  ({ publicPem } = await testKey());
});

/** The read-only App's key, as GitHub downloads it. */
const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const INSTALL = "/api/guard-local/install.sh";
const SUMS_PATH = "/api/guard-local/releases/guard-local-v0.2.0/SHA256SUMS";

/** The releases the ticket names: two published, a draft, a pre-release and an app release. */
const RELEASES: FakeRelease[] = [
  { tag: "v9.9.9", assets: { "warden.tar.gz": "the app's own release" } },
  { tag: "guard-local-v0.4.0-rc.1", prerelease: true, assets: { SHA256SUMS: "rc sums\n" } },
  { tag: "guard-local-v0.3.0", draft: true, assets: { SHA256SUMS: "draft sums\n" } },
  { tag: "guard-local-v0.2.0", assets: { SHA256SUMS: "sums\n" } },
  { tag: "guard-local-v0.1.0", assets: { SHA256SUMS: "old sums\n" } },
];

/** A clock that moves only when a case advances it. */
function fakeClock(start = Date.now()) {
  let now = start;
  return { now: () => now, advance: (ms: number) => (now += ms) };
}

/**
 * The app with the install route and the asset route, as on Cloud Run, sharing one limit: reading `releases` from a
 * fake GitHub unless `setUp` is false (no settings).
 */
function installApp(options: { releases?: FakeRelease[]; setUp?: boolean } = {}) {
  const clock = fakeClock();
  const github = fakeGitHubReleases(options.releases ?? RELEASES, { now: clock.now });
  const releases =
    options.setUp === false
      ? undefined
      : createGuardLocalReleases({
          clientId: "Iv23li-fake-client",
          privateKey,
          ...RELEASE_REPO,
          fetch: github.fetch,
          now: clock.now,
          timeoutMs: 100,
        });
  const limit = createGuardLocalDownloadLimit({ now: clock.now });
  const logger = createLogger(() => {});
  const { app } = testApp({
    publicPem,
    moduleRoutes: [
      guardLocalInstallRoutes({
        releases,
        limit,
        behindCloudRun: true,
        logger,
        templatePath: GUARD_LOCAL_INSTALL_TEMPLATE,
      }),
      guardLocalDownloadRoutes({ releases, limit, behindCloudRun: true, logger }),
    ],
  });
  return { app, github, clock };
}

type App = ReturnType<typeof installApp>["app"];

/** A GET of `path` from `address` as Cloud Run's front end passes it on, at `origin`, with `headers`. */
const get = (
  app: App,
  path: string,
  {
    address = "198.51.100.7",
    origin = "http://warden.test",
    headers = {},
  }: { address?: string; origin?: string; headers?: Record<string, string> } = {},
) =>
  app.request(
    new Request(`${origin}${path}`, { headers: { "X-Forwarded-For": address, ...headers } }),
  );

/** Every call the fake counted, summed. */
const callCount = (github: { calls: Record<CallKind, number> }) =>
  github.calls.token + github.calls.list + github.calls.download;

const template = readFileSync(GUARD_LOCAL_INSTALL_TEMPLATE, "utf8");

/** Each line of `served` that isn't the template's line at the same place, as [line number, served line]. */
function changedLines(served: string): [number, string][] {
  const want = template.split("\n");
  const got = served.split("\n");
  expect(got).toHaveLength(want.length);
  return got.flatMap((line, i): [number, string][] => (line === want[i] ? [] : [[i, line]]));
}

describe("GET /api/guard-local/install.sh", () => {
  it("answers the newest published release's install script, as uncached plain text", async () => {
    const { app } = installApp();
    const res = await get(app, INSTALL);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.text()).toContain("RELEASE_TAG='guard-local-v0.2.0'\n");
  });

  it.each([
    ["the request's own scheme", {}, "http://warden.test"],
    [
      "https when X-Forwarded-Proto says so",
      { "X-Forwarded-Proto": "https" },
      "https://warden.test",
    ],
  ])(
    "changes only the two placeholder lines, writing in %s and the tag",
    async (_name, headers, origin) => {
      const { app } = installApp();
      const served = await (await get(app, INSTALL, { headers })).text();
      const lines = template.split("\n");
      expect(changedLines(served)).toEqual([
        [lines.indexOf("WARDEN_URL='@WARDEN_URL@'"), `WARDEN_URL='${origin}'`],
        [lines.indexOf("RELEASE_TAG='@RELEASE_TAG@'"), "RELEASE_TAG='guard-local-v0.2.0'"],
      ]);
      expect(served).not.toMatch(/@[A-Z_]+@/);
    },
  );

  it("writes in an origin with a port", async () => {
    const { app } = installApp();
    const res = await get(app, INSTALL, { origin: "http://localhost:8080" });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("WARDEN_URL='http://localhost:8080'\n");
  });

  it.each([
    ["shell characters", "http://x`id`.test"],
    ["a quote", "http://x'y.test"],
    ["a dollar sign", "http://x$y.test"],
  ])("answers 400 for a Host holding %s, serving no script", async (_name, origin) => {
    const { app, github } = installApp();
    const res = await get(app, INSTALL, { origin });
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain("WARDEN_URL");
    expect(callCount(github)).toBe(0);
  });

  it("answers 503 when GitHub holds no published Guard Local release", async () => {
    const { app } = installApp({
      releases: RELEASES.filter(
        (r) => r.tag !== "guard-local-v0.2.0" && r.tag !== "guard-local-v0.1.0",
      ),
    });
    const res = await get(app, INSTALL);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "No Guard Local release yet" });
  });

  it("answers 503 with no GitHub call when the settings are unset", async () => {
    const { app, github } = installApp({ setUp: false });
    const res = await get(app, INSTALL);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "Guard Local downloads aren't set up here" });
    expect(callCount(github)).toBe(0);
  });

  it("answers 503, not 400, to a forged Host when the settings are unset, with no GitHub call", async () => {
    const { app, github } = installApp({ setUp: false });
    const res = await get(app, INSTALL, { origin: "http://x`id`.test" });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "Guard Local downloads aren't set up here" });
    expect(callCount(github)).toBe(0);
  });

  it("gives 502 when GitHub answers 500, and the next request asks GitHub again", async () => {
    const { app, github } = installApp();
    github.failNext("list", 500);
    const failed = await get(app, INSTALL);
    expect(failed.status).toBe(502);
    expect(await failed.json()).toEqual({ error: "GitHub didn't answer" });
    const res = await get(app, INSTALL);
    expect(res.status).toBe(200);
    expect(github.calls.list).toBe(2);
  });

  it(`shares the asset route's count: ${GUARD_LOCAL_DOWNLOADS_PER_MINUTE / 2} to each, then 429 to either, before any GitHub call`, async () => {
    const { app, github, clock } = installApp();
    const address = "203.0.113.9";
    for (let i = 0; i < GUARD_LOCAL_DOWNLOADS_PER_MINUTE / 2; i++) {
      expect((await get(app, INSTALL, { address })).status).toBe(200);
      const asset = await get(app, SUMS_PATH, { address });
      expect(asset.status).toBe(200);
      await asset.arrayBuffer();
    }
    const calls = { ...github.calls };
    for (const path of [INSTALL, SUMS_PATH]) {
      const held = await get(app, path, { address });
      expect(held.status).toBe(429);
      expect(Number(held.headers.get("Retry-After"))).toBeGreaterThan(0);
    }
    expect(github.calls).toEqual(calls);

    clock.advance(60_000);
    expect((await get(app, INSTALL, { address })).status).toBe(200);
  });

  it("keeps the app's security headers on its 200, 400 and 503 answers", async () => {
    const { app } = installApp();
    const ok = await get(app, INSTALL);
    const forged = await get(app, INSTALL, { origin: "http://x`id`.test" });
    const unset = await get(installApp({ setUp: false }).app, INSTALL);
    expect([ok.status, forged.status, unset.status]).toEqual([200, 400, 503]);
    for (const res of [ok, forged, unset]) {
      expect(res.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    }
  });
});

describe("the install template at start", () => {
  it("stops the app's start when it's missing, naming its path", () => {
    const missing = "/nowhere/guard-local/install.sh";
    expect(() =>
      guardLocalInstallRoutes({
        releases: undefined,
        limit: createGuardLocalDownloadLimit(),
        behindCloudRun: true,
        logger: createLogger(() => {}),
        templatePath: missing,
      }),
    ).toThrow(missing);
  });

  it.each([
    ["without the tag's line", "#!/bin/sh\nWARDEN_URL='@WARDEN_URL@'\n"],
    [
      "with a placeholder twice",
      "#!/bin/sh\nWARDEN_URL='@WARDEN_URL@'\nRELEASE_TAG='@RELEASE_TAG@'\necho @WARDEN_URL@\n",
    ],
  ])("stops the app's start when it's %s, naming its path", (_name, body) => {
    const path = join(mkdtempSync(join(tmpdir(), "install-template-")), "install.sh");
    writeFileSync(path, body);
    expect(() =>
      guardLocalInstallRoutes({
        releases: undefined,
        limit: createGuardLocalDownloadLimit(),
        behindCloudRun: true,
        logger: createLogger(() => {}),
        templatePath: path,
      }),
    ).toThrow(path);
  });
});
