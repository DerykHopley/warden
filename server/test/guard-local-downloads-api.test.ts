// Guard Local's public asset route (#660): `GET /api/guard-local/releases/:tag/:asset` streams one asset of one
// published `guard-local-v<x.y.z>` release from the release repo, read through the read-only App, with no session and
// no token. Through the real app with the route, against a fake GitHub (`fake-github-releases.ts`) and a clock each
// case moves; each case has an app, so a cache and a limit, of its own.
import { generateKeyPairSync } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createLogger } from "../src/log.ts";
import {
  createGuardLocalDownloadLimit,
  GUARD_LOCAL_DOWNLOADS_PER_MINUTE,
  guardLocalDownloadRoutes,
} from "../src/modules/guard/guard-local-download-routes.ts";
import {
  createGuardLocalReleases,
  RELEASE_LOOKUP_KEPT_MS,
} from "../src/modules/guard/guard-local-releases.ts";
import {
  fakeGitHubReleases,
  RELEASE_REPO,
  TOKEN_LIFETIME_MS,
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

const MIB = 1024 * 1024;
const LINUX = "guard-local-x86_64-unknown-linux-musl.tar.gz";
const LINUX_BYTES = Uint8Array.from({ length: 4096 }, (_, i) => (i * 31 + 7) % 256);
const SUMS = `${"ab".repeat(32)}  ${LINUX}\n`;

/** The releases the ticket names: two published, a draft, a pre-release and an app release. */
const RELEASES: FakeRelease[] = [
  { tag: "v9.9.9", assets: { "warden.tar.gz": "the app's own release" } },
  { tag: "guard-local-v0.4.0-rc.1", prerelease: true, assets: { SHA256SUMS: "rc sums\n" } },
  { tag: "guard-local-v0.3.0", draft: true, assets: { SHA256SUMS: "draft sums\n" } },
  {
    tag: "guard-local-v0.2.0",
    assets: {
      SHA256SUMS: SUMS,
      [LINUX]: LINUX_BYTES,
      "guard-local-aarch64-apple-darwin.tar.gz": "darwin arm bytes",
    },
  },
  { tag: "guard-local-v0.1.0", assets: { SHA256SUMS: "old sums\n", [LINUX]: "old linux bytes" } },
];

/** A clock that moves only when a case advances it. */
function fakeClock(start = Date.now()) {
  let now = start;
  return { now: () => now, advance: (ms: number) => (now += ms) };
}

/**
 * The app with the route, as on Cloud Run: reading `releases` from a fake GitHub unless `setUp` is false (no
 * settings). `lines` are the app's log lines, `ownLines` the route's.
 */
function downloadsApp(
  options: {
    releases?: FakeRelease[];
    setUp?: boolean;
    maxAssetBytes?: number;
  } = {},
) {
  const clock = fakeClock();
  const github = fakeGitHubReleases(options.releases ?? RELEASES, { now: clock.now });
  const ownLines: string[] = [];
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
          maxAssetBytes: options.maxAssetBytes,
        });
  const routes = guardLocalDownloadRoutes({
    releases,
    limit: createGuardLocalDownloadLimit({ now: clock.now }),
    behindCloudRun: true,
    logger: createLogger((line) => ownLines.push(line)),
  });
  const { app, lines } = testApp({ publicPem, moduleRoutes: [routes] });
  return { app, lines, ownLines, github, clock };
}

type App = ReturnType<typeof downloadsApp>["app"];

const assetPath = (tag: string, asset: string) => `/api/guard-local/releases/${tag}/${asset}`;

/** A GET (or `method`) of `path` from `address`, as Cloud Run's front end passes it on. No session, no token. */
const get = (app: App, path: string, address = "198.51.100.7", method = "GET") =>
  app.request(
    new Request(new URL(path, "http://warden.test"), {
      method,
      headers: { "X-Forwarded-For": address },
    }),
  );

const bytesOf = async (res: Response) => new Uint8Array(await res.arrayBuffer());

/** Every call the fake counted, summed. */
const callCount = (github: { calls: Record<CallKind, number> }) =>
  github.calls.token + github.calls.list + github.calls.download;

