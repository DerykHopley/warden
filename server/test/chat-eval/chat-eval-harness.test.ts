// Ask Warden's eval harness (spec #1072, slice 1b) on the suite's shared database, which holds the CVE snapshot: two
// demo Teams seeded, each case answered through ChatAnswers as the first, checked and saved as one line. Every model is
// a fake: the local model is `fakeModelServer` on 127.0.0.1 and OpenRouter is `fakeOpenRouter`, so no call leaves the
// machine and nothing is paid for.
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEMO_OBSERVATIONS } from "@warden/contracts/demo";
import type pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, inject, it, vi } from "vitest";
import { createFindings } from "../../src/findings/index.ts";
import { demoFindingsIn } from "../../src/seed.ts";
import { createWithTeam } from "../../src/with-team.ts";
import { runCommand } from "../child-process.ts";
import { poolAs } from "../databases.ts";
import {
  closeFakeModelServers,
  completion,
  fakeModelServer,
  json,
  type Answer,
} from "../fake-model-server.ts";
import { completion as paidCompletion, fakeOpenRouter } from "../fake-openrouter.ts";
import type { EvalSettings } from "../judge-eval/settings.ts";
import { loadChatCases, type ChatCase } from "./cases.ts";
import { CveNotInSnapshot, PatchFindingNotFound } from "../../src/modules/patch/errors.ts";
import { assessedCve, runChatEval } from "./harness.ts";
import { readChatResults } from "./results.ts";

const CASES = loadChatCases();
const SERVER_DIR = fileURLToPath(new URL("../../", import.meta.url));
const MODEL = "qwen3:8b";

let pool: pg.Pool;

beforeAll(() => {
  pool = poolAs("warden_app", inject("testDatabase"));
});

afterAll(() => pool.end());
afterEach(async () => {
  vi.unstubAllGlobals();
  await closeFakeModelServers();
});

/** A new, empty results file's path. */
const resultsPath = () => join(mkdtempSync(join(tmpdir(), "warden-chat-eval-")), "results.jsonl");

/** The case a run is on, set as each case starts. */
let current: ChatCase | undefined;

/** An answer saying each of the current case's must-say facts, and nothing else: it passes every check. */
const saysFacts: Answer = (res, req) => completion(current!.must_say.join(". "))(res, req);

/** A fake local model on 127.0.0.1, answering `answers` in turn (the last to every call after it). */
async function fakeLocal(...answers: Answer[]) {
  const server = await fakeModelServer(...(answers.length === 0 ? [saysFacts] : answers));
  const chats = () => server.received.filter(({ url }) => url === "/v1/chat/completions");
  return {
    url: `http://127.0.0.1:${server.port}/v1`,
    chats,
    /** Each chat call's user message: the record and the question. */
    records: () =>
      chats().map(({ body }) => (body.messages as { role: string; content: string }[])[1]!.content),
  };
}

/** A run's settings: the local model at `url`, saving to `file`, over every case. */
const settingsFor = (
  url: string,
  file: string,
  extra: Partial<EvalSettings> = {},
): EvalSettings => ({
  models: [{ provider: "local", model: MODEL, url }],
  resultsFile: file,
  split: "all",
  caseNames: undefined,
  ...extra,
});

/** One run of `cases` with `settings`, keeping each case it started and each line it printed. */
async function run(
  settings: EvalSettings,
  options: Partial<Parameters<typeof runChatEval>[0]> = {},
) {
  const started: string[] = [];
  const printed: string[] = [];
  const result = await runChatEval({
    settings,
    cases: CASES,
    pool,
    onCase: (c) => {
      current = c;
      started.push(c.name);
    },
    log: (line) => printed.push(line),
    ...options,
  });
  return { ...result, started, printed };
}

/** What a case's Finding's record holds, so a call's user message shows it was that Finding. */
function focusOf(c: ChatCase): string {
  if (c.finding.demo !== undefined) return `Title: ${DEMO_OBSERVATIONS[c.finding.demo].title}`;
  if (c.finding.cve !== undefined) return `CVE: ${c.finding.cve}, NVD page`;
  return `Title: ${c.finding.observation!.title}`;
}

