// The GitHub reader over a fake fetch (spec decision 11: GitHub is faked at its HTTP boundary). For one repo it asks
// for an installation token scoped to that repo, contents read only, then that repo's default-branch tarball with it,
// and yields its files; a repo with no commits (a tarball 404, then commits 409) yields none. The fake answers the
// tarball call with the archive itself, as fetch hands it back after following GitHub's redirect. Every failure throws
// GitHubInstallationUnreachable or GitHubUnavailable, and none carries the token, the App's JWT or the download URL.
// For a repo too large for its tarball, `readTree` reads its tree and the blobs of the files it's asked for (#1273).
import { createPublicKey, randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { jwtVerify } from "jose";
import { describe, expect, it } from "vitest";
import { gitHubAppKey, rejection } from "../../../test/helpers.ts";
import { chunks, file, gitHubTarball, tar } from "../../../test/tarballs.ts";
import type { Fetch } from "../../http-call.ts";
import { createLogger } from "../../log.ts";
import { GitHubInstallationUnreachable, GitHubUnavailable } from "./github.ts";
import { createGitHubReader } from "./github-reader.ts";
import { TreeTooLarge, type ListedFile, type RepoFile, type UnreadFile } from "./repo-reader.ts";
import { isAgentSettingsFile } from "./secrets.ts";

const PRIVATE_KEY = gitHubAppKey();
const CLIENT_ID = "Iv23li-the-client-id";
const INSTALLATION_TOKEN = "ghs_the-repo-scoped-installation-token";
const INSTALLATION_ID = 42;
const REPO = { ref: "https://github.com/example/guarded", githubId: 1234 };
/** Where GitHub's redirect sends the download, its own token in the query. */
const DOWNLOAD_URL =
  "https://codeload.github.com/example/guarded/legacy.tar.gz/refs/heads/main?token=the-download-token";

const ACCESS_TOKENS_URL = `https://api.github.com/app/installations/${INSTALLATION_ID}/access_tokens`;
const TARBALL_URL = "https://api.github.com/repos/example/guarded/tarball";
/** The check the reader makes only after a tarball 404: a repo with no commits answers it 409. */
const COMMITS_URL = "https://api.github.com/repos/example/guarded/commits?per_page=1";
/** A large repo's default-branch tree (#1273), and where its blobs are fetched by SHA. */
const TREE_URL = "https://api.github.com/repos/example/guarded/git/trees/HEAD?recursive=1";
const BLOBS_URL = "https://api.github.com/repos/example/guarded/git/blobs/";

/** One entry of a test tree: a file (its content), a link, a folder or a submodule. */
type TreeFile = {
  path: string;
  content?: string | Uint8Array;
  mode?: string;
  type?: "blob" | "tree" | "commit";
  /** The size the tree gives, when it isn't the content's. */
  size?: number;
};

/** `files` as GitHub's trees API answers them, and each blob's bytes by its SHA. */
function repoTree(files: TreeFile[], { truncated = false } = {}) {
  const blobs = new Map<string, Uint8Array>();
  const tree = files.map(({ path, content = "", mode = "100644", type = "blob", size }, i) => {
    const sha = (i + 1).toString(16).padStart(40, "0");
    const bytes = typeof content === "string" ? Buffer.from(content) : content;
    if (type === "blob") blobs.set(sha, bytes);
    return {
      path,
      mode: type === "tree" ? "040000" : type === "commit" ? "160000" : mode,
      type,
      sha,
      ...(type === "blob" ? { size: size ?? bytes.length } : {}),
      url: `${BLOBS_URL}${sha}`,
    };
  });
  const body = {
    sha: "f".repeat(40),
    url: "https://api.github.com/repos/example/guarded/git/trees/" + "f".repeat(40),
    tree,
    truncated,
  };
  return { body, blobs };
}

/** GitHub's answer for one of `blobs`, its content base64 with a line break every 60 characters, as GitHub sends it. */
const blobsOf =
  (blobs: Map<string, Uint8Array>): Answer =>
  ({ url }) => {
    const sha = url.slice(BLOBS_URL.length);
    const bytes = blobs.get(sha);
    if (bytes === undefined) return json({ message: "Not Found" }, 404);
    const content = (
      Buffer.from(bytes)
        .toString("base64")
        .match(/.{1,60}/g) ?? []
    ).join("\n");
    return json({
      sha,
      node_id: "B_kwDOAAAAAAAAAAA",
      size: bytes.length,
      url,
      content: `${content}\n`,
      encoding: "base64",
    });
  };

/** A fake GitHub serving `files` as the default branch's tree and its blobs. */
const withTree = (files: TreeFile[], options: { truncated?: boolean } = {}) => {
  const { body, blobs } = repoTree(files, options);
  return { tree: () => json(body), blob: blobsOf(blobs) };
};

const SETTINGS = '{ "permissions": { "allow": ["Bash(*)"] } }\n';
const MCP = '{ "mcpServers": {} }\n';

const ARCHIVE = gitHubTarball([
  file("README.md", "# Guarded\n"),
  file("src/config.ts", "export const a = 1;\n"),
  file("logo.png", Buffer.from([0x89, 0x50, 0x00])),
]);
/** An archive of about 30 chunks: random bytes don't compress. */
const NOISY = gitHubTarball([
  file("README.md", "# Guarded\n"),
  file("noise.bin", randomBytes(15_000)),
]);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

type Call = { url: string; init: RequestInit };
type Answer = (call: Call) => Promise<Response> | Response;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The call's download: `bytes` gzipped, streamed in 512-byte chunks `gapMs` apart, or stalling for good after
 * `stallAfter` chunks. As fetch's own body does, it errors with the call's signal's reason once that fires.
 */
function archive(
  { init }: Call,
  {
    bytes = ARCHIVE,
    gapMs = 0,
    stallAfter = Infinity,
  }: { bytes?: Uint8Array; gapMs?: number; stallAfter?: number } = {},
): Response {
  const signal = init.signal!;
  const source = chunks(bytes, 512);
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
    },
    async pull(controller) {
      if (sent >= stallAfter) return new Promise<void>(() => {});
      await sleep(gapMs);
      const next = await source.next();
      if (signal.aborted) return;
      sent += 1;
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
  });
  return new Response(body, { status: 200 });
}

