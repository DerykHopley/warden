// Ask Warden's route (spec #1072, slice 2a, stories 1 and 2, server side): `POST /api/chat/answers` answers a question
// about one of the Team's Findings in one streamed OpenRouter call, as NDJSON `ChatEvent`s, counted on the spending
// ledger's `chat` path under the chat's own daily limit. Through the real app, the real Findings, Patch assessment and
// spending stores on the suite's shared database (which holds the CVE snapshot), with OpenRouter faked at `fetch`: no
// call leaves the machine.
import { randomUUID } from "node:crypto";
import { ChatEvent, ChatLimitedBody, type Role } from "@warden/contracts";
import { DEMO_OBSERVATIONS } from "@warden/contracts/demo";
import type { Hono } from "hono";
import type { CryptoKey } from "jose";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import type { AppEnv } from "../src/app.ts";
import { createFindings, type Findings } from "../src/findings/index.ts";
import { createLogger } from "../src/log.ts";
import { CHAT_MODEL, chatStreamingModel } from "../src/modules/chat/answers.ts";
import {
  CHAT_BODY_MAX_BYTES,
  CHAT_FAILED,
  CHAT_NOT_SET_UP,
  CHAT_QUESTIONS_PER_HOUR,
  chatRoutes,
} from "../src/modules/chat/chat-routes.ts";
import { createPatchAssessment, type PatchAssessments } from "../src/modules/patch/assessment.ts";
import { createProducts } from "../src/modules/patch/products.ts";
import { onProduct, seedDemo } from "../src/seed.ts";
import {
  CHAT_DAILY_SPENDING_LIMIT_USD,
  createSpending,
  TEAM_DAILY_SPENDING_LIMIT_USD,
  UNPRICED_CALL_USD,
  type Spending,
} from "../src/spending.ts";
import { createWithTeam, type WithTeam } from "../src/with-team.ts";
import { poolAs } from "./databases.ts";
import {
  fakeOpenRouter,
  piece,
  refusalPiece,
  streamed,
  streamedAnswer,
  usagePiece,
  type FakeCall,
} from "./fake-openrouter.ts";
import {
  activeOrganization,
  ADMIN,
  newTeam,
  seedFinding,
  sessionToken,
  testApp,
  testKey,
} from "./helpers.ts";

let key: CryptoKey;
let publicPem: string;
let pool: pg.Pool;
let withTeam: WithTeam;
let findings: Findings;
let patchAssessments: PatchAssessments;
let spending: Spending;
/** A Team the demo seed filled. */
let seeded: string;

beforeAll(async () => {
  ({ privateKey: key, publicPem } = await testKey());
  // A seed holds one connection for its lock and uses another for its work.
  pool = poolAs("warden_app", inject("testDatabase"));
  withTeam = createWithTeam(pool);
  findings = createFindings({ withTeam, moveRules: {} });
  patchAssessments = createPatchAssessment({ findings, withTeam });
  spending = createSpending({ withTeam });
  seeded = await newTeamOf([[ADMIN, "admin"]]);
  expect((await seedDemo({ pool, team: seeded })).kind).toBe("seeded");
});

afterAll(() => pool.end());

const PATH = "/api/chat/answers";
const LEAD = "user_lead";
const MEMBER = "user_member";
const OTHER_MEMBER = "user_other_member";
const EVERYONE: [string, Role][] = [
  [ADMIN, "admin"],
  [LEAD, "lead"],
  [MEMBER, "member"],
  [OTHER_MEMBER, "member"],
];

/** The answer the fake streams by default, in three pieces. */
const ANSWER = ["The key is live. ", "Revoke it in Stripe, ", "then remove it from the file."];
/** The usage the fake states by default: its tokens and its cost. */
const USAGE = { prompt_tokens: 900, completion_tokens: 60, cost: 0.0021 };

const newTeamOf = (people: [string, Role][]) => newTeam(withTeam, people);

/** A Team with every Role in it and one Guard repo Finding, the demo's committed Stripe key; its id and the Finding. */
async function guardTeam(title = DEMO_OBSERVATIONS.secret.title) {
  const team = await newTeamOf(EVERYONE);
  const finding = await seedFinding(withTeam, team, { ...DEMO_OBSERVATIONS.secret, title });
  return { team, finding };
}