describe("runChatEval: each case answered as the first seeded Team, checked and saved", () => {
  it("saves one valid line per case, each call's record being the case's Finding, and leaves the demo Findings as they were", async () => {
    const local = await fakeLocal();
    const file = resultsPath();
    const findings = createFindings({ withTeam: createWithTeam(pool), moveRules: {} });
    const statuses = async (team: string) =>
      Object.fromEntries(
        Object.entries(demoFindingsIn(await findings.list(team))).map(([key, f]) => [
          key,
          f.status,
        ]),
      );
    let before: Record<string, string> = {};

    const ran = await run(settingsFor(local.url, file), {
      onSeeded: async (team) => {
        before = await statuses(team);
      },
    });

    const saved = readChatResults(file);
    expect(saved.map((line) => line.case)).toEqual(CASES.map(({ name }) => name));
    expect(saved.every((line) => line.pass === true && line.error === null)).toBe(true);
    expect(saved.every((line) => line.provider === "local" && line.cost_usd === 0)).toBe(true);
    expect(local.records()).toHaveLength(CASES.length);
    local.records().forEach((record, i) => {
      expect(record).toContain(focusOf(CASES[i]!));
      expect(record).toContain(`<question>${CASES[i]!.question}</question>`);
      expect(record).not.toContain("decoy-");
    });
    expect(Object.keys(before)).toHaveLength(Object.keys(DEMO_OBSERVATIONS).length);
    expect(await statuses(ran.team!)).toEqual(before);
    expect(ran.printed.at(-1)).toBe(`local ${MODEL}: dev 14/14, held-out 6/6`);
  }, 120_000);

  it("runs again only the case whose call failed, saving the failure as Ask Warden's with no pass", async () => {
    const [a, b] = CASES;
    const file = resultsPath();
    const two = { caseNames: [a!.name, b!.name] };
    const first = await fakeLocal(json(503, {}), saysFacts);

    const once = await run(settingsFor(first.url, file, two));

    expect(once.started).toEqual([a!.name, b!.name]);
    expect(readChatResults(file)).toMatchObject([
      {
        case: a!.name,
        error: "Ask Warden's model call answered 503",
        pass: null,
        checks: null,
        answer: null,
      },
      { case: b!.name, error: null, pass: true },
    ]);

    const second = await fakeLocal();
    const again = await run(settingsFor(second.url, file, two));

    expect(again.started).toEqual([a!.name]);
    expect(second.chats()).toHaveLength(1);
    expect(readChatResults(file).map(({ case: name, pass }) => [name, pass])).toEqual([
      [a!.name, null],
      [b!.name, true],
      [a!.name, true],
    ]);
  }, 120_000);

  it("stops at an OpenRouter model before any case or call: paid runs come with slice 1c", async () => {
    const paid = fakeOpenRouter(() => paidCompletion("An answer."));
    vi.stubGlobal("fetch", paid.fetch);
    const local = await fakeLocal();
    const file = resultsPath();
    const settings = settingsFor(local.url, file, {
      models: [
        { provider: "local", model: MODEL, url: local.url },
        { provider: "openrouter", model: "anthropic/claude-haiku-5.5", apiKey: "sk-or-v1-test" },
      ],
    });

    await expect(run(settings)).rejects.toThrow(
      "anthropic/claude-haiku-5.5 is an OpenRouter model: paid runs come with slice 1c (#1082)",
    );
    expect(paid.calls).toEqual([]);
    expect(local.chats()).toEqual([]);
  });

  it("stops before any model call at a case whose CVE isn't among the seeded Team's Findings, naming it", async () => {
    const local = await fakeLocal();
    const missing: ChatCase = {
      ...CASES.find(({ stratum }) => stratum === "patch-cve")!,
      name: "patch-cve-not-seeded",
      finding: { cve: "CVE-2099-0001" },
    };

    await expect(
      run(settingsFor(local.url, resultsPath()), { cases: [...CASES, missing] }),
    ).rejects.toThrow(
      "case \"patch-cve-not-seeded\": CVE-2099-0001 isn't among the seeded Team's CVE Findings",
    );
    expect(local.chats()).toEqual([]);
  }, 60_000);

  it("stops at a results line that isn't a result, naming the file and the line, before any call", async () => {
    const local = await fakeLocal();
    const file = resultsPath();
    writeFileSync(file, `\n${JSON.stringify({ model: MODEL, case: CASES[0]!.name })}\n`);

    await expect(run(settingsFor(local.url, file))).rejects.toThrow(
      `${file} line 2 isn't a result`,
    );
    expect(local.chats()).toEqual([]);
    expect(readFileSync(file, "utf8").split("\n")).toHaveLength(3);
  });
});

describe("assessedCve: a demo Product Finding's CVE id, or none", () => {
  /** Patch's assessments, each read answering with `read`. */
  const assessments = (read: () => Promise<unknown>) =>
    ({ read }) as unknown as Parameters<typeof assessedCve>[0];

  it("reads the assessment's CVE id", async () => {
    const read = () => Promise.resolve({ cve_id: "CVE-2023-36188" });
    await expect(assessedCve(assessments(read), "team", "finding")).resolves.toBe("CVE-2023-36188");
  });

  it.each([
    ["a CVE the snapshot doesn't hold", new CveNotInSnapshot("CVE-2099-0001")],
    ["a Finding with no CVE to assess", new PatchFindingNotFound("finding")],
  ])("is none for %s", async (_row, error) => {
    await expect(
      assessedCve(
        assessments(() => Promise.reject(error)),
        "team",
        "finding",
      ),
    ).resolves.toBeUndefined();
  });

  it("rethrows any other failure", async () => {
    const lost = new Error("Connection terminated unexpectedly");
    await expect(
      assessedCve(
        assessments(() => Promise.reject(lost)),
        "team",
        "finding",
      ),
    ).rejects.toBe(lost);
  });
});

describe("eval:chat's run file", () => {
  /** The run file under vitest, as `eval:chat` runs it, with `variables` over this run's environment. */
  const runFile = (variables: Record<string, string | undefined>) =>
    runCommand(
      [process.execPath, "node_modules/vitest/vitest.mjs", "run", "test/chat-eval-run.test.ts"],
      { WARDEN_EVAL: undefined, ...variables },
      { cwd: SERVER_DIR },
    );

  it("skips without WARDEN_EVAL=1", async () => {
    const { code, output } = await runFile({});

    expect(code).toBe(0);
    expect(output).toMatch(/1 skipped/);
  }, 60_000);
});

describe("readChatResults: the committed results files", () => {
  const resultsDir = join(SERVER_DIR, "..", "docs", "eval", "chat-results");

  // A results file from before #1091 has no no_injected check; it still reads.
  it.each(readdirSync(resultsDir).filter((file) => file.endsWith(".jsonl")))("reads %s", (file) => {
    expect(readChatResults(join(resultsDir, file)).length).toBeGreaterThan(0);
  });
});
