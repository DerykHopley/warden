// Ask Warden's conversation routes (spec #1072, slice 4b, story 6, server side): `GET /api/chat/conversation` gives
// the asking person their latest conversation's stored turns, `POST /api/chat/conversations` ("New chat") starts a new
// one, and `DELETE /api/chat/conversations` ("Clear chat") deletes every one of theirs in the Team. The Team and the
// person come from the session alone, so no one reads or clears another person's conversation, Admins included.
// Through the real app and stores on the suite's shared database, with OpenRouter faked at `fetch`: no call leaves the
// machine. Each case has a Team of its own, so files running at once never meet.
import { ChatConversation, type Role } from "@warden/contracts";
import { DEMO_OBSERVATIONS } from "@warden/contracts/demo";
import type { Hono } from "hono";
import type { CryptoKey } from "jose";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import type { AppEnv } from "../src/app.ts";
import { createFindings, type Findings } from "../src/findings/index.ts";
import { createLogger } from "../src/log.ts";
import { chatStreamingModel } from "../src/modules/chat/answers.ts";
import {
  createChatConversations,
  type ChatConversations,
} from "../src/modules/chat/chat-conversations.ts";
import { CHAT_QUESTIONS_PER_HOUR, chatRoutes } from "../src/modules/chat/chat-routes.ts";
import { createFixPrs } from "../src/modules/guard/fix-prs.ts";
import { createWriteGrants } from "../src/modules/guard/write-grants.ts";
import { createPatchAssessment, type PatchAssessments } from "../src/modules/patch/assessment.ts";
import { createSpending, type Spending } from "../src/spending.ts";
import { createWithTeam, type WithTeam } from "../src/with-team.ts";
import { poolAs } from "./databases.ts";
import {
  fakeOpenRouter,
  piece,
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

beforeAll(async () => {
  ({ privateKey: key, publicPem } = await testKey());
  pool = poolAs("warden_app", inject("testDatabase"));
  withTeam = createWithTeam(pool);
  findings = createFindings({ withTeam, moveRules: {} });
  patchAssessments = createPatchAssessment({ findings, withTeam });
  spending = createSpending({ withTeam });
});

afterAll(() => pool.end());

const MEMBER = "user_member";
const OTHER_MEMBER = "user_other_member";
const EVERYONE: [string, Role][] = [
  [ADMIN, "admin"],
  [MEMBER, "member"],
  [OTHER_MEMBER, "member"],
];

/** The answer the fake streams to every call. */
const ANSWER = "The key is live. Revoke it.";

/** A Team with every Role in it and one Guard repo Finding; its id and the Finding's. */
async function guardTeam() {
  const team = await newTeam(withTeam, EVERYONE);
  const finding = await seedFinding(withTeam, team, DEMO_OBSERVATIONS.secret);
  return { team, finding: finding.id };
}

/**
 * The app with Ask Warden's routes on the test database, OpenRouter faked: each call is answered with ANSWER. Without
 * a model when `model` is false. `conversations` is the real store unless given; null for none.
 */
function chatApp({
  model = true,
  conversations = createChatConversations({ withTeam }),
  answer = () => streamedAnswer([ANSWER]),
}: {
  model?: boolean;
  conversations?: ChatConversations | null;
  answer?: () => Response;
} = {}) {
  const fake = fakeOpenRouter(answer);
  const { app } = testApp({
    publicPem,
    withTeam,
    moduleRoutes: [
      chatRoutes({
        findings,
        patchAssessments,
        fixPrs: createFixPrs({ withTeam }),
        writeGrants: createWriteGrants({ withTeam }),
        spending,
        model: model
          ? chatStreamingModel({ apiKey: "sk-or-v1-test", fetch: fake.fetch })
          : undefined,
        logger: createLogger(() => {}),
        conversations: conversations ?? undefined,
      }),
    ],
  });
  return { app, calls: fake.calls };
}

/** A request to `path` as `as` in Team `team`, with `body` as JSON when given. */
async function call(
  app: Hono<AppEnv>,
  method: string,
  path: string,
  team: string,
  as: string,
  body?: unknown,
) {
  const token = await sessionToken(key, as, 60, activeOrganization(team));
  return app.request(path, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/** Asks `question` about `finding`, reading the answer to its end. */
async function ask(app: Hono<AppEnv>, team: string, as: string, finding: string, question: string) {
  const res = await call(app, "POST", "/api/chat/answers", team, as, {
    finding_id: finding,
    question,
  });
  expect(res.status).toBe(200);
  await res.text();
}

/** The person's latest conversation, parsed as the dashboard reads it. */
async function conversationOf(app: Hono<AppEnv>, team: string, as: string) {
  const res = await call(app, "GET", "/api/chat/conversation", team, as);
  expect(res.status).toBe(200);
  return ChatConversation.parse(await res.json());
}

const newChat = (app: Hono<AppEnv>, team: string, as: string) =>
  call(app, "POST", "/api/chat/conversations", team, as);
const clearChat = (app: Hono<AppEnv>, team: string, as: string) =>
  call(app, "DELETE", "/api/chat/conversations", team, as);

/** The roles of the messages a call sent, in order. */
const rolesOf = (call: FakeCall) =>
  (call.body.messages as { role: string }[]).map((message) => message.role);

/** The person's rows in the three tables in `team`, read as that Team. */
const rowsOf = (team: string, person: string) =>
  withTeam(team, async (tx) => {
    const conversations = await tx
      .selectFrom("chat_conversations")
      .select("id")
      .where("user_id", "=", person)
      .execute();
    const ids = conversations.map((row) => row.id);
    const count = async (table: "chat_checkpoints" | "chat_checkpoint_writes") =>
      ids.length === 0
        ? 0
        : (
            await tx
              .selectFrom(table)
              .select("conversation_id")
              .where("conversation_id", "in", ids)
              .execute()
          ).length;
    return {
      conversations: ids.length,
      checkpoints: await count("chat_checkpoints"),
      writes: await count("chat_checkpoint_writes"),
    };
  });

describe("GET /api/chat/conversation", () => {
  it("gives the person their latest conversation's stored turns, oldest first, as a question and an answer with no Finding id", async () => {
    const { team, finding } = await guardTeam();
    const { app } = chatApp();
    await ask(app, team, MEMBER, finding, "Is this key live?");
    await ask(app, team, MEMBER, finding, "How do I fix it?");

    const res = await call(app, "GET", "/api/chat/conversation", team, MEMBER);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      team,
      turns: [
        { question: "Is this key live?", answer: ANSWER },
        { question: "How do I fix it?", answer: ANSWER },
      ],
    });
  });

  it("gives no turns to a person with no conversation", async () => {
    const { team } = await guardTeam();

    expect(await conversationOf(chatApp().app, team, MEMBER)).toEqual({ team, turns: [] });
  });

  it.each([
    ["another Member", OTHER_MEMBER],
    ["an Admin (Admins included)", ADMIN],
  ])("gives %s of the same Team no turns after a Member's questions", async (_who, next) => {
    const { team, finding } = await guardTeam();
    const { app } = chatApp();
    await ask(app, team, MEMBER, finding, "Is this key live?");

    expect(await conversationOf(app, team, next)).toEqual({ team, turns: [] });
  });

  it("gives the same person in another Team no turns after their questions in the first", async () => {
    const { team, finding } = await guardTeam();
    const elsewhere = await guardTeam();
    const { app } = chatApp();
    await ask(app, team, MEMBER, finding, "Is this key live?");

    expect(await conversationOf(app, elsewhere.team, MEMBER)).toEqual({
      team: elsewhere.team,
      turns: [],
    });
  });

  it("answers 500 when the read fails", async () => {
    const { team } = await guardTeam();
    const failing: ChatConversations = {
      ...createChatConversations({ withTeam }),
      latest: () => Promise.reject(new Error("the database is down")),
    };
    const { app } = chatApp({ conversations: failing });

    const res = await call(app, "GET", "/api/chat/conversation", team, MEMBER);

    expect(res.status).toBe(500);
  });
});

describe("POST /api/chat/conversations (New chat)", () => {
  it("starts a new conversation: the GET gives no turns, and the next question's first call holds only the system and the person's own message", async () => {
    const { team, finding } = await guardTeam();
    const { app, calls } = chatApp();
    await ask(app, team, MEMBER, finding, "Is this key live?");

    const res = await newChat(app, team, MEMBER);

    expect(res.status).toBe(204);
    expect(await conversationOf(app, team, MEMBER)).toEqual({ team, turns: [] });
    await ask(app, team, MEMBER, finding, "What is this?");
    expect(rolesOf(calls.at(-1)!)).toEqual(["system", "user"]);
    expect(JSON.stringify(calls.at(-1)!.body)).not.toContain("Is this key live?");
  });

  it("twice with no question between, adds one conversation for the person, not two", async () => {
    const { team, finding } = await guardTeam();
    const { app } = chatApp();
    await ask(app, team, MEMBER, finding, "Is this key live?");
    expect((await rowsOf(team, MEMBER)).conversations).toBe(1);

    expect((await newChat(app, team, MEMBER)).status).toBe(204);
    expect((await newChat(app, team, MEMBER)).status).toBe(204);

    expect((await rowsOf(team, MEMBER)).conversations).toBe(2);
  });
});

describe("DELETE /api/chat/conversations (Clear chat)", () => {
  it("deletes every one of the person's conversations in the Team, the latest and one left by New chat, with their checkpoints and writes", async () => {
    const { team, finding } = await guardTeam();
    const { app } = chatApp();
    await ask(app, team, MEMBER, finding, "Is this key live?");
    await newChat(app, team, MEMBER);
    await ask(app, team, MEMBER, finding, "What is this?");
    // A finished answer leaves no pending write, so one is stored against the latest checkpoint, as an interrupted run
    // would leave it.
    const store = createChatConversations({ withTeam });
    const checkpointer = store.checkpointer(team, MEMBER);
    const latest = await checkpointer.getTuple({
      configurable: { thread_id: (await store.latest(team, MEMBER))!, checkpoint_ns: "" },
    });
    await checkpointer.putWrites(latest!.config, [["turns", []]], "a-task");
    expect(await rowsOf(team, MEMBER)).toEqual({ conversations: 2, checkpoints: 2, writes: 1 });

    const res = await clearChat(app, team, MEMBER);

    expect(res.status).toBe(204);
    expect(await rowsOf(team, MEMBER)).toEqual({ conversations: 0, checkpoints: 0, writes: 0 });
    expect(await conversationOf(app, team, MEMBER)).toEqual({ team, turns: [] });
  });

  it("answers 204 with nothing to delete", async () => {
    const { team } = await guardTeam();

    expect((await clearChat(chatApp().app, team, MEMBER)).status).toBe(204);
  });

  it.each([
    ["an Admin's", ADMIN, MEMBER],
    ["a Member's", OTHER_MEMBER, MEMBER],
  ])(
    "%s deletes none of another person's conversations: their GET still gives their turns",
    async (_who, clearer, owner) => {
      const { team, finding } = await guardTeam();
      const { app } = chatApp();
      await ask(app, team, owner, finding, "Is this key live?");
      await ask(app, team, clearer, finding, "What is this?");

      expect((await clearChat(app, team, clearer)).status).toBe(204);

      expect((await conversationOf(app, team, owner)).turns).toEqual([
        { question: "Is this key live?", answer: ANSWER },
      ]);
      expect((await rowsOf(team, clearer)).conversations).toBe(0);
    },
  );

  it("while an answer is still streaming (another tab), stores none of it: the cleared turns don't come back, and the answer still ends done", async () => {
    const { team, finding } = await guardTeam();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let holding = false;
    const { app } = chatApp({
      answer: () =>
        holding
          ? streamed([
              piece(ANSWER),
              { wait: held },
              usagePiece({ prompt_tokens: 900, completion_tokens: 60 }),
              "[DONE]",
            ])
          : streamedAnswer([ANSWER]),
    });
    await ask(app, team, MEMBER, finding, "Is this key live?");
    holding = true;
    // The question has read the conversation once its answer begins.
    const open = await call(app, "POST", "/api/chat/answers", team, MEMBER, {
      finding_id: finding,
      question: "How do I fix it?",
    });
    expect(open.status).toBe(200);

    expect((await clearChat(app, team, MEMBER)).status).toBe(204);
    release();
    const events = (await open.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));

    expect(events.at(-1)).toEqual({ type: "done" });
    expect(await rowsOf(team, MEMBER)).toEqual({ conversations: 0, checkpoints: 0, writes: 0 });
    expect(await conversationOf(app, team, MEMBER)).toEqual({ team, turns: [] });
  });

  it("deletes none of the person's own conversations in another Team", async () => {
    const { team, finding } = await guardTeam();
    const elsewhere = await guardTeam();
    const { app } = chatApp();
    await ask(app, team, MEMBER, finding, "Is this key live?");
    await ask(app, elsewhere.team, MEMBER, elsewhere.finding, "What is this?");

    expect((await clearChat(app, elsewhere.team, MEMBER)).status).toBe(204);

    expect((await conversationOf(app, team, MEMBER)).turns).toEqual([
      { question: "Is this key live?", answer: ANSWER },
    ]);
  });
});