/**
 * The app with Ask Warden's route on the test database: its model is OpenRouter's, faked, answering each call with
 * `reply` (the default answer, streamed); without a model when `model` is false. `now` is the attempt limit's clock.
 * Its log lines, the app's and the route's, are kept.
 */
function chatApp({
  reply = () => streamedAnswer(ANSWER, USAGE),
  model = true,
  now,
}: {
  reply?: (call: FakeCall) => Response | Promise<Response>;
  model?: boolean;
  now?: () => number;
} = {}) {
  const fake = fakeOpenRouter(reply);
  const routeLines: string[] = [];
  const { app, lines } = testApp({
    publicPem,
    withTeam,
    moduleRoutes: [
      chatRoutes({
        findings,
        patchAssessments,
        spending,
        model: model
          ? chatStreamingModel({ apiKey: "sk-or-v1-test", fetch: fake.fetch })
          : undefined,
        logger: createLogger((line) => routeLines.push(line)),
        now,
      }),
    ],
  });
  return { app, calls: fake.calls, logs: () => [...lines, ...routeLines].join("\n") };
}

/** `body` posted to the route as `as` in Team `team` (signed out when `as` is null), answered as it came. */
async function post(app: Hono<AppEnv>, team: string, as: string | null, body: unknown) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (as !== null) {
    headers.Authorization = `Bearer ${await sessionToken(key, as, 60, activeOrganization(team))}`;
  }
  return app.request(PATH, {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

/** A whole answer: its status and Content-Type, and its body's events, each line checked against `ChatEvent`. */
async function ask(app: Hono<AppEnv>, team: string, as: string, body: unknown) {
  const res = await post(app, team, as, body);
  const text = await res.text();
  const events =
    res.headers.get("Content-Type") === "application/x-ndjson"
      ? text
          .split("\n")
          .filter((line) => line !== "")
          .map((line) => ChatEvent.parse(JSON.parse(line)))
      : [];
  return {
    status: res.status,
    contentType: res.headers.get("Content-Type"),
    retryAfter: res.headers.get("Retry-After"),
    body: events.length > 0 || text === "" ? undefined : (JSON.parse(text) as unknown),
    events,
  };
}

/** The joined text of a stream's `text` events. */
const joined = (events: ChatEvent[]) =>
  events.map((event) => (event.type === "text" ? event.text : "")).join("");

/** The Team's ledger rows, oldest first, read as that Team. */
const ledger = (team: string) =>
  withTeam(team, (tx) => tx.selectFrom("spending_ledger").selectAll().orderBy("id").execute());

/** The sum of the Team's ledger rows' cost, in dollars. */
const total = (rows: { cost_usd: string }[]) =>
  rows.reduce((sum, row) => sum + Number(row.cost_usd), 0);

/** The request body of the fake's one call. */
const onlyCall = (calls: FakeCall[]) => {
  expect(calls).toHaveLength(1);
  return calls[0]!.body;
};

/** The user message of the fake's one call. */
const userMessage = (calls: FakeCall[]) =>
  (onlyCall(calls).messages as { role: string; content: string }[]).find(
    (message) => message.role === "user",
  )!.content;

describe("POST /api/chat/answers answering a question (stories 1 and 2)", () => {
  it.each([
    ["a Member", MEMBER],
    ["a Lead", LEAD],
    ["an Admin", ADMIN],
  ])(
    "answers %s's question about the Team's Guard repo Finding as NDJSON: the streamed text, then done",
    async (_who, as) => {
      const { team, finding } = await guardTeam();
      const { app, calls } = chatApp();

      const answer = await ask(app, team, as, {
        finding_id: finding.id,
        question: "Is this key still live?",
      });

      expect(answer.status).toBe(200);
      expect(answer.contentType).toBe("application/x-ndjson");
      expect(answer.events.filter((event) => event.type === "text")).toHaveLength(3);
      expect(joined(answer.events)).toBe(ANSWER.join(""));
      expect(answer.events.at(-1)).toEqual({ type: "done" });
      expect(answer.events.filter((event) => event.type !== "text")).toHaveLength(1);
      expect(userMessage(calls)).toContain("Is this key still live?");
      expect(userMessage(calls)).toContain(finding.title);
    },
  );

  it("sends CHAT_MODEL, stream, max_tokens 1500 and the zero-data-retention routing in the call's body", async () => {
    const { team, finding } = await guardTeam();
    const { app, calls } = chatApp();

    await ask(app, team, MEMBER, { finding_id: finding.id, question: "What is this?" });

    const body = onlyCall(calls);
    expect(body).toEqual(
      expect.objectContaining({
        model: "anthropic/claude-haiku-5.5",
        stream: true,
        max_tokens: 1500,
        provider: expect.objectContaining({
          zdr: true,
          data_collection: "deny",
          require_parameters: true,
        }),
      }),
    );
    expect(CHAT_MODEL).toBe("anthropic/claude-haiku-5.5");
    expect(calls[0]!.url).toBe("https://openrouter.ai/api/v1/chat/completions");
  });

  it("sends a Patch Finding's CVE record, its fixed version included, and answers a fix question from the stream", async () => {
    // The demo Product's CVE Findings come from the snapshot, which records a fixed version; one that has one.
    const [demoProduct] = await createProducts({ withTeam }).list(seeded);
    const onDemo = (await findings.list(seeded)).filter((f) => onProduct(f, demoProduct?.id));
    const assessments = await Promise.all(onDemo.map((f) => patchAssessments.read(seeded, f.id)));
    const assessment = assessments.find((a) => a.fixed_version !== null)!;
    expect(assessment).toBeDefined();
    const fix = ["Upgrade to ", `${assessment.fixed_version}.`];
    const { app, calls } = chatApp({ reply: () => streamedAnswer(fix, USAGE) });

    const answer = await ask(app, seeded, ADMIN, {
      finding_id: assessment.finding_id,
      question: "How do I fix it?",
    });

    expect(userMessage(calls)).toContain(`CVE: ${assessment.cve_id}`);
    expect(userMessage(calls)).toContain(`Fixed version: ${assessment.fixed_version}`);
    expect(joined(answer.events)).toBe(fix.join(""));
    expect(answer.events.at(-1)).toEqual({ type: "done" });
  });

  it("sends the demo's lodash Finding's record, its CVE named, though the test snapshot doesn't hold that CVE", async () => {
    const lodash = (await findings.list(seeded)).find(
      (f) => f.location.kind === "dependency" && f.location.package === "lodash",
    )!;
    expect(lodash).toBeDefined();
    const { app, calls } = chatApp();

    const answer = await ask(app, seeded, ADMIN, {
      finding_id: lodash.id,
      question: "How do I fix it?",
    });

    expect(answer.status).toBe(200);
    expect(userMessage(calls)).toContain("CVE-2021-23337");
    expect(userMessage(calls)).toContain("lodash");
    expect(answer.events.at(-1)).toEqual({ type: "done" });
  });

  it("ends the stream with refused when the model refuses", async () => {
    const { team, finding } = await guardTeam();
    const { app } = chatApp({
      reply: () => streamed([refusalPiece("I can't help with that."), usagePiece(USAGE), "[DONE]"]),
    });

    const answer = await ask(app, team, MEMBER, {
      finding_id: finding.id,
      question: "What is this?",
    });

    expect(answer.status).toBe(200);
    expect(answer.events).toEqual([{ type: "refused" }]);
  });

  it("ends an answer cut off at its max_tokens cap with done marked truncated, so the panel can say so", async () => {
    const { team, finding } = await guardTeam();
    const { app } = chatApp({
      reply: () =>
        streamed([piece("Revoke the key, "), piece("then"), usagePiece(USAGE, "length"), "[DONE]"]),
    });

    const answer = await ask(app, team, MEMBER, {
      finding_id: finding.id,
      question: "What is this?",
    });

    expect(answer.status).toBe(200);
    expect(joined(answer.events)).toBe("Revoke the key, then");
    expect(answer.events.at(-1)).toEqual({ type: "done", truncated: true });
  });

  it("ends the stream with failed and its words when the connection is cut mid-answer, keeping the reservation", async () => {
    const { team, finding } = await guardTeam();
    const { app, calls } = chatApp({
      reply: () => streamed([piece("The key is "), piece("live.")], { cut: true }),
    });

    const answer = await ask(app, team, MEMBER, {
      finding_id: finding.id,
      question: "What is this?",
    });

    // A lost connection may take pieces not yet read with it, so only the end is certain.
    expect(answer.status).toBe(200);
    expect(answer.events.at(-1)).toEqual({ type: "failed", error: CHAT_FAILED });
    expect(answer.events.filter((event) => event.type !== "text")).toHaveLength(1);
    expect(CHAT_FAILED).toBe("Warden's model didn't finish this answer. Try again.");
    expect(calls).toHaveLength(1);
    const rows = await ledger(team);
    expect(rows).toEqual([expect.objectContaining({ path: "chat", cost_basis: "assumed" })]);
    expect(total(rows)).toBeCloseTo(UNPRICED_CALL_USD, 10);
  });
});

describe("POST /api/chat/answers's spending on the chat path", () => {
  it("leaves one reservation and one correction on the chat path, summing to the stream's stated cost", async () => {
    const { team, finding } = await guardTeam();
    const { app } = chatApp();

    await ask(app, team, MEMBER, { finding_id: finding.id, question: "What is this?" });

    const rows = await ledger(team);
    expect(rows).toEqual([
      expect.objectContaining({
        path: "chat",
        model: CHAT_MODEL,
        cost_usd: String(UNPRICED_CALL_USD),
        cost_basis: "assumed",
        corrects: null,
      }),
      expect.objectContaining({
        path: "chat",
        model: CHAT_MODEL,
        input_tokens: 900,
        output_tokens: 60,
        cost_basis: "stated",
        corrects: rows[0]!.id,
      }),
    ]);
    expect(total(rows)).toBeCloseTo(USAGE.cost, 10);
  });

  it("leaves the call unbilled when OpenRouter answers 400 before the stream, answering 502 with no retry", async () => {
    const { team, finding } = await guardTeam();
    const { app, calls } = chatApp({
      reply: () => Response.json({ error: { code: 400, message: "bad" } }, { status: 400 }),
    });

    const answer = await ask(app, team, MEMBER, {
      finding_id: finding.id,
      question: "What is this?",
    });

    expect(answer.status).toBe(502);
    expect(answer.body).toEqual({ error: CHAT_FAILED });
    expect(calls).toHaveLength(1);
    const rows = await ledger(team);
    expect(rows.map((row) => [row.path, row.cost_basis])).toEqual([
      ["chat", "assumed"],
      ["chat", "unbilled"],
    ]);
    expect(total(rows)).toBe(0);
  });

  it("makes one request for a call OpenRouter answers 500, never retried, and keeps its reservation", async () => {
    const { team, finding } = await guardTeam();
    const { app, calls } = chatApp({
      reply: () => Response.json({ error: { code: 500 } }, { status: 500 }),
    });

    const answer = await ask(app, team, MEMBER, {
      finding_id: finding.id,
      question: "What is this?",
    });

    expect(answer.status).toBe(502);
    expect(calls).toHaveLength(1);
    expect(total(await ledger(team))).toBeCloseTo(UNPRICED_CALL_USD, 10);
  });

  it("settles a call at the stream's stated cost when the person disconnects after the first text event", async () => {
    const { team, finding } = await guardTeam();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { app } = chatApp({
      reply: () =>
        streamed([
          piece("The key is "),
          { wait: gate },
          piece("live."),
          usagePiece(USAGE),
          "[DONE]",
        ]),
    });

    const res = await post(app, team, MEMBER, {
      finding_id: finding.id,
      question: "What is this?",
    });
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain('"type":"text"');
    await reader.cancel();
    release();

    await expect
      .poll(async () => (await ledger(team)).length, { timeout: 3_000, interval: 50 })
      .toBe(2);
    const rows = await ledger(team);
    expect(rows[1]).toEqual(expect.objectContaining({ cost_basis: "stated", path: "chat" }));
    expect(total(rows)).toBeCloseTo(USAGE.cost, 10);
  });

  it("answers 429 with limit team_daily and no call when the Team's chat spending today is at its limit, and the Judge still reserves", async () => {
    const { team, finding } = await guardTeam();
    await spending.record(team, {
      path: "chat",
      model: CHAT_MODEL,
      inputTokens: null,
      outputTokens: null,
      costUsd: CHAT_DAILY_SPENDING_LIMIT_USD,
      costBasis: "stated",
    });
    const { app, calls } = chatApp();

    const answer = await ask(app, team, MEMBER, {
      finding_id: finding.id,
      question: "What is this?",
    });

    expect(answer.status).toBe(429);
    expect(ChatLimitedBody.parse(answer.body)).toEqual({
      error: "Your Team's questions are used up for today. Ask again tomorrow (UTC).",
      limit: "team_daily",
    });
    expect(calls).toHaveLength(0);
    expect(await ledger(team)).toHaveLength(1);
    expect(await spending.reserve(team, { path: "judge", model: "test/judge-model" })).toEqual({
      id: expect.any(String),
    });
  });

  it("answers a question when the Team's Judge spending today is at the Judge's limit", async () => {
    const { team, finding } = await guardTeam();
    await spending.record(team, {
      path: "judge",
      model: "test/judge-model",
      inputTokens: null,
      outputTokens: null,
      costUsd: TEAM_DAILY_SPENDING_LIMIT_USD,
      costBasis: "stated",
    });
    const { app } = chatApp();

    const answer = await ask(app, team, MEMBER, {
      finding_id: finding.id,
      question: "What is this?",
    });

    expect(answer.status).toBe(200);
    expect(answer.events.at(-1)).toEqual({ type: "done" });
  });
});

describe("POST /api/chat/answers's refusals, each with no call and no reservation", () => {
  it("answers 404 for another Team's Finding id, the same body as an id no Team has", async () => {
    const teamA = await guardTeam();
    const teamB = await newTeamOf([[MEMBER, "member"]]);
    const { app, calls } = chatApp();

    const theirs = await ask(app, teamB, MEMBER, {
      finding_id: teamA.finding.id,
      question: "What is this?",
    });
    const no_ones = await ask(app, teamB, MEMBER, {
      finding_id: randomUUID(),
      question: "What is this?",
    });

    expect(theirs.status).toBe(404);
    expect(theirs.body).toEqual({ error: "No such Finding" });
    expect(no_ones).toEqual(theirs);
    expect(calls).toHaveLength(0);
    expect(await ledger(teamB)).toEqual([]);
    expect(await ledger(teamA.team)).toEqual([]);
  });

  it.each([
    ["a team field", (id: string) => ({ finding_id: id, question: "What?", team: "org_other" })],
    [
      "a Finding's text",
      (id: string) => ({ finding_id: id, question: "What?", finding: { title: "x" } }),
    ],
    ["no question", (id: string) => ({ finding_id: id })],
    ["no Finding id", () => ({ question: "What?" })],
    ["a body that isn't JSON", () => "not json"],
  ])("answers 400 for a body with %s", async (_case, bodyOf) => {
    const { team, finding } = await guardTeam();
    const { app, calls } = chatApp();

    const answer = await ask(app, team, MEMBER, bodyOf(finding.id));

    expect(answer.status).toBe(400);
    expect(answer.body).toEqual({ error: expect.any(String) });
    expect(calls).toHaveLength(0);
    expect(await ledger(team)).toEqual([]);
  });

  it.each([
    ["an empty question", "", "Type a question first"],
    ["a question of spaces", "  \n\t ", "Type a question first"],
    ["a question over 2,000 characters", "a".repeat(2_001), "at most 2000 characters"],
  ])("answers 400 for %s, saying why", async (_case, question, words) => {
    const { team, finding } = await guardTeam();
    const { app, calls } = chatApp();

    const answer = await ask(app, team, MEMBER, { finding_id: finding.id, question });

    expect(answer.status).toBe(400);
    expect(answer.body).toEqual({ error: expect.stringContaining(words) });
    expect(calls).toHaveLength(0);
    expect(await ledger(team)).toEqual([]);
  });

  it(`answers 413 for a body over ${CHAT_BODY_MAX_BYTES} bytes, before reading it whole, saying how long a question may be`, async () => {
    const { team, finding } = await guardTeam();
    const { app, calls } = chatApp();
    expect(CHAT_BODY_MAX_BYTES).toBe(64 * 1024);

    const answer = await ask(app, team, MEMBER, {
      finding_id: finding.id,
      question: "a".repeat(CHAT_BODY_MAX_BYTES),
    });

    expect(answer.status).toBe(413);
    expect(answer.body).toEqual({ error: "A question can be at most 2000 characters" });
    expect(calls).toHaveLength(0);
    expect(await ledger(team)).toEqual([]);
  });

  it("answers 401 with no bearer token", async () => {
    const { team, finding } = await guardTeam();
    const { app, calls } = chatApp();

    const res = await post(app, team, null, { finding_id: finding.id, question: "What?" });

    expect(res.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it(`answers a person's question past ${CHAT_QUESTIONS_PER_HOUR} in an hour 429 with Retry-After and limit person_hourly, and still answers another person in the Team`, async () => {
    const { team, finding } = await guardTeam();
    const start = Date.parse("2026-12-04T10:00:00Z");
    let clock = start;
    const { app, calls } = chatApp({ now: () => clock });

    // Counted before the Finding is read: refusals count.
    for (let i = 0; i < CHAT_QUESTIONS_PER_HOUR; i++) {
      clock = start + i * 60_000;
      const refused = await ask(app, team, MEMBER, { finding_id: randomUUID(), question: "?" });
      expect(refused.status).toBe(404);
    }
    clock = start + 30 * 60_000;
    const limited = await ask(app, team, MEMBER, { finding_id: finding.id, question: "What?" });
    const other = await ask(app, team, OTHER_MEMBER, {
      finding_id: finding.id,
      question: "What?",
    });

    expect(CHAT_QUESTIONS_PER_HOUR).toBe(20);
    expect(limited.status).toBe(429);
    expect(limited.retryAfter).toBe(String(30 * 60));
    expect(ChatLimitedBody.parse(limited.body)).toEqual({
      error: expect.any(String),
      limit: "person_hourly",
    });
    expect(other.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body.messages).toBeDefined();

    clock = start + 60 * 60_000;
    const nextHour = await ask(app, team, MEMBER, { finding_id: finding.id, question: "What?" });
    expect(nextHour.status).toBe(200);
  });

  it("answers 503 with its words and reserves nothing when the server has no OpenRouter key", async () => {
    const { team, finding } = await guardTeam();
    const { app } = chatApp({ model: false });

    const answer = await ask(app, team, MEMBER, {
      finding_id: finding.id,
      question: "What is this?",
    });

    expect(answer.status).toBe(503);
    expect(answer.body).toEqual({ error: "Ask Warden isn't set up on this Warden" });
    expect(CHAT_NOT_SET_UP).toBe("Ask Warden isn't set up on this Warden");
    expect(await ledger(team)).toEqual([]);
  });
});

describe("POST /api/chat/answers's logs", () => {
  it.each([
    [
      "a stream cut off mid-answer",
      () => streamed([piece("MARKER-answer: the key "), piece("is live.")], { cut: true }),
    ],
    [
      "an OpenRouter 500 before the stream",
      () => Response.json({ error: { code: 500 } }, { status: 500 }),
    ],
  ])(
    "logs a failed call's step and status for %s, never the question, the record or the answer",
    async (_case, reply) => {
      const { team, finding } = await guardTeam("MARKER-record: a live key is committed");
      const { app, logs } = chatApp({ reply });

      await ask(app, team, MEMBER, {
        finding_id: finding.id,
        question: "MARKER-question: is this key live?",
      });

      expect(logs()).toContain("Ask Warden's model call");
      expect(logs()).not.toContain("MARKER");
    },
  );
});