/** A log line's own fields, without the logger's severity, message and time. */
const fieldsOf = (line: string | undefined) => {
  const fields = JSON.parse(line ?? "{}") as Record<string, unknown>;
  for (const own of ["severity", "message", "time"]) delete fields[own];
  return fields;
};

const LINUX_STEP = `GitHub's download of guard-local-v0.2.0's ${LINUX}`;

describe("GET /api/guard-local/releases/:tag/:asset", () => {
  it("answers a published release's SHA256SUMS with the fake GitHub's bytes, as text", async () => {
    const { app } = downloadsApp();
    const res = await get(app, assetPath("guard-local-v0.2.0", "SHA256SUMS"));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toMatch(/^text\/plain/);
    expect(await res.text()).toBe(SUMS);
  });

  it("answers a published release's archive with the fake GitHub's bytes unchanged, as octet-stream", async () => {
    const { app, github } = downloadsApp();
    const res = await get(app, assetPath("guard-local-v0.2.0", LINUX));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(await bytesOf(res)).toEqual(LINUX_BYTES);
    // The token is for the release repo alone, and reads its contents only.
    expect(github.tokenBodies).toEqual([
      { repositories: [RELEASE_REPO.name], permissions: { contents: "read" } },
    ]);
  });

  it("answers an older published release's asset from that release", async () => {
    const { app } = downloadsApp();
    const res = await get(app, assetPath("guard-local-v0.1.0", LINUX));
    expect(await res.text()).toBe("old linux bytes");
  });

  it.each([
    ["an asset outside the list", assetPath("guard-local-v0.2.0", "source.tar.gz")],
    ["a path out of the release", assetPath("guard-local-v0.2.0", "..%2FCargo.toml")],
    [
      "a path out of the release, unencoded",
      "/api/guard-local/releases/guard-local-v0.2.0/../Cargo.toml",
    ],
    ["a name with no target", assetPath("guard-local-v0.2.0", "guard-local.tar.gz")],
    ["the app's release tag", assetPath("v9.9.9", "SHA256SUMS")],
    ["a tag with no patch version", assetPath("guard-local-v1", "SHA256SUMS")],
    ["a pre-release tag", assetPath("guard-local-v0.4.0-rc.1", "SHA256SUMS")],
    ["a tag running into a path", assetPath("guard-local-v0.2.0%2F..%2Fx", "SHA256SUMS")],
    [
      "a tag running into a path, unencoded",
      "/api/guard-local/releases/guard-local-v0.2.0/../x/SHA256SUMS",
    ],
  ])("answers 404 for %s, and calls no GitHub", async (_name, path) => {
    const { app, github } = downloadsApp();
    const res = await get(app, path);
    expect(res.status).toBe(404);
    expect(callCount(github)).toBe(0);
  });

  it.each([
    ["a tag with no release", "guard-local-v0.9.0", "SHA256SUMS"],
    ["a draft release", "guard-local-v0.3.0", "SHA256SUMS"],
    [
      "a listed asset missing from its release",
      "guard-local-v0.1.0",
      "guard-local-aarch64-apple-darwin.tar.gz",
    ],
  ])("answers 404 for %s", async (_name, tag, asset) => {
    const { app, github } = downloadsApp();
    const res = await get(app, assetPath(tag, asset));
    expect(res.status).toBe(404);
    expect(github.calls.download).toBe(0);
  });

  it("answers 404 for a release GitHub marks pre-release under a plain x.y.z tag", async () => {
    const { app, github } = downloadsApp({
      releases: [{ tag: "guard-local-v1.0.0", prerelease: true, assets: { SHA256SUMS: "sums\n" } }],
    });
    const res = await get(app, assetPath("guard-local-v1.0.0", "SHA256SUMS"));
    expect(res.status).toBe(404);
    expect(github.calls.download).toBe(0);
  });

  it("answers 503 with no GitHub call when the settings are unset", async () => {
    const { app, github } = downloadsApp({ setUp: false });
    const res = await get(app, assetPath("guard-local-v0.2.0", "SHA256SUMS"));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "Guard Local downloads aren't set up here" });
    expect(callCount(github)).toBe(0);
  });

  it("answers HEAD with the asset's headers and no body, leaving no GitHub download open", async () => {
    const { app, github } = downloadsApp();
    const res = await get(app, assetPath("guard-local-v0.2.0", LINUX), undefined, "HEAD");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(res.headers.get("Content-Length")).toBe(String(LINUX_BYTES.length));
    expect(res.body).toBeNull();
    expect(github.openDownloads()).toBe(0);
  });

  it("asks GitHub for the asset unencoded, so its Content-Length is the bytes'", async () => {
    const { app, github } = downloadsApp();
    await bytesOf(await get(app, assetPath("guard-local-v0.2.0", LINUX)));
    expect(github.downloadHeaders.map((headers) => headers.get("Accept-Encoding"))).toEqual([
      "identity",
    ]);
  });

  it("passes no Content-Length on when GitHub's answer is encoded anyway", async () => {
    const { app } = downloadsApp({
      releases: [
        {
          tag: "guard-local-v0.2.0",
          assets: { [LINUX]: { bytes: LINUX_BYTES, contentLength: 100, contentEncoding: "gzip" } },
        },
      ],
    });
    const res = await get(app, assetPath("guard-local-v0.2.0", LINUX));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Length")).toBeNull();
    expect(await bytesOf(res)).toEqual(LINUX_BYTES);
  });

  describe("GitHub changing under the caches", () => {
    it.each(["list", "download"] as const)(
      "asks for a new token once when GitHub no longer takes the kept one at the %s call (401), and serves the asset",
      async (kind) => {
        const { app, github, clock } = downloadsApp();
        await bytesOf(await get(app, assetPath("guard-local-v0.2.0", "SHA256SUMS")));
        github.revokeToken();
        if (kind === "list") clock.advance(RELEASE_LOOKUP_KEPT_MS);
        const res = await get(app, assetPath("guard-local-v0.2.0", LINUX));
        expect(res.status).toBe(200);
        expect(await bytesOf(res)).toEqual(LINUX_BYTES);
        expect(github.calls.token).toBe(2);
      },
    );

    it("gives 502 when GitHub refuses the new token too, asking for one only once", async () => {
      const { app, github, clock } = downloadsApp();
      await bytesOf(await get(app, assetPath("guard-local-v0.2.0", "SHA256SUMS")));
      github.revokeToken();
      clock.advance(RELEASE_LOOKUP_KEPT_MS);
      github.failNext("list", 401);
      expect((await get(app, assetPath("guard-local-v0.2.0", LINUX))).status).toBe(502);
      expect(github.calls.token).toBe(2);
    });

    it("reads the release list again when GitHub no longer has a listed asset's id (re-uploaded), and serves it", async () => {
      const { app, github } = downloadsApp();
      await bytesOf(await get(app, assetPath("guard-local-v0.2.0", LINUX)));
      github.reupload("guard-local-v0.2.0", LINUX);
      const res = await get(app, assetPath("guard-local-v0.2.0", LINUX));
      expect(res.status).toBe(200);
      expect(await bytesOf(res)).toEqual(LINUX_BYTES);
      expect(github.calls.list).toBe(2);
    });

    it("answers 404 when a listed asset is gone from GitHub's new list too", async () => {
      const { app, github } = downloadsApp();
      await bytesOf(await get(app, assetPath("guard-local-v0.2.0", LINUX)));
      github.remove("guard-local-v0.2.0", LINUX);
      expect((await get(app, assetPath("guard-local-v0.2.0", LINUX))).status).toBe(404);
      expect(github.calls.list).toBe(2);
    });
  });

  describe("GitHub failing", () => {
    it.each<[string, CallKind, "timeout" | number, Record<string, unknown>]>([
      ["a download answering 500", "download", 500, { step: LINUX_STEP, status: 500 }],
      [
        "a list that never answers",
        "list",
        "timeout",
        { step: "GitHub's list of warden-owner/warden's releases", code: "timeout" },
      ],
      [
        "a download that never answers",
        "download",
        "timeout",
        { step: LINUX_STEP, code: "timeout" },
      ],
    ])("writes %s as its step, status and a failure code only", async (_name, kind, how, want) => {
      const { app, github, ownLines } = downloadsApp();
      github.failNext(kind, how);
      expect((await get(app, assetPath("guard-local-v0.2.0", LINUX))).status).toBe(502);
      expect(ownLines).toHaveLength(1);
      expect(fieldsOf(ownLines[0])).toEqual(want);
    });

    it.each<[CallKind, "timeout" | "unreachable" | number]>([
      ["token", "timeout"],
      ["token", 500],
      ["list", "timeout"],
      ["list", 500],
      ["list", "unreachable"],
      ["download", "timeout"],
      ["download", 500],
    ])(
      "gives 502 when GitHub's %s call fails (%s), and the next request asks GitHub again",
      async (kind, how) => {
        const { app, github } = downloadsApp();
        github.failNext(kind, how);
        const failed = await get(app, assetPath("guard-local-v0.2.0", LINUX));
        expect(failed.status).toBe(502);
        expect(await failed.json()).toEqual({ error: "GitHub didn't answer" });
        const before = github.calls[kind];
        const res = await get(app, assetPath("guard-local-v0.2.0", LINUX));
        expect(res.status).toBe(200);
        expect(await bytesOf(res)).toEqual(LINUX_BYTES);
        expect(github.calls[kind]).toBe(before + 1);
      },
    );

    it("gives 502 for an asset GitHub lists as over 50 MiB, before downloading it", async () => {
      const { app, github } = downloadsApp({
        releases: [
          {
            tag: "guard-local-v0.2.0",
            assets: {
              [LINUX]: { bytes: LINUX_BYTES, listedSize: 50 * MIB + 1, contentLength: null },
            },
          },
        ],
      });
      const res = await get(app, assetPath("guard-local-v0.2.0", LINUX));
      expect(res.status).toBe(502);
      expect(github.calls.download).toBe(0);
    });

    it("gives 502 for a download whose Content-Length is over the cap, and downloads again next time", async () => {
      const { app, github } = downloadsApp({
        maxAssetBytes: 1024,
        releases: [
          {
            tag: "guard-local-v0.2.0",
            assets: {
              [LINUX]: { bytes: LINUX_BYTES, listedSize: 512, contentLength: LINUX_BYTES.length },
            },
          },
        ],
      });
      expect((await get(app, assetPath("guard-local-v0.2.0", LINUX))).status).toBe(502);
      expect((await get(app, assetPath("guard-local-v0.2.0", LINUX))).status).toBe(502);
      expect(github.calls.download).toBe(2);
    });

    it("cuts off a download that runs past the cap with no length given, and writes why", async () => {
      const { app, ownLines } = downloadsApp({
        maxAssetBytes: 1024,
        releases: [
          {
            tag: "guard-local-v0.2.0",
            assets: { [LINUX]: { bytes: LINUX_BYTES, listedSize: 512, contentLength: null } },
          },
        ],
      });
      const res = await get(app, assetPath("guard-local-v0.2.0", LINUX));
      // The answer had begun, so the client sees a broken download rather than 502 (and SHA256SUMS fails it too).
      await expect(res.arrayBuffer()).rejects.toThrow();
      await vi.waitFor(() => expect(ownLines).toHaveLength(1));
      expect(fieldsOf(ownLines[0])).toEqual({ step: LINUX_STEP, code: "over_cap" });
    });
  });

  it("makes one release lookup and one token request for ten downloads inside 5 minutes, then looks up again", async () => {
    const { app, github, clock } = downloadsApp();
    const paths = [
      assetPath("guard-local-v0.2.0", LINUX),
      assetPath("guard-local-v0.2.0", "SHA256SUMS"),
      assetPath("guard-local-v0.1.0", LINUX),
    ];
    for (let i = 0; i < 10; i++) {
      const res = await get(app, paths[i % paths.length] ?? "");
      expect(res.status).toBe(200);
      await res.arrayBuffer();
      clock.advance(20_000);
    }
    expect(github.calls).toEqual({ token: 1, list: 1, download: 10 });

    clock.advance(RELEASE_LOOKUP_KEPT_MS);
    expect((await get(app, paths[0] ?? "")).status).toBe(200);
    expect(github.calls.list).toBe(2);
    expect(github.calls.token).toBe(1);

    // Shortly before the token expires, a new one is asked for.
    clock.advance(TOKEN_LIFETIME_MS - RELEASE_LOOKUP_KEPT_MS - 200_000);
    expect((await get(app, paths[0] ?? "")).status).toBe(200);
    expect(github.calls.token).toBe(2);
  });

  describe("the per-address limit", () => {
    it(`answers the ${GUARD_LOCAL_DOWNLOADS_PER_MINUTE + 1}st request in a minute with 429 and Retry-After, before any GitHub call`, async () => {
      const { app, github, clock } = downloadsApp();
      const path = assetPath("guard-local-v0.2.0", "SHA256SUMS");
      for (let i = 0; i < GUARD_LOCAL_DOWNLOADS_PER_MINUTE; i++) {
        expect((await get(app, path, "203.0.113.9")).status).toBe(200);
      }
      const calls = { ...github.calls };
      const held = await get(app, path, "203.0.113.9");
      expect(held.status).toBe(429);
      expect(Number(held.headers.get("Retry-After"))).toBeGreaterThan(0);
      expect(github.calls).toEqual(calls);

      expect((await get(app, path, "203.0.113.10")).status).toBe(200);

      clock.advance(60_000);
      expect((await get(app, path, "203.0.113.9")).status).toBe(200);
    });

    // The ticket's Done when names this check at the route; the limit helper's own /64 test doesn't show the route
    // keys by it.
    it("counts two IPv6 addresses in one /64 as one", async () => {
      const { app } = downloadsApp();
      const path = assetPath("guard-local-v0.2.0", "SHA256SUMS");
      for (let i = 0; i < GUARD_LOCAL_DOWNLOADS_PER_MINUTE; i++) {
        expect((await get(app, path, "2001:db8:1:2::1")).status).toBe(200);
      }
      expect((await get(app, path, "2001:db8:1:2:ffff::9")).status).toBe(429);
      expect((await get(app, path, "2001:db8:1:3::1")).status).toBe(200);
    });
  });

  it("keeps the app's security headers on its 200, 404, 429 and 503 answers", async () => {
    const { app } = downloadsApp();
    const ok = await get(app, assetPath("guard-local-v0.2.0", "SHA256SUMS"));
    const missing = await get(app, assetPath("guard-local-v0.2.0", "source.tar.gz"));
    for (let i = 0; i < GUARD_LOCAL_DOWNLOADS_PER_MINUTE; i++) {
      await get(app, assetPath("guard-local-v0.2.0", "source.tar.gz"), "203.0.113.20");
    }
    const held = await get(app, assetPath("guard-local-v0.2.0", "SHA256SUMS"), "203.0.113.20");
    const unset = await get(
      downloadsApp({ setUp: false }).app,
      assetPath("guard-local-v0.2.0", "SHA256SUMS"),
    );
    expect([ok.status, missing.status, held.status, unset.status]).toEqual([200, 404, 429, 503]);
    for (const res of [ok, missing, held, unset]) {
      expect(res.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    }
  });

  it("never puts the installation token or the App's JWT in a response or a log line", async () => {
    const { app, github, lines, ownLines } = downloadsApp();
    const seen: string[] = [];
    const record = async (res: Response) => {
      seen.push(JSON.stringify([...res.headers]), await res.text().catch(() => ""));
    };
    await record(await get(app, assetPath("guard-local-v0.2.0", "SHA256SUMS")));
    await record(await get(app, assetPath("guard-local-v0.2.0", LINUX)));
    await record(await get(app, assetPath("guard-local-v0.9.0", LINUX)));
    github.failNext("download", 500);
    await record(await get(app, assetPath("guard-local-v0.1.0", LINUX)));
    github.failNext("download", "timeout");
    await record(await get(app, assetPath("guard-local-v0.1.0", LINUX)));

    expect(github.jwts).toHaveLength(1);
    const secrets = [...github.tokens, ...github.jwts];
    const everything = [...seen, ...lines, ...ownLines].join("\n");
    expect(ownLines.length).toBeGreaterThan(0);
    for (const secret of secrets) expect(everything).not.toContain(secret);
  });
});