/** An answer that never comes: it waits for the call's signal and rejects as fetch does when it fires. */
const never: Answer = ({ init }) =>
  new Promise<Response>((_resolve, reject) => {
    init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
  });

/** A download lost on the redirect's leg, as undici might name the URL it was fetching. */
const lostOnRedirect: Answer = () =>
  Promise.reject(
    new TypeError(`fetch failed: ${DOWNLOAD_URL}`, { cause: new Error(DOWNLOAD_URL) }),
  );

/** A connection lost before any answer came, as undici rejects. */
const lost: Answer = () => Promise.reject(new TypeError("fetch failed"));

/** A tarball call answering 404, as GitHub answers for a repo with no commits, or one gone. */
const tarball404: Answer = () => json({ message: "Not Found" }, 404);

/** The commits call's answer for a repo with no commits. */
const emptyRepo: Answer = () => json({ message: "Git Repository is empty.", status: "409" }, 409);

/** A fake GitHub: the token call, the tarball and the commits check, each answered by its handler, every call recorded. */
function fakeGitHub({
  accessToken = () =>
    json(
      {
        token: INSTALLATION_TOKEN,
        expires_at: "2026-11-25T14:00:00Z",
        permissions: { contents: "read" },
        repository_selection: "selected",
      },
      201,
    ),
  tarball = (call) => archive(call),
  commits = () => json([{ sha: "0123456789abcdef0123456789abcdef01234567" }]),
  tarballUrl = TARBALL_URL,
  archiveTimeoutMs = 50,
  timeoutMs = 50,
  tree = () => json(repoTree([]).body),
  blob = () => json({ message: "Not Found" }, 404),
}: {
  accessToken?: Answer;
  tarball?: Answer;
  commits?: Answer;
  /** Where the fake serves the tarball: the repo's own `/repos/<owner>/<repo>/tarball`. */
  tarballUrl?: string;
  archiveTimeoutMs?: number;
  timeoutMs?: number;
  /** The default branch's tree, `recursive=1`. */
  tree?: Answer;
  /** Any blob, by its SHA. */
  blob?: Answer;
} = {}) {
  const calls: Call[] = [];
  const lines: string[] = [];
  const fetch: Fetch = async (url, init) => {
    const call = { url, init };
    calls.push(call);
    const routes: Record<string, Answer | undefined> = {
      [`POST ${ACCESS_TOKENS_URL}`]: accessToken,
      [`GET ${tarballUrl}`]: tarball,
      [`GET ${COMMITS_URL}`]: commits,
      [`GET ${TREE_URL}`]: tree,
    };
    const method = init.method ?? "GET";
    const route = url.startsWith(BLOBS_URL) && method === "GET" ? blob : routes[`${method} ${url}`];
    if (route === undefined) throw new Error(`unexpected call to ${init.method} ${url}`);
    return route(call);
  };
  const reader = createGitHubReader({
    clientId: CLIENT_ID,
    privateKey: PRIVATE_KEY,
    logger: createLogger((line) => lines.push(line)),
    fetch,
    timeoutMs,
    archiveTimeoutMs,
  });
  return { reader, calls, lines };
}