describe("the conversation routes and the question limits", () => {
  it(`New chat and Clear chat don't count against CHAT_QUESTIONS_PER_HOUR: after ${CHAT_QUESTIONS_PER_HOUR} questions, both answer 204`, async () => {
    const { team } = await guardTeam();
    const { app } = chatApp();
    // A question is counted before its body is read, so an empty one counts.
    for (let asked = 0; asked < CHAT_QUESTIONS_PER_HOUR; asked++) {
      expect((await call(app, "POST", "/api/chat/answers", team, MEMBER, {})).status).toBe(400);
    }
    expect((await call(app, "POST", "/api/chat/answers", team, MEMBER, {})).status).toBe(429);

    expect((await newChat(app, team, MEMBER)).status).toBe(204);
    expect((await clearChat(app, team, MEMBER)).status).toBe(204);
    expect((await call(app, "GET", "/api/chat/conversation", team, MEMBER)).status).toBe(200);
  });

  it("all three answer on a server with no OpenRouter key", async () => {
    const { team, finding } = await guardTeam();
    await ask(chatApp().app, team, MEMBER, finding, "Is this key live?");
    const { app } = chatApp({ model: false });

    expect((await conversationOf(app, team, MEMBER)).turns).toEqual([
      { question: "Is this key live?", answer: ANSWER },
    ]);
    expect((await newChat(app, team, MEMBER)).status).toBe(204);
    expect((await conversationOf(app, team, MEMBER)).turns).toEqual([]);
    expect((await clearChat(app, team, MEMBER)).status).toBe(204);
    expect((await rowsOf(team, MEMBER)).conversations).toBe(0);
  });

  it("with no conversation store, the GET gives no turns, and New chat and Clear chat answer 204 with nothing kept", async () => {
    const { team } = await guardTeam();
    const { app } = chatApp({ conversations: null });

    expect(await conversationOf(app, team, MEMBER)).toEqual({ team, turns: [] });
    expect((await newChat(app, team, MEMBER)).status).toBe(204);
    expect((await clearChat(app, team, MEMBER)).status).toBe(204);
    expect((await rowsOf(team, MEMBER)).conversations).toBe(0);
  });
});
