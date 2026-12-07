// Guard's scanner over a fake RepoReader and recorder (Guard spec, stories 3 and 4): which file paths reach the
// other-AI-tool Rule, the Scan's Rules filter on what it reports, and a repo too large for its tarball.
import type { Asset, Observation, RuleId } from "@warden/contracts";
import { describe, expect, it } from "vitest";
import { AWS_KEY } from "../../../test/secret-fixtures.ts";
import type { ScanRecorder } from "../../findings/index.ts";
import { createLogger } from "../../log.ts";
import {
  BLANKET_BASH_ALLOW,
  DEFAULT_PACK_RULE_IDS,
  MCP_SERVER_UNPINNED,
  NO_RUNTIME_GUARD,
  PERMISSION_SKIP,
  SECRET_IN_AGENT_SETTINGS,
  SECRET_IN_REPO,
  UNAPPROVED_AI_TOOL,
} from "./default-pack.ts";
import { GitHubUnavailable } from "./github.ts";
import {
  TreeTooLarge,
  type ListedFile,
  type RepoFile,
  type RepoReader,
  type UnreadFile,
} from "./repo-reader.ts";
import { guardScanner } from "./scanner.ts";
import { RepoTooLarge } from "./tarball.ts";

const repo: Asset = { kind: "repo", ref: "https://github.com/example/app" };
const RULE = "guard/unapproved-ai-tool";

/** Scans the repo, whose files are `files`, for `rules`; answers what the recorder was given. */
async function scan(files: (RepoFile | UnreadFile)[], rules: readonly RuleId[]) {
  const reader: RepoReader = {
    async *readRepo() {
      yield* files;
    },
  };
  const scanner = guardScanner({
    repoAssets: {
      list: async () => [{ ref: repo.ref, githubId: 1, installationId: 2, listedAt: new Date() }],
      outside: async () => [],
    },
    reader,
    logger: createLogger(() => {}),
  });
  const saw: Observation[] = [];
  const unread: string[] = [];
  const recorder: ScanRecorder = {
    saw: (observation) => saw.push(observation),
    unread: (_, path) => unread.push(path),
    standing: () => {},
    skip: () => {},
    partial: () => {},
  };
  await scanner.scan({ team: "org_scanner", assets: [repo], rules: [...rules] }, recorder);
  return { saw, unread };
}

const ofRule = (saw: readonly Observation[]) => saw.filter(({ rule_id }) => rule_id === RULE);

describe("guardScanner and the other-AI-tool Rule", () => {
  it("reports the Windsurf Observation for a file under .windsurf/ it couldn't read, and the file as unread", async () => {
    const { saw, unread } = await scan(
      [{ path: ".windsurf/workflows/large.bin", unread: true }],
      DEFAULT_PACK_RULE_IDS,
    );

    expect(ofRule(saw).map(({ location }) => location)).toEqual([
      { kind: "file", path: ".windsurf" },
    ]);
    expect(unread).toEqual([".windsurf/workflows/large.bin"]);
  });

  it("reports a .cursorrules for a Scan with the Rule, and nothing for one queued without it", async () => {
    const files: RepoFile[] = [{ path: ".cursorrules", text: "Always use tabs.\n" }];
    const without = DEFAULT_PACK_RULE_IDS.filter((rule) => rule !== RULE);

    expect(ofRule((await scan(files, DEFAULT_PACK_RULE_IDS)).saw)).toHaveLength(1);
    expect((await scan(files, without)).saw).toEqual([]);
  });

  it("skips a path no Location can hold, as it skips the file", async () => {
    const { saw } = await scan(
      [{ path: `${"a".repeat(1100)}/.cursorrules`, text: "Always use tabs.\n" }],
      DEFAULT_PACK_RULE_IDS,
    );

    expect(saw).toEqual([]);
  });
});

describe("guardScanner and a repo too large to read (#1268)", () => {
  it("rejects the Scan when every repo is too large, having skipped each", async () => {
    const other: Asset = { kind: "repo", ref: "https://github.com/example/other" };
    const scanner = guardScanner({
      repoAssets: {
        list: async () =>
          [repo, other].map(({ ref }, githubId) => ({
            ref,
            githubId,
            installationId: 2,
            listedAt: new Date(),
          })),
        outside: async () => [],
      },
      reader: {
        // eslint-disable-next-line require-yield -- every repo is past the limit before its first file
        async *readRepo() {
          throw new RepoTooLarge("tarball", "compressed", 100);
        },
      },
      logger: createLogger(() => {}),
    });
    const skipped: Asset[] = [];
    const recorder: ScanRecorder = {
      saw: () => {},
      unread: () => {},
      standing: () => {},
      skip: (asset) => skipped.push(asset),
      partial: () => {},
    };

    await expect(
      scanner.scan({ team: "org_scanner", assets: [repo, other], rules: [RULE] }, recorder),
    ).rejects.toBeInstanceOf(RepoTooLarge);
    expect(skipped).toEqual([repo, other]);
  });
});