async function readAll(
  reader: ReturnType<typeof createGitHubReader>,
  installationId = INSTALLATION_ID,
  repo = REPO,
): Promise<(RepoFile | UnreadFile)[]> {
  const files: (RepoFile | UnreadFile)[] = [];
  for await (const repoFile of reader.readRepo(installationId, repo)) files.push(repoFile);
  return files;
}

const header = (call: Call, name: string) => new Headers(call.init.headers).get(name);

/** Everything an error carries: its name, message, stack, every own field, and its causes', unredacted. */
function everythingIn(value: unknown, seen = new Set<unknown>()): string {
  if (value === null || typeof value !== "object") return String(value);
  if (seen.has(value)) return "";
  seen.add(value);
  const names = new Set([
    ...Object.getOwnPropertyNames(value),
    ...(value instanceof Error ? ["name", "message", "stack", "cause"] : []),
  ]);
  return [...names]
    .map((name) => `${name}=${everythingIn((value as Record<string, unknown>)[name], seen)}`)
    .join("\n");
}

describe("createGitHubReader", () => {
  it("asks for a token for the one repo with contents read, then its tarball with that token, and yields its files", async () => {
    const { reader, calls } = fakeGitHub();
    const before = Math.floor(Date.now() / 1000);

    expect(await readAll(reader)).toEqual([
      { path: "README.md", text: "# Guarded\n" },
      { path: "src/config.ts", text: "export const a = 1;\n" },
      { path: "logo.png", unread: true },
    ]);

    const [tokenCall, tarballCall] = calls;
    expect(calls).toHaveLength(2);
    expect(tokenCall!.url).toBe(ACCESS_TOKENS_URL);
    expect(tokenCall!.init.method).toBe("POST");
    expect(JSON.parse(tokenCall!.init.body as string)).toEqual({
      repository_ids: [REPO.githubId],
      permissions: { contents: "read" },
    });
    const jwt = /^Bearer (.+)$/.exec(header(tokenCall!, "Authorization") ?? "")?.[1];
    const { payload } = await jwtVerify(jwt!, createPublicKey(PRIVATE_KEY), {
      algorithms: ["RS256"],
      issuer: CLIENT_ID,
    });
    expect(payload.iat).toBeLessThan(before);
    expect(payload.exp! - before).toBeLessThanOrEqual(600);

    expect(tarballCall!.url).toBe(TARBALL_URL);
    expect(tarballCall!.init.method ?? "GET").toBe("GET");
    expect(header(tarballCall!, "Authorization")).toBe(`Bearer ${INSTALLATION_TOKEN}`);
    for (const { init } of calls) expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("reads a repo whose owner has an underscore, as an Enterprise Managed User's does", async () => {
    const tarballUrl = "https://api.github.com/repos/alice_acme/notes/tarball";
    const { reader, calls } = fakeGitHub({ tarballUrl });

    const read = await readAll(reader, INSTALLATION_ID, {
      ref: "https://github.com/alice_acme/notes",
      githubId: 1,
    });

    expect(read).toEqual([
      { path: "README.md", text: "# Guarded\n" },
      { path: "src/config.ts", text: "export const a = 1;\n" },
      { path: "logo.png", unread: true },
    ]);
    expect(calls.map(({ url }) => url)).toEqual([ACCESS_TOKENS_URL, tarballUrl]);
  });

  it("logs one line per repo with its ref and counts, and no path, text, token or URL", async () => {
    const { reader, lines } = fakeGitHub();

    await readAll(reader);

    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      severity: "INFO",
      message: "guard scan: archive read",
      repo: REPO.ref,
      files: 2,
      skipped: { notAFile: 1, tooLarge: 0, binary: 1, notUtf8: 0, badPath: 0 },
      compressedBytes: ARCHIVE.length,
      uncompressedBytes: expect.any(Number),
    });
    for (const secret of [INSTALLATION_TOKEN, "README.md", "# Guarded", TARBALL_URL, "codeload"]) {
      expect(lines[0]).not.toContain(secret);
    }
  });

  it("reads a repo with no commits, whose tarball answers 404 and commits 409, as no files, and logs it as empty", async () => {
    const { reader, calls, lines } = fakeGitHub({ tarball: tarball404, commits: emptyRepo });

    expect(await readAll(reader)).toEqual([]);

    expect(calls.map(({ url, init }) => `${init.method ?? "GET"} ${url}`)).toEqual([
      `POST ${ACCESS_TOKENS_URL}`,
      `GET ${TARBALL_URL}`,
      `GET ${COMMITS_URL}`,
    ]);
    const [tokenCall, , commitsCall] = calls;
    expect(JSON.parse(tokenCall!.init.body as string)).toEqual({
      repository_ids: [REPO.githubId],
      permissions: { contents: "read" },
    });
    expect(header(commitsCall!, "Authorization")).toBe(`Bearer ${INSTALLATION_TOKEN}`);
    expect(header(commitsCall!, "Accept")).toBe("application/vnd.github+json");
    expect(header(commitsCall!, "X-GitHub-Api-Version")).toBe("2026-03-10");
    expect(commitsCall!.init.signal).toBeInstanceOf(AbortSignal);

    expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([
      expect.objectContaining({
        severity: "INFO",
        message: "guard scan: repo empty",
        repo: REPO.ref,
      }),
    ]);
    const jwt = /^Bearer (.+)$/.exec(header(tokenCall!, "Authorization") ?? "")?.[1];
    for (const secret of [INSTALLATION_TOKEN, jwt!]) expect(lines[0]).not.toContain(secret);
  });

  describe("ends the download, its signal fired, when the read stops before the archive's end", () => {
    it("because the scanner stopped after the first file", async () => {
      const { reader, calls } = fakeGitHub({
        tarball: (call) => archive(call, { bytes: NOISY }),
        archiveTimeoutMs: 60_000,
      });

      for await (const repoFile of reader.readRepo(INSTALLATION_ID, REPO)) {
        expect(repoFile.path).toBe("README.md");
        break;
      }

      expect(calls[1]!.init.signal!.aborted).toBe(true);
    });

    it("because the archive has a bad header", async () => {
      const bytes = tar([file("a.txt", "a\n"), file("noise.bin", randomBytes(15_000))]);
      bytes[0] = "b".charCodeAt(0);
      const { reader, calls } = fakeGitHub({
        tarball: (call) => archive(call, { bytes: gzipSync(bytes) }),
        archiveTimeoutMs: 60_000,
      });

      expect(await rejection(readAll(reader))).toBeInstanceOf(GitHubUnavailable);

      expect(calls[1]!.init.signal!.aborted).toBe(true);
    });
  });

  it("reads a download slower in all than its time limit, as long as no gap between chunks reaches it", async () => {
    const { reader } = fakeGitHub({
      tarball: (call) => archive(call, { bytes: NOISY, gapMs: 20 }),
      archiveTimeoutMs: 200,
    });

    expect((await readAll(reader)).map((repoFile) => repoFile.path)).toEqual([
      "README.md",
      "noise.bin",
    ]);
  });

  it.each([
    ["403", 403],
    ["404", 404],
    ["422, as for a repo the App no longer reaches", 422],
  ])(
    "throws GitHubInstallationUnreachable when the token call answers %s",
    async (_name, status) => {
      const { reader, calls } = fakeGitHub({
        accessToken: () => json({ message: "Not Found" }, status),
      });

      const error = await rejection(readAll(reader));

      expect(error).toBeInstanceOf(GitHubInstallationUnreachable);
      expect((error as GitHubInstallationUnreachable).status).toBe(status);
      expect(calls).toHaveLength(1);
    },
  );

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "refuses installation id %s, which isn't a positive integer, before any call",
    async (installationId) => {
      const { reader, calls } = fakeGitHub();

      const error = await rejection(readAll(reader, installationId));

      expect(error).toBeInstanceOf(RangeError);
      expect(calls).toEqual([]);
    },
  );

  it.each([
    "http://github.com/example/guarded",
    "https://gitlab.com/example/guarded",
    "https://github.com/example",
    "https://github.com/example/guarded/tree/main",
    "https://github.com/example/guarded/",
    "https://github.com/example/..",
    "https://github.com/../guarded",
    "https://github.com/example/guarded?x=1",
    "https://github.com/example/guarded.git#x",
    "https://github.com/_/..",
    "https://github.com/a_b/c/d",
  ])("refuses the ref %s, which isn't a GitHub repo's URL, before any call", async (ref) => {
    const { reader, calls } = fakeGitHub();

    const error = await rejection(readAll(reader, INSTALLATION_ID, { ...REPO, ref }));

    expect(error).toBeInstanceOf(GitHubUnavailable);
    expect(calls).toEqual([]);
  });

  describe("fails with GitHubUnavailable, holding no token, JWT or download URL", () => {
    const tokenStep = `GitHub's installation token for installation ${INSTALLATION_ID}`;
    const tarballStep = `GitHub's tarball of ${REPO.ref}`;
    type FailureCase = [string, Parameters<typeof fakeGitHub>[0], string, number | undefined];
    const cases: FailureCase[] = [
      ["a token call answering 500", { accessToken: () => json({}, 500) }, tokenStep, 500],
      ["a token call that never answers", { accessToken: never }, tokenStep, undefined],
      [
        "a token answer without a token",
        { accessToken: () => json({ expires_at: "x" }, 201) },
        tokenStep,
        201,
      ],
      ...(
        [
          ["200, a repo with commits", () => json([{ sha: "0123abcd" }])],
          ["403", () => json({ message: "Resource not accessible by integration" }, 403)],
          ["404, a repo gone or out of reach", () => json({ message: "Not Found" }, 404)],
          ["500", () => json({}, 500)],
          ["409 in a body that isn't JSON", () => new Response("Conflict", { status: 409 })],
          ["nothing within the timeout", never],
          ["a lost connection", lost],
        ] satisfies [string, Answer][]
      ).map(
        ([commitsAnswer, commits]) =>
          [
            `a tarball 404 whose commits check answers ${commitsAnswer}`,
            { tarball: tarball404, commits },
            tarballStep,
            404,
          ] satisfies FailureCase,
      ),
      ["a tarball 500", { tarball: () => json({}, 500) }, tarballStep, 500],
      ["a tarball that never answers", { tarball: never }, tarballStep, undefined],
      ["a download lost on the redirect", { tarball: lostOnRedirect }, tarballStep, undefined],
      [
        "a tarball cut short",
        { tarball: (call) => archive(call, { bytes: ARCHIVE.subarray(0, ARCHIVE.length - 30) }) },
        tarballStep,
        undefined,
      ],
      [
        "a download that stalls partway",
        { tarball: (call) => archive(call, { bytes: NOISY, stallAfter: 2 }) },
        tarballStep,
        undefined,
      ],
    ];

    it.each(cases)("with %s", async (_name, fakes, step, status) => {
      const { reader, calls, lines } = fakeGitHub(fakes);

      const error = await rejection(readAll(reader));

      expect(error).toBeInstanceOf(GitHubUnavailable);
      expect(error).toMatchObject({ step, status });
      // The commits check is made only after a tarball 404, and its own answer never reaches the error.
      const checked = calls.filter(({ url }) => url === COMMITS_URL);
      expect(checked).toHaveLength(step === tarballStep && status === 404 ? 1 : 0);
      if (status === 404) {
        expect(error.message).toBe(`${tarballStep} answered HTTP 404`);
        expect(error.cause).toBeUndefined();
      }
      const jwts = calls
        .map((call) => /^Bearer (eyJ.+)$/.exec(header(call, "Authorization") ?? "")?.[1])
        .filter((jwt) => jwt !== undefined);
      const logged: string[] = [];
      createLogger((line) => logged.push(line)).error("scan failed", { error });
      for (const serialised of [everythingIn(error), logged.join(""), lines.join("")]) {
        for (const secret of [INSTALLATION_TOKEN, DOWNLOAD_URL, "the-download-token", ...jwts]) {
          expect(serialised).not.toContain(secret);
        }
      }
    });

    it("names the timeout", async () => {
      const { reader } = fakeGitHub({ tarball: never });

      const error = await rejection(readAll(reader));

      expect(error.message).toMatch(/timed out after 50 ms/);
    });
  });
});

