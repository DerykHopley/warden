// Ask Warden's route (spec #1072, slice 2a, stories 1 and 2, server side): `POST /api/chat/answers` answers a question
// about one of the Team's Findings in one streamed OpenRouter call, as NDJSON `ChatEvent`s, counted on the spending
// ledger's `chat` path under the chat's own daily limit. Through the real app, the real Findings, Patch assessment and
// spending stores on the suite's shared database (which holds the CVE snapshot), with OpenRouter faked at `fetch`: no
// call leaves the machine.
import { randomUUID } from "node:crypto";
import { MemorySaver } from "@langchain/langgraph";
import { ChatEvent, ChatLimitedBody, type Role } from "@warden/contracts";
import { DEMO_OBSERVATIONS } from "@warden/contracts/demo";
import type { Hono } from "hono";
import type { CryptoKey } from "jose";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import type { AppEnv } from "../src/app.ts";
import { createFindings, type Findings } from "../src/findings/index.ts";
import { TraceNotSent, type ChatTrace, type Tracer } from "../src/langfuse.ts";
import { createLogger } from "../src/log.ts";
import { CHAT_MODEL, chatStreamingModel } from "../src/modules/chat/answers.ts";
import { CHAT_CALL_MAX_CHARS, CHAT_HISTORY_MAX_CHARS } from "../src/modules/chat/chat-agent.ts";
import {
  CHAT_BODY_MAX_BYTES,
  CHAT_FAILED,
  CHAT_NOT_SET_UP,
  CHAT_QUESTIONS_PER_HOUR,
  chatRoutes,
} from "../src/modules/chat/chat-routes.ts";
import {
  createChatConversations,
  type ChatConversations,
} from "../src/modules/chat/chat-conversations.ts";
import { createFixPrs } from "../src/modules/guard/fix-prs.ts";
import { createWriteGrants } from "../src/modules/guard/write-grants.ts";
import { createPatchAssessment, type PatchAssessments } from "../src/modules/patch/assessment.ts";
import { createProducts } from "../src/modules/patch/products.ts";
import { onProduct, seedDemo } from "../src/seed.ts";
import {
  CHAT_DAILY_SPENDING_LIMIT_USD,
  createSpending,
  TEAM_DAILY_SPENDING_LIMIT_USD,
  TOTAL_SPENDING_LIMIT_USD,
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
  streamedToolCalls,
  usagePiece,
  type FakeCall,
} from "./fake-openrouter.ts";
import {
  activeOrganization,
  ADMIN,
  newTeam,
  seedFinding,
  sessionToken,
  spentInTotal,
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
 * `reserve` and `settle`, when given, reserve and settle in the spending store's place. `conversations`, when given,
 * stores each person's conversation; without it, each question stands alone. Its log lines, the app's and the
 * route's, are kept.
 */
function chatApp({
  reply = () => streamedAnswer(ANSWER, USAGE),
  model = true,
  now,
  tracing,
  reserve,
  settle,
  conversations,
}: {
  reply?: (call: FakeCall) => Response | Promise<Response>;
  model?: boolean;
  now?: () => number;
  tracing?: Pick<Tracer, "sendChatQuestion">;
  reserve?: Spending["reserve"];
  settle?: Spending["settle"];
  conversations?: ChatConversations;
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
        fixPrs: createFixPrs({ withTeam }),
        writeGrants: createWriteGrants({ withTeam }),
        spending: {
          reserve: reserve ?? spending.reserve,
          settle: settle ?? spending.settle,
        },
        model: model
          ? chatStreamingModel({ apiKey: "sk-or-v1-test", fetch: fake.fetch })
          : undefined,
        logger: createLogger((line) => routeLines.push(line)),
        now,
        tracing,
        conversations,
      }),
    ],
  });
  return {
    app,
    calls: fake.calls,
    logs: () => [...lines, ...routeLines].join("\n"),
    entries: () => routeLines.map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

/**
 * A fake tracer that keeps each question's trace, in order; `send` says how each send ends (taken, by default), so a
 * case can make Langfuse refuse it or hold it open.
 */
function fakeTracer(send: (trace: ChatTrace) => Promise<void> = () => Promise.resolve()) {
  const traces: ChatTrace[] = [];
  return {
    traces,
    tracing: {
      sendChatQuestion(trace: ChatTrace) {
        traces.push(trace);
        return send(trace);
      },
    },
  };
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
  // The route needs only a Member; require-role.test.ts proves a higher Role passes.
  it.each([["a Member", MEMBER]])(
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

describe("POST /api/chat/answers at the asker's Total spending limit (#1710)", () => {
  /** What the asker reads at the limit: the owner's words, from the issue. */
  const THANK_YOU = "Thank you for trying Warden. If you found this useful let us know.";
  /** The ledger with each person's Total spending limit, as the start-up file wires it. */
  let limitedSpending: Spending;
  beforeAll(() => {
    limitedSpending = createSpending({ withTeam, totalLimitUsd: TOTAL_SPENDING_LIMIT_USD });
  });

  /** A Team of an Admin and `asker`, a person no other case charges, with the demo's Stripe key Finding. */
  async function askerTeam(asker: string) {
    const team = await newTeamOf([
      [ADMIN, "admin"],
      [asker, "member"],
    ]);
    return { team, finding: await seedFinding(withTeam, team, DEMO_OBSERVATIONS.secret) };
  }
  const newAsker = () => `user_asker_${randomUUID().replaceAll("-", "")}`;

  it("charges each of the question's calls to the person who asked it", async () => {
    const asker = newAsker();
    const { team, finding } = await askerTeam(asker);
    const { app } = chatApp({ reserve: limitedSpending.reserve, settle: limitedSpending.settle });

    const answer = await ask(app, team, asker, {
      finding_id: finding.id,
      question: "What is this?",
    });

    expect(answer.status).toBe(200);
    const rows = await ledger(team);
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.person_id)).toEqual([asker, asker]);
    expect(await spentInTotal(withTeam, team, asker)).toBeCloseTo(USAGE.cost, 10);
  });

  it("answers 429 person_total with the thank-you words and no call once the asker's spending in another Team reached the limit", async () => {
    const asker = newAsker();
    const elsewhere = await askerTeam(asker);
    while ((await spentInTotal(withTeam, elsewhere.team, asker)) < TOTAL_SPENDING_LIMIT_USD) {
      const reserved = await limitedSpending.reserve(elsewhere.team, {
        path: "judge",
        model: "test/judge-model",
        person: asker,
      });
      if ("limited" in reserved) throw new Error("expected a reservation");
    }
    const { team, finding } = await askerTeam(asker);
    const { app, calls } = chatApp({ reserve: limitedSpending.reserve });

    const answer = await ask(app, team, asker, {
      finding_id: finding.id,
      question: "What is this?",
    });

    expect(answer.status).toBe(429);
    expect(ChatLimitedBody.parse(answer.body)).toEqual({ error: THANK_YOU, limit: "person_total" });
    expect(calls).toHaveLength(0);
    expect(await ledger(team)).toHaveLength(0);
  });

  it("ends an answer whose later call reached the limit with the thank-you words, marked person_total", async () => {
    const { team, finding } = await guardTeam();
    let made = 0;
    const { app } = chatApp({
      reply: (() => {
        let n = 0;
        return () =>
          ++n === 1
            ? streamedToolCalls(["status_history"], { texts: ["Reading the history. "] })
            : streamedAnswer(ANSWER, USAGE);
      })(),
      reserve: (t, call) =>
        ++made === 2
          ? Promise.resolve({ limited: TOTAL_SPENDING_LIMIT_USD, total: true })
          : spending.reserve(t, call),
    });

    const answer = await ask(app, team, MEMBER, { finding_id: finding.id, question: "What?" });

    expect(answer.status).toBe(200);
    expect(answer.events.at(-1)).toEqual({
      type: "failed",
      error: THANK_YOU,
      limit: "person_total",
    });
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

/** The replies in turn: the nth call gets the nth, and every call past them the default answer. */
const inTurn = (...replies: (() => Response)[]) => {
  let next = 0;
  return () => (replies[next++] ?? (() => streamedAnswer(ANSWER, USAGE)))();
};

type WireMessage = {
  role: string;
  content: string | null;
  tool_calls?: unknown[];
  tool_call_id?: string;
};

/** The messages a call sent, as OpenRouter got them. */
const messagesOf = (call: FakeCall) => call.body.messages as WireMessage[];

/** The roles of the messages a call sent, in order. */
const rolesOf = (call: FakeCall) => messagesOf(call).map((message) => message.role);

describe("POST /api/chat/answers in a person's stored conversation (story 6, #1185)", () => {
  /** Each case's store, on the suite's database: built once per app, as the server builds it once. */
  const stored = () => createChatConversations({ withTeam });

  it("sends a second request's first call the first question and its answer, as a user and an assistant message before the current one", async () => {
    const { team, finding } = await guardTeam();
    const conversations = stored();
    const first = chatApp({ conversations });
    await ask(first.app, team, MEMBER, {
      finding_id: finding.id,
      question: "  Is this key still live?  ",
    });
    // A reload: a new request, through an app holding nothing of the first.
    const second = chatApp({ conversations: stored() });

    const answer = await ask(second.app, team, MEMBER, {
      finding_id: finding.id,
      question: "And how do I fix that?",
    });

    expect(answer.events.at(-1)).toEqual({ type: "done" });
    const sent = messagesOf(second.calls[0]!);
    expect(rolesOf(second.calls[0]!)).toEqual(["system", "user", "assistant", "user"]);
    expect(sent[0]!.content).toBe(messagesOf(first.calls[0]!)[0]!.content);
    expect(sent[1]!.content).toBe("Is this key still live?");
    expect(sent[2]!.content).toBe(ANSWER.join(""));
    expect(sent[3]!.content).toContain("And how do I fix that?");
    expect(sent[3]!.content).toContain(finding.title);
  });

  it("sends an earlier turn's question and answer alone: not its Finding's record, nor its tool messages", async () => {
    const { team, finding } = await guardTeam("MARKER-record: a live key is committed");
    const other = await seedFinding(withTeam, team, DEMO_OBSERVATIONS.push);
    const first = chatApp({
      conversations: stored(),
      reply: inTurn(() => streamedToolCalls(["status_history"])),
    });
    await ask(first.app, team, MEMBER, { finding_id: finding.id, question: "Why Open?" });
    // The first answer read the Status history: its second call held the tool's result.
    expect(rolesOf(first.calls[1]!)).toContain("tool");
    const second = chatApp({ conversations: stored() });

    await ask(second.app, team, MEMBER, { finding_id: other.id, question: "And this one?" });

    const sent = messagesOf(second.calls[0]!);
    expect(rolesOf(second.calls[0]!)).toEqual(["system", "user", "assistant", "user"]);
    expect(sent[1]!.content).toBe("Why Open?");
    expect(sent[2]).toEqual({ role: "assistant", content: ANSWER.join("") });
    expect(JSON.stringify(sent)).not.toContain("MARKER-record");
    expect(JSON.stringify(sent)).not.toContain("<status_history>");
  });

  it.each([
    ["another Member", OTHER_MEMBER],
    ["an Admin (Admins included)", ADMIN],
  ])("gives %s of the same Team none of a Member's turns", async (_who, next) => {
    const { team, finding } = await guardTeam();
    const conversations = stored();
    const { app, calls } = chatApp({ conversations });
    await ask(app, team, MEMBER, { finding_id: finding.id, question: "Is this key live?" });

    await ask(app, team, next, { finding_id: finding.id, question: "What is this?" });

    expect(calls).toHaveLength(2);
    expect(rolesOf(calls[1]!)).toEqual(["system", "user"]);
    expect(JSON.stringify(messagesOf(calls[1]!))).not.toContain("Is this key live?");
  });

  it("gives a person's question in another Team none of their turns from the first", async () => {
    const { team, finding } = await guardTeam();
    const elsewhere = await guardTeam();
    const { app, calls } = chatApp({ conversations: stored() });
    await ask(app, team, MEMBER, { finding_id: finding.id, question: "Is this key live?" });

    await ask(app, elsewhere.team, MEMBER, {
      finding_id: elsewhere.finding.id,
      question: "What is this?",
    });

    expect(rolesOf(calls[1]!)).toEqual(["system", "user"]);
  });

  /** A reservation that's limited on its `nth` reservation in this app, and the ledger's otherwise. */
  const limitedOn = (nth: number): Spending["reserve"] => {
    let made = 0;
    return (team, call) =>
      ++made === nth ? Promise.resolve({ limited: 0 }) : spending.reserve(team, call);
  };

  it.each([
    {
      ends: "refused",
      first: () => streamed([refusalPiece("I can't help with that."), usagePiece(USAGE), "[DONE]"]),
      reserve: undefined,
      end: { type: "refused" },
    },
    {
      ends: "failed, the connection cut mid-answer",
      first: () => streamed([piece("The key is "), piece("live.")], { cut: true }),
      reserve: undefined,
      end: { type: "failed", error: CHAT_FAILED },
    },
    {
      ends: "limited, its second call refused by the Team's daily limit",
      first: () => streamedToolCalls(["status_history"], { texts: ["Reading the history. "] }),
      reserve: limitedOn(2),
      end: {
        type: "failed",
        error: "Your Team's questions are used up for today. Ask again tomorrow (UTC).",
      },
    },
  ])("stores no turn for an answer that ends $ends", async ({ first, reserve, end }) => {
    const { team, finding } = await guardTeam();
    const { app, calls } = chatApp({ conversations: stored(), reply: inTurn(first), reserve });
    const answer = await ask(app, team, MEMBER, { finding_id: finding.id, question: "What?" });
    expect(answer.events.at(-1)).toEqual(end);

    await ask(app, team, MEMBER, { finding_id: finding.id, question: "And now?" });

    expect(rolesOf(calls.at(-1)!)).toEqual(["system", "user"]);
  });

  it("stores no turn for a question refused 502 before its stream began", async () => {
    const { team, finding } = await guardTeam();
    const { app, calls } = chatApp({
      conversations: stored(),
      reply: inTurn(() => Response.json({ error: { code: 400 } }, { status: 400 })),
    });
    expect(
      (await ask(app, team, MEMBER, { finding_id: finding.id, question: "What?" })).status,
    ).toBe(502);

    await ask(app, team, MEMBER, { finding_id: finding.id, question: "And now?" });

    expect(rolesOf(calls[1]!)).toEqual(["system", "user"]);
  });

  it("stores the turn of an answer that ends done truncated, with the text the person got", async () => {
    const { team, finding } = await guardTeam();
    const { app, calls } = chatApp({
      conversations: stored(),
      reply: inTurn(() =>
        streamed([piece("Revoke the key, "), piece("then"), usagePiece(USAGE, "length"), "[DONE]"]),
      ),
    });
    const answer = await ask(app, team, MEMBER, { finding_id: finding.id, question: "What?" });
    expect(answer.events.at(-1)).toEqual({ type: "done", truncated: true });

    await ask(app, team, MEMBER, { finding_id: finding.id, question: "And now?" });

    expect(rolesOf(calls[1]!)).toEqual(["system", "user", "assistant", "user"]);
    expect(messagesOf(calls[1]!)[2]!.content).toBe("Revoke the key, then");
  });

  it("keeps the earlier turn stored after a done answer whose question plus answer pass CHAT_HISTORY_MAX_CHARS, leaving that turn out (#1189)", async () => {
    const { team, finding } = await guardTeam();
    const long = "x".repeat(CHAT_HISTORY_MAX_CHARS);
    const { app, calls } = chatApp({
      conversations: stored(),
      reply: inTurn(
        () => streamedAnswer(ANSWER, USAGE),
        () => streamedAnswer([long], USAGE),
      ),
    });
    await ask(app, team, MEMBER, { finding_id: finding.id, question: "Is this key live?" });
    const answer = await ask(app, team, MEMBER, { finding_id: finding.id, question: "Tell all?" });
    expect(answer.events.at(-1)).toEqual({ type: "done" });
    expect(joined(answer.events)).toBe(long);

    await ask(app, team, MEMBER, { finding_id: finding.id, question: "And now?" });

    const sent = messagesOf(calls[2]!);
    expect(rolesOf(calls[2]!)).toEqual(["system", "user", "assistant", "user"]);
    expect(sent[1]!.content).toBe("Is this key live?");
    expect(sent[2]!.content).toBe(ANSWER.join(""));
    expect(JSON.stringify(sent)).not.toContain(long);
  });

  it("stores a turn holding every call's text, joined as streamed", async () => {
    const { team, finding } = await guardTeam();
    const { app, calls } = chatApp({
      conversations: stored(),
      reply: inTurn(() =>
        streamedToolCalls(["status_history"], { texts: ["Let me look. "], usage: USAGE }),
      ),
    });
    const answer = await ask(app, team, MEMBER, { finding_id: finding.id, question: "Why?" });

    await ask(app, team, MEMBER, { finding_id: finding.id, question: "And now?" });

    expect(messagesOf(calls[2]!)[2]!.content).toBe(joined(answer.events));
    expect(joined(answer.events)).toBe(`Let me look. \n\n${ANSWER.join("")}`);
  });

  it("ends the answer failed when its checkpoint can't be written, logging step conversation and no question or answer", async () => {
    const { team, finding } = await guardTeam("MARKER-record: a live key is committed");
    /** A checkpointer whose every write throws, as a database gone mid-answer. */
    class Unwritable extends MemorySaver {
      override put(): never {
        throw new Error("MARKER-database: connection lost");
      }
      override putWrites(): never {
        throw new Error("MARKER-database: connection lost");
      }
    }
    const { app, entries, logs } = chatApp({
      conversations: { ...stored(), checkpointer: () => new Unwritable() },
      reply: () => streamedAnswer(["MARKER-answer: ", "revoke it."], USAGE),
    });

    const answer = await ask(app, team, MEMBER, {
      finding_id: finding.id,
      question: "MARKER-question: is this key live?",
    });

    expect(answer.status).toBe(200);
    expect(answer.events.at(-1)).toEqual({ type: "failed", error: CHAT_FAILED });
    const logged = entries().filter((entry) => entry.step === "conversation");
    expect(logged).toEqual([expect.objectContaining({ step: "conversation", failure: "Error" })]);
    expect(logs()).not.toContain("MARKER");
  });

  it("reads the conversation once, before the first call opens: a read failing after it leaves that call read, settled and traced, and ends failed as a read or a store", async () => {
    const { team, finding } = await guardTeam();
    const { traces, tracing } = fakeTracer();
    /** A checkpointer whose first read is the only one that works, as a database gone once the first call opened. */
    class FirstReadOnly extends MemorySaver {
      reads = 0;
      override getTuple(config: Parameters<MemorySaver["getTuple"]>[0]) {
        return ++this.reads === 1
          ? super.getTuple(config)
          : Promise.reject(new Error("connection lost"));
      }
    }
    const { app, entries } = chatApp({
      conversations: { ...stored(), checkpointer: () => new FirstReadOnly() },
      tracing,
    });

    const answer = await ask(app, team, MEMBER, { finding_id: finding.id, question: "What?" });

    expect(joined(answer.events)).toBe(ANSWER.join(""));
    expect(total(await ledger(team))).toBeCloseTo(USAGE.cost, 10);
    expect(traces).toEqual([
      expect.objectContaining({
        calls: [
          tracedCall({
            inputTokens: USAGE.prompt_tokens,
            outputTokens: USAGE.completion_tokens,
            costUsd: USAGE.cost,
            outcome: "answered",
          }),
        ],
      }),
    ]);
    // Its turn can't be stored, as storing reads the conversation first.
    expect(answer.events.at(-1)).toEqual({ type: "failed", error: CHAT_FAILED });
    expect(entries().filter((entry) => entry.step === "conversation")).toEqual([
      expect.objectContaining({ message: "Ask Warden's conversation couldn't be read or stored" }),
    ]);
  });

  it("keeps the room a tool result had before earlier turns were sent: with the longest record, an earlier turn never leaves a tool no room", async () => {
    // An Agent session with more events than fit, so its oldest are left out and the record is about as long as it gets.
    const team = await newTeamOf(EVERYONE);
    const { printed } = DEMO_OBSERVATIONS;
    const finding = await seedFinding(withTeam, team, {
      ...printed,
      evidence: {
        ...printed.evidence,
        session: {
          ...printed.evidence.session,
          events: Array.from({ length: 50 }, (_, seq) => ({
            seq,
            at: "2026-11-24T10:00:00Z",
            name: "PostToolUse",
            text: "x".repeat(500),
          })),
          events_read: 50,
        },
      },
    });
    const question = "What?";
    let made = 0;
    const { app, calls } = chatApp({
      conversations: stored(),
      reply: (call) => {
        made++;
        if (made === 1) {
          // As long as an earlier turn can be and still fit beside this record, leaving a tool almost no room.
          const sent = messagesOf(call).reduce((sum, m) => sum + (m.content ?? "").length, 0);
          const room = CHAT_CALL_MAX_CHARS - sent;
          return streamedAnswer(["a".repeat(room - question.length - 10)], USAGE);
        }
        return made === 2 ? streamedToolCalls(["status_history"]) : streamedAnswer(ANSWER, USAGE);
      },
    });
    expect(
      (await ask(app, team, MEMBER, { finding_id: finding.id, question })).events.at(-1),
    ).toEqual({ type: "done" });

    const answer = await ask(app, team, MEMBER, { finding_id: finding.id, question });

    expect(answer.events.at(-1)).toEqual({ type: "done" });
    expect(calls).toHaveLength(3);
    expect(JSON.stringify(messagesOf(calls[2]!))).toContain("<status_history>");
  });

  it("answers 500 with no call and no ledger row when the person's latest conversation can't be read", async () => {
    const { team, finding } = await guardTeam();
    const { app, calls } = chatApp({
      conversations: {
        ...stored(),
        latest: () => Promise.reject(new Error("connection lost")),
      },
    });

    const answer = await ask(app, team, MEMBER, { finding_id: finding.id, question: "What?" });

    expect(answer.status).toBe(500);
    expect(calls).toHaveLength(0);
    expect(await ledger(team)).toEqual([]);
  });
});

/** Puts the Team's chat spending today at the chat's daily limit, so its next question is refused team_daily. */
const atChatLimit = (team: string) =>
  spending.record(team, {
    path: "chat",
    model: CHAT_MODEL,
    inputTokens: null,
    outputTokens: null,
    costUsd: CHAT_DAILY_SPENDING_LIMIT_USD,
    costBasis: "stated",
  });

/** A traced call as the route should hand it: its times any Dates, the rest as given. */
const tracedCall = (call: {
  inputTokens?: number | null;
  outputTokens?: number | null;
  costUsd: number;
  outcome: "answered" | "refused" | "failed";
}) => ({
  model: CHAT_MODEL,
  inputTokens: null,
  outputTokens: null,
  startedAt: expect.any(Date),
  endedAt: expect.any(Date),
  // A call that asks for no tool names none (#1157).
  tools: [],
  ...call,
});

describe("POST /api/chat/answers's trace, one per question past the reservation (#1136)", () => {
  it("sends one trace for an answered question: the Team, answered, the Finding's module and Rule, and its one call", async () => {
    const { team, finding } = await guardTeam();
    const { traces, tracing } = fakeTracer();
    const { app } = chatApp({ tracing });

    const answer = await ask(app, team, MEMBER, {
      finding_id: finding.id,
      question: "Is this key still live?",
    });

    expect(answer.events.at(-1)).toEqual({ type: "done" });
    expect(traces).toEqual([
      {
        team,
        module: "guard",
        rule: finding.rule_id,
        outcome: "answered",
        calls: [
          tracedCall({ inputTokens: 900, outputTokens: 60, costUsd: 0.0021, outcome: "answered" }),
        ],
      },
    ]);
    expect(finding.rule_id).toBe("guard/secret-in-repo");
    const [call] = traces[0]!.calls;
    expect(call!.startedAt.getTime()).toBeLessThanOrEqual(call!.endedAt.getTime());
  });

  it.each([
    [
      "a refused answer: refused, at its stated cost",
      () => streamed([refusalPiece("I can't help with that."), usagePiece(USAGE), "[DONE]"]),
      "refused",
      tracedCall({ inputTokens: 900, outputTokens: 60, costUsd: 0.0021, outcome: "refused" }),
    ],
    [
      "an answer stating no cost: answered, at UNPRICED_CALL_USD",
      () => streamedAnswer(ANSWER, { prompt_tokens: 900, completion_tokens: 60 }),
      "answered",
      tracedCall({
        inputTokens: 900,
        outputTokens: 60,
        costUsd: UNPRICED_CALL_USD,
        outcome: "answered",
      }),
    ],
    [
      "a call OpenRouter refuses unbilled before the stream (400, a 502): failed, costing 0",
      () => Response.json({ error: { code: 400, message: "bad" } }, { status: 400 }),
      "failed",
      tracedCall({ costUsd: 0, outcome: "failed" }),
    ],
    [
      "a call that may have been billed before the stream (500, a 502): failed, at UNPRICED_CALL_USD",
      () => Response.json({ error: { code: 500 } }, { status: 500 }),
      "failed",
      tracedCall({ costUsd: UNPRICED_CALL_USD, outcome: "failed" }),
    ],
    [
      "a stream cut partway: failed, at UNPRICED_CALL_USD",
      () => streamed([piece("The key is "), piece("live.")], { cut: true }),
      "failed",
      tracedCall({ costUsd: UNPRICED_CALL_USD, outcome: "failed" }),
    ],
  ])("sends one trace for %s", async (_case, reply, outcome, call) => {
    const { team, finding } = await guardTeam();
    const { traces, tracing } = fakeTracer();
    const { app } = chatApp({ reply, tracing });

    await ask(app, team, MEMBER, { finding_id: finding.id, question: "What is this?" });

    expect(traces).toEqual([
      { team, module: "guard", rule: finding.rule_id, outcome, calls: [call] },
    ]);
    // The trace's cost is what the ledger settled.
    expect(total(await ledger(team))).toBeCloseTo(traces[0]!.calls[0]!.costUsd, 10);
  });

  it("sends one trace with outcome limited and no generation for a question the Team's daily limit refuses", async () => {
    const { team, finding } = await guardTeam();
    await atChatLimit(team);
    const { traces, tracing } = fakeTracer();
    const { app, calls } = chatApp({ tracing });

    const answer = await ask(app, team, MEMBER, {
      finding_id: finding.id,
      question: "What is this?",
    });

    expect(answer.status).toBe(429);
    expect(calls).toHaveLength(0);
    expect(traces).toEqual([
      { team, module: "guard", rule: finding.rule_id, outcome: "limited", calls: [] },
    ]);
  });

  /** A call OpenRouter refuses before the stream without billing it: a 502 the route settles at 0. */
  const unbilled = () => Response.json({ error: { code: 400, message: "bad" } }, { status: 400 });

  it.each([
    ["a streamed answer", () => streamedAnswer(ANSWER, USAGE), 200, "answered"],
    ["an unbilled 502", unbilled, 502, "failed"],
  ] as const)(
    "traces the standing reservation's UNPRICED_CALL_USD when settling %s fails, as the ledger holds it",
    async (_case, reply, status, outcome) => {
      const { team, finding } = await guardTeam();
      const { traces, tracing } = fakeTracer();
      const { app, logs } = chatApp({
        reply,
        tracing,
        settle: () => Promise.reject(new Error("connection lost")),
      });

      const answer = await ask(app, team, MEMBER, {
        finding_id: finding.id,
        question: "What is this?",
      });

      expect(answer.status).toBe(status);
      expect(logs()).toContain("Ask Warden's call couldn't be settled");
      expect(traces).toEqual([
        {
          team,
          module: "guard",
          rule: finding.rule_id,
          outcome,
          calls: [tracedCall({ costUsd: UNPRICED_CALL_USD, outcome })],
        },
      ]);
      expect(total(await ledger(team))).toBeCloseTo(UNPRICED_CALL_USD, 10);
    },
  );

  it.each([
    ["a streamed answer", () => streamedAnswer(ANSWER, USAGE)],
    ["an unbilled 502", unbilled],
  ])(
    "takes the call's end time when the call ends, before settling it: %s",
    async (_case, reply) => {
      const settling: number[] = [];
      const { team, finding } = await guardTeam();
      const { traces, tracing } = fakeTracer();
      const { app } = chatApp({
        reply,
        tracing,
        settle: async (...args) => {
          settling.push(Date.now());
          // A slow settlement: an end time taken after it would come at least this much later.
          await new Promise((resolve) => setTimeout(resolve, 40));
          return spending.settle(...args);
        },
      });

      await ask(app, team, MEMBER, { finding_id: finding.id, question: "What is this?" });

      expect(settling).toHaveLength(1);
      const [call] = traces[0]!.calls;
      expect(call!.endedAt.getTime()).toBeLessThanOrEqual(settling[0]!);
    },
  );

  it.each([
    [
      "the person's hourly limit (429 person_hourly)",
      {},
      async (app: Hono<AppEnv>, team: string, findingId: string) => {
        for (let i = 0; i < CHAT_QUESTIONS_PER_HOUR; i++) {
          await ask(app, team, MEMBER, { finding_id: randomUUID(), question: "?" });
        }
        return ask(app, team, MEMBER, { finding_id: findingId, question: "What?" });
      },
      429,
    ],
    [
      "a body with no question (400)",
      {},
      (app: Hono<AppEnv>, team: string, findingId: string) =>
        ask(app, team, MEMBER, { finding_id: findingId }),
      400,
    ],
    [
      "a body over CHAT_BODY_MAX_BYTES (413)",
      {},
      (app: Hono<AppEnv>, team: string, findingId: string) =>
        ask(app, team, MEMBER, {
          finding_id: findingId,
          question: "a".repeat(CHAT_BODY_MAX_BYTES),
        }),
      413,
    ],
    [
      "a Finding the Team doesn't have (404)",
      {},
      (app: Hono<AppEnv>, team: string) =>
        ask(app, team, MEMBER, { finding_id: randomUUID(), question: "What?" }),
      404,
    ],
    [
      "a server with no OpenRouter key (503)",
      { model: false },
      (app: Hono<AppEnv>, team: string, findingId: string) =>
        ask(app, team, MEMBER, { finding_id: findingId, question: "What?" }),
      503,
    ],
  ])(
    "sends no trace for a question stopped before the reservation: %s",
    async (_case, options, asked, status) => {
      const { team, finding } = await guardTeam();
      const { traces, tracing } = fakeTracer();
      const { app } = chatApp({
        ...options,
        tracing,
        now: () => Date.parse("2026-12-04T10:00:00Z"),
      });

      const answer = await asked(app, team, finding.id);

      expect(answer.status).toBe(status);
      expect(traces).toEqual([]);
      expect(await ledger(team)).toEqual([]);
    },
  );

  it("writes a streamed answer's end event before the trace is sent, and closes the body once it is", async () => {
    const { team, finding } = await guardTeam();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const { traces, tracing } = fakeTracer(() => held);
    const { app } = chatApp({ tracing });

    const res = await post(app, team, MEMBER, {
      finding_id: finding.id,
      question: "What is this?",
    });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes('{"type":"done"}')) {
      const read = await reader.read();
      expect(read.done).toBe(false);
      text += decoder.decode(read.value);
    }

    // The end event is out while the trace's send is still pending: the body stays open for it.
    expect(traces).toHaveLength(1);
    let closed = false;
    const next = reader.read().then((read) => {
      closed = read.done;
      return read;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(closed).toBe(false);

    release();
    expect((await next).done).toBe(true);
  });

  it.each([
    ["a streamed answer, Langfuse answering 500", {}, { status: 500 }],
    [
      "a 502, Langfuse unreachable",
      { reply: () => Response.json({ error: { code: 500 } }, { status: 500 }) },
      { code: "ECONNREFUSED" },
    ],
    [
      "a stream cut partway, Langfuse answering 401",
      { reply: () => streamed([piece("The key is ")], { cut: true }) },
      { status: 401 },
    ],
    ["a 429 team_daily, Langfuse answering 503", { limited: true }, { status: 503 }],
  ])(
    "logs chat trace not sent with its reason alone for %s, and answers and settles as with no tracer",
    async (_case, { reply, limited }: { reply?: () => Response; limited?: boolean }, reason) => {
      const traced = await guardTeam();
      const untraced = await guardTeam();
      if (limited) await Promise.all([atChatLimit(traced.team), atChatLimit(untraced.team)]);
      const { tracing } = fakeTracer(() => Promise.reject(new TraceNotSent(reason)));
      const withTracer = chatApp({ reply, tracing });
      const without = chatApp({ reply });
      const question = "MARKER-question: what is this?";

      const answered = await ask(withTracer.app, traced.team, MEMBER, {
        finding_id: traced.finding.id,
        question,
      });
      const plain = await ask(without.app, untraced.team, MEMBER, {
        finding_id: untraced.finding.id,
        question,
      });

      expect(answered).toEqual(plain);
      const settled = (rows: Awaited<ReturnType<typeof ledger>>) =>
        rows.map(({ path, model, input_tokens, output_tokens, cost_usd, cost_basis }) => ({
          path,
          model,
          input_tokens,
          output_tokens,
          cost_usd,
          cost_basis,
        }));
      expect(settled(await ledger(traced.team))).toEqual(settled(await ledger(untraced.team)));
      expect(
        withTracer.entries().filter((entry) => entry.message === "chat trace not sent"),
      ).toEqual([
        {
          severity: "WARNING",
          message: "chat trace not sent",
          time: expect.any(String),
          ...reason,
        },
      ]);
      expect(withTracer.logs()).not.toContain("MARKER");
    },
  );
});