describe("guardScanner and a repo too large for its tarball, read through its tree (#1273)", () => {
  const other: Asset = { kind: "repo", ref: "https://github.com/example/other" };
  /** The six Rules a repo read through its tree runs in full, in the Default Pack's order. */
  const IN_PART = DEFAULT_PACK_RULE_IDS.filter(
    (rule) => rule !== SECRET_IN_REPO && rule !== PERMISSION_SKIP,
  );
  const settings = (allow: string[]) =>
    `${JSON.stringify(
      {
        permissions: { allow, defaultMode: ["bypass", "Permissions"].join("") },
        env: { AWS_ACCESS_KEY_ID: AWS_KEY },
      },
      null,
      2,
    )}\n`;
  const unpinnedMcp = `${JSON.stringify(
    { mcpServers: { files: { command: "npx", args: ["-y", "some-mcp-server"] } } },
    null,
    2,
  )}\n`;
  /** A tree whose settings file allows any Bash command and whose .mcp.json starts an unpinned server. */
  const TREE: TreeEntry[] = [
    { path: ".claude/settings.json", text: settings(["Bash(*)"]) },
    { path: ".mcp.json", text: unpinnedMcp },
    { path: "src/config.ts", listed: true },
    { path: ".cursorrules", listed: true },
  ];

  type TreeEntry = RepoFile | UnreadFile | ListedFile;
  type Event =
    | { call: "saw"; observation: Observation }
    | { call: "unread"; asset: Asset; path: string }
    | { call: "skip"; asset: Asset }
    | { call: "partial"; asset: Asset; rules: readonly RuleId[] };

  /**
   * Scans `assets`, each too large for its tarball: its tarball pass yields a file with a secret, then throws
   * RepoTooLarge, and its tree read gives `tree` (or throws it). Answers the recorder's calls in order, what the tree
   * read was asked for, and the log.
   */
  async function scanInTwoPasses(
    tree: TreeEntry[] | Error,
    { assets = [repo], rules = DEFAULT_PACK_RULE_IDS } = {},
  ) {
    const wanted: ((path: string) => boolean)[] = [];
    const reader: RepoReader = {
      async *readRepo() {
        yield { path: "src/config.ts", text: `const key = "${AWS_KEY}";\n` };
        throw new RepoTooLarge("tarball", "compressed", 100);
      },
      async *readTree(_installationId, _repo, match) {
        wanted.push(match);
        if (tree instanceof Error) throw tree;
        yield* tree;
      },
    };
    const lines: string[] = [];
    const scanner = guardScanner({
      repoAssets: {
        list: async () =>
          assets.map(({ ref }, githubId) => ({
            ref,
            githubId,
            installationId: 2,
            listedAt: new Date(),
          })),
        outside: async () => [],
      },
      reader,
      logger: createLogger((line) => lines.push(line)),
    });
    const events: Event[] = [];
    const recorder: ScanRecorder = {
      saw: (observation) => events.push({ call: "saw", observation }),
      unread: (asset, path) => events.push({ call: "unread", asset, path }),
      standing: () => {},
      skip: (asset) => events.push({ call: "skip", asset }),
      partial: (asset, partRules) => events.push({ call: "partial", asset, rules: partRules }),
    };
    const done = scanner.scan({ team: "org_scanner", assets, rules: [...rules] }, recorder);
    return { done, events, wanted, lines };
  }

  /** What the recorder saw after the repo's read in part began. */
  const sawInPart = (events: readonly Event[]) =>
    events
      .slice(events.findIndex(({ call }) => call === "partial"))
      .flatMap((event) => (event.call === "saw" ? [event.observation] : []));

  it("reports blanket-bash-allow and mcp-server-unpinned at the tree's settings files, covering the six Rules only", async () => {
    const { done, events, wanted } = await scanInTwoPasses(TREE);
    await done;

    expect(events.filter(({ call }) => call === "partial")).toEqual([
      { call: "partial", asset: repo, rules: IN_PART },
    ]);
    const seen = sawInPart(events);
    expect(
      seen.map(({ rule_id, location }) => [rule_id, "path" in location && location.path]),
    ).toEqual(
      expect.arrayContaining([
        [BLANKET_BASH_ALLOW, ".claude/settings.json"],
        [MCP_SERVER_UNPINNED, ".mcp.json"],
        [SECRET_IN_AGENT_SETTINGS, ".claude/settings.json"],
        // A listed .cursorrules shows Cursor, whose Observation sits at the tool's fixed Location.
        [UNAPPROVED_AI_TOOL, ".cursor"],
      ]),
    );
    // The bypass mode in the settings file and the secret the tarball pass saw are left out: neither Rule ran in full.
    expect(seen.map(({ rule_id }) => rule_id).filter((rule) => !IN_PART.includes(rule))).toEqual(
      [],
    );
    expect(events.some(({ call }) => call === "skip")).toBe(false);
    // The tree read fetches the agent-settings files only.
    expect([".claude/settings.json", ".mcp.json", "src/config.ts"].map(wanted[0]!)).toEqual([
      true,
      true,
      false,
    ]);
  });

  it("reads the root settings file for the whole-repo Rules, and leaves them as they are when it's unread", async () => {
    const read = await scanInTwoPasses(TREE);
    await read.done;
    const unread = await scanInTwoPasses([
      { path: ".claude/settings.json", unread: true },
      { path: "CLAUDE.md", listed: true },
    ]);
    await unread.done;

    expect(sawInPart(read.events).map(({ rule_id }) => rule_id)).toContain(NO_RUNTIME_GUARD);
    expect(sawInPart(unread.events)).toEqual([]);
    expect(unread.events.filter(({ call }) => call === "unread")).toEqual([
      { call: "unread", asset: repo, path: ".claude/settings.json" },
      { call: "unread", asset: repo, path: ".claude/settings.json" },
    ]);
  });

  it("logs the read in part with counts only, never a path or a secret", async () => {
    const { done, lines } = await scanInTwoPasses(TREE);
    await done;

    expect(lines.map((line) => JSON.parse(line) as unknown)).toContainEqual(
      expect.objectContaining({
        severity: "WARNING",
        message: "guard scan: repo read in part, too large for its tarball",
        repo: repo.ref,
        partial: true,
        limit: "compressed",
        files: 4,
        unread: 0,
        observations: expect.any(Number),
      }),
    );
    for (const hidden of ["settings.json", ".mcp.json", "src/config.ts", AWS_KEY]) {
      expect(lines.join("")).not.toContain(hidden);
    }
  });

  it.each([
    ["truncated by GitHub", new TreeTooLarge("the tree", "truncated")],
    ["matching more files than it fetches", new TreeTooLarge("the tree", "matchedFiles")],
  ])(
    "skips the repo, as #1268 does, for a tree %s: no partial coverage, nothing seen",
    async (_name, tooLarge) => {
      const { done, events, lines } = await scanInTwoPasses(tooLarge);

      // Its one repo skipped, the Scan fails as #1268's does.
      await expect(done).rejects.toBeInstanceOf(RepoTooLarge);
      // What the tarball pass saw is dropped with the repo; nothing is seen after the skip.
      expect(events.map(({ call }) => call)).toEqual(["saw", "skip"]);
      expect(events[1]).toEqual({ call: "skip", asset: repo });
      expect(lines.map((line) => JSON.parse(line) as unknown)).toContainEqual(
        expect.objectContaining({
          message: "guard scan: repo skipped, too large to read; its Findings stay as they are",
          treeLimit: tooLarge.limit,
        }),
      );
    },
  );

  it("ends the Scan done when every repo was too large for its tarball but one was read through its tree", async () => {
    const both = await scanInTwoPasses(TREE, { assets: [repo, other] });
    await expect(both.done).resolves.toBeUndefined();

    const none = await scanInTwoPasses(new TreeTooLarge("the tree", "truncated"), {
      assets: [repo, other],
    });
    await expect(none.done).rejects.toBeInstanceOf(RepoTooLarge);
  });

  it("fails the Scan when the tree read fails, as a tarball failure does", async () => {
    const lost = new GitHubUnavailable("GitHub's tree", undefined, "GitHub's tree failed");
    const { done } = await scanInTwoPasses(lost);

    await expect(done).rejects.toBe(lost);
  });

  it("skips the repo, with no tree read, when the Scan's Rules hold none a tree read covers", async () => {
    const { done, events, wanted } = await scanInTwoPasses(TREE, {
      assets: [repo, other],
      rules: [SECRET_IN_REPO, PERMISSION_SKIP],
    });

    // Every repo skipped, the Scan fails as #1268's does.
    await expect(done).rejects.toBeInstanceOf(RepoTooLarge);
    expect(wanted).toEqual([]);
    expect(events.filter(({ call }) => call !== "saw")).toEqual([
      { call: "skip", asset: repo },
      { call: "skip", asset: other },
    ]);
  });

  it("runs only the Scan's own Rules on the tree", async () => {
    const { done, events } = await scanInTwoPasses(TREE, { rules: [MCP_SERVER_UNPINNED] });
    await done;

    expect(events.filter(({ call }) => call === "partial")).toEqual([
      { call: "partial", asset: repo, rules: [MCP_SERVER_UNPINNED] },
    ]);
    expect(sawInPart(events).map(({ rule_id }) => rule_id)).toEqual([MCP_SERVER_UNPINNED]);
  });
});