async function readTreeAll(
  reader: ReturnType<typeof createGitHubReader>,
): Promise<(RepoFile | UnreadFile | ListedFile)[]> {
  const files: (RepoFile | UnreadFile | ListedFile)[] = [];
  for await (const repoFile of reader.readTree!(INSTALLATION_ID, REPO, isAgentSettingsFile)) {
    files.push(repoFile);
  }
  return files;
}

const blobCalls = (calls: readonly Call[]) => calls.filter(({ url }) => url.startsWith(BLOBS_URL));

/** `count` agent-settings files, one per package. */
const mcpFiles = (count: number): TreeFile[] =>
  Array.from({ length: count }, (_, i) => ({ path: `packages/p${i}/.mcp.json`, content: MCP }));

describe("createGitHubReader's readTree, for a repo too large for its tarball (#1273)", () => {
  it("asks for the default branch's tree with recursive=1, fetches each wanted file's blob by its SHA, and lists the rest", async () => {
    const { reader, calls } = fakeGitHub(
      withTree([
        { path: ".claude", type: "tree" },
        { path: ".claude/settings.json", content: SETTINGS },
        { path: "src/app.ts", content: "export const a = 1;\n" },
        { path: "vendor/lib", type: "commit" },
        { path: "packages/web/.mcp.json", content: MCP },
      ]),
    );

    expect(await readTreeAll(reader)).toEqual([
      { path: ".claude/settings.json", text: SETTINGS },
      { path: "src/app.ts", listed: true },
      { path: "packages/web/.mcp.json", text: MCP },
    ]);

    expect(calls.map(({ url, init }) => `${init.method ?? "GET"} ${url}`)).toEqual([
      `POST ${ACCESS_TOKENS_URL}`,
      `GET ${TREE_URL}`,
      `GET ${BLOBS_URL}${"2".padStart(40, "0")}`,
      `GET ${BLOBS_URL}${"5".padStart(40, "0")}`,
    ]);
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
      repository_ids: [REPO.githubId],
      permissions: { contents: "read" },
    });
    for (const call of calls.slice(1)) {
      expect(header(call, "Authorization")).toBe(`Bearer ${INSTALLATION_TOKEN}`);
      expect(header(call, "Accept")).toBe("application/vnd.github+json");
      expect(header(call, "X-GitHub-Api-Version")).toBe("2026-03-10");
      expect(call.init.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it("reports unread, never fetching it, a wanted file over 1 MiB by the tree's size, and a link", async () => {
    const { reader, calls } = fakeGitHub(
      withTree([
        { path: ".claude/settings.json", content: SETTINGS, size: 1024 * 1024 + 1 },
        { path: ".mcp.json", content: "../shared/.mcp.json", mode: "120000" },
        { path: "app/.mcp.json", content: MCP, size: 1024 * 1024 },
      ]),
    );

    expect(await readTreeAll(reader)).toEqual([
      { path: ".claude/settings.json", unread: true },
      { path: ".mcp.json", unread: true },
      { path: "app/.mcp.json", text: MCP },
    ]);
    expect(blobCalls(calls).map(({ url }) => url)).toEqual([
      `${BLOBS_URL}${"3".padStart(40, "0")}`,
    ]);
  });

  it("reports unread a wanted blob that's binary or isn't UTF-8", async () => {
    const { reader } = fakeGitHub(
      withTree([
        { path: ".claude/settings.json", content: Buffer.from([0x7b, 0x00, 0x7d]) },
        { path: ".mcp.json", content: Buffer.from([0x7b, 0xff, 0xfe, 0x7d]) },
      ]),
    );

    expect(await readTreeAll(reader)).toEqual([
      { path: ".claude/settings.json", unread: true },
      { path: ".mcp.json", unread: true },
    ]);
  });

  it("throws TreeTooLarge for a tree GitHub truncated, fetching no blob", async () => {
    const { reader, calls } = fakeGitHub(withTree(mcpFiles(2), { truncated: true }));

    const error = await rejection(readTreeAll(reader));

    expect(error).toBeInstanceOf(TreeTooLarge);
    expect(error).toMatchObject({ limit: "truncated" });
    expect(blobCalls(calls)).toEqual([]);
  });

  it("throws TreeTooLarge for 201 wanted files, fetching no blob", async () => {
    const { reader, calls } = fakeGitHub(withTree(mcpFiles(201)));

    const error = await rejection(readTreeAll(reader));

    expect(error).toBeInstanceOf(TreeTooLarge);
    expect(error).toMatchObject({ limit: "matchedFiles" });
    expect(blobCalls(calls)).toEqual([]);
  });

  it("reads exactly 200 wanted files, one blob call each", async () => {
    const { reader, calls } = fakeGitHub(
      withTree([...mcpFiles(200), { path: "README.md", content: "# Guarded\n" }]),
    );

    const files = await readTreeAll(reader);

    expect(files.filter((file) => "text" in file)).toHaveLength(200);
    expect(blobCalls(calls)).toHaveLength(200);
  });

  /**
   * An answer whose JSON body is `mib` MiB, streamed in 64 KiB chunks; it notes in `cancelled` when its read is
   * cancelled before the end.
   */
  const huge =
    (mib: number, cancelled: string[], name: string): Answer =>
    () => {
      const chunk = Buffer.from("x".repeat(64 * 1024));
      let sent = 0;
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent === 0) controller.enqueue(Buffer.from('{"padding":"'));
            if (sent === mib * 16) {
              controller.enqueue(Buffer.from('"}'));
              controller.close();
              return;
            }
            controller.enqueue(chunk);
            sent += 1;
          },
          cancel() {
            cancelled.push(name);
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

  it("throws TreeTooLarge for a tree past 8 MB, reading no further and fetching no blob, naming no token or URL", async () => {
    const cancelled: string[] = [];
    const { reader, calls, lines } = fakeGitHub({
      tree: huge(16, cancelled, "tree"),
      archiveTimeoutMs: 60_000,
    });

    const error = await rejection(readTreeAll(reader));

    expect(error).toBeInstanceOf(TreeTooLarge);
    expect(error).toMatchObject({ limit: "treeBytes" });
    expect(cancelled).toEqual(["tree"]);
    expect(blobCalls(calls)).toEqual([]);
    for (const serialised of [everythingIn(error), lines.join("")]) {
      for (const secret of [INSTALLATION_TOKEN, "api.github.com", "git/trees"]) {
        expect(serialised).not.toContain(secret);
      }
    }
  });

  it("reports unread a wanted blob whose answer runs past its cap, reading no further, and reads the next", async () => {
    const cancelled: string[] = [];
    const { body, blobs } = repoTree([
      { path: ".claude/settings.json", content: SETTINGS },
      { path: ".mcp.json", content: MCP },
    ]);
    const blob = blobsOf(blobs);
    const settingsBlob = `${BLOBS_URL}${"1".padStart(40, "0")}`;
    const { reader, lines } = fakeGitHub({
      tree: () => json(body),
      blob: (call) => (call.url === settingsBlob ? huge(4, cancelled, "blob")(call) : blob(call)),
      timeoutMs: 60_000,
    });

    expect(await readTreeAll(reader)).toEqual([
      { path: ".claude/settings.json", unread: true },
      { path: ".mcp.json", text: MCP },
    ]);
    expect(cancelled).toEqual(["blob"]);
    expect(lines.join("")).not.toContain(INSTALLATION_TOKEN);
  });

  it("reads a wanted blob of exactly 1 MiB, its base64 answer inside the cap", async () => {
    const big = `${"a".repeat(1024 * 1024 - 1)}\n`;
    const { reader } = fakeGitHub(withTree([{ path: ".mcp.json", content: big }]));

    expect(await readTreeAll(reader)).toEqual([{ path: ".mcp.json", text: big }]);
  });

  it("reads a repo with no commits, whose tree answers 409 and commits 409, as no files", async () => {
    const { reader, calls } = fakeGitHub({
      tree: () => json({ message: "Git Repository is empty." }, 409),
      commits: emptyRepo,
    });

    expect(await readTreeAll(reader)).toEqual([]);
    expect(calls.map(({ url }) => url)).toEqual([ACCESS_TOKENS_URL, TREE_URL, COMMITS_URL]);
  });

  it("logs one line with its ref and counts, and no path, text, token or URL", async () => {
    const { reader, lines } = fakeGitHub(
      withTree([
        { path: ".claude/settings.json", content: SETTINGS },
        { path: ".mcp.json", content: Buffer.from([0x00]) },
        { path: "src/app.ts", content: "export const a = 1;\n" },
      ]),
    );

    await readTreeAll(reader);

    expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([
      expect.objectContaining({
        severity: "INFO",
        message: "guard scan: tree read",
        repo: REPO.ref,
        entries: 3,
        matched: 2,
        fetched: 2,
        unread: 1,
      }),
    ]);
    for (const hidden of [INSTALLATION_TOKEN, "settings.json", "src/app.ts", "Bash", "git/"]) {
      expect(lines[0]).not.toContain(hidden);
    }
  });

  describe("fails with GitHubUnavailable, holding no token, JWT or API URL", () => {
    /** A connection lost, as undici might reject naming the URL it was fetching. */
    const lostNamingUrl: Answer = ({ url }) =>
      Promise.reject(new TypeError(`fetch failed: ${url}`, { cause: new Error(url) }));
    const treeStep = `GitHub's tree of ${REPO.ref}`;
    const blobStep = `GitHub's blob of ${REPO.ref}`;
    const files = withTree([{ path: ".claude/settings.json", content: SETTINGS }]);
    type FailureCase = [string, Parameters<typeof fakeGitHub>[0], string, number | undefined];
    const cases: FailureCase[] = [
      ["a tree answering 500", { tree: () => json({}, 500) }, treeStep, 500],
      ["a tree answering 404", { tree: () => json({ message: "Not Found" }, 404) }, treeStep, 404],
      ["a tree that never answers", { tree: never }, treeStep, undefined],
      ["a tree call lost", { tree: lostNamingUrl }, treeStep, undefined],
      ["a tree in a shape it doesn't document", { tree: () => json({ tree: "x" }) }, treeStep, 200],
      ["a blob answering 500", { ...files, blob: () => json({}, 500) }, blobStep, 500],
      ["a blob that never answers", { ...files, blob: never }, blobStep, undefined],
      ["a blob call lost", { ...files, blob: lostNamingUrl }, blobStep, undefined],
      [
        "a blob not in base64",
        { ...files, blob: () => json({ content: SETTINGS, encoding: "utf-8" }) },
        blobStep,
        200,
      ],
    ];

    it.each(cases)("with %s", async (_name, fakes, step, status) => {
      const { reader, calls, lines } = fakeGitHub(fakes);

      const error = await rejection(readTreeAll(reader));

      expect(error).toBeInstanceOf(GitHubUnavailable);
      expect(error).toMatchObject({ step, status });
      expect(error.cause).toBeUndefined();
      const jwts = calls
        .map((call) => /^Bearer (eyJ.+)$/.exec(header(call, "Authorization") ?? "")?.[1])
        .filter((jwt) => jwt !== undefined);
      const logged: string[] = [];
      createLogger((line) => logged.push(line)).error("scan failed", { error });
      for (const serialised of [everythingIn(error), logged.join(""), lines.join("")]) {
        for (const secret of [
          INSTALLATION_TOKEN,
          "api.github.com",
          "git/trees",
          "git/blobs",
          ...jwts,
        ]) {
          expect(serialised).not.toContain(secret);
        }
      }
    });

    it("names the timeout", async () => {
      const { reader } = fakeGitHub({ ...files, blob: never });

      const error = await rejection(readTreeAll(reader));

      expect(error.message).toMatch(/timed out after 50 ms/);
    });
  });
});
