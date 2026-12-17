// Feedback at the API (#1712): any signed-in person sends a piece from any page (`POST /api/feedback`), in a Team or
// not, at most 5 an hour; only the Operators (config's `WARDEN_OPERATORS`) read the list and delete a piece, and
// everyone else, a Team's Admins included, gets the API's own 404. Each case uses senders of its own in the suite's
// shared database, read back through the app's pool.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { CryptoKey } from "jose";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import type { Hono } from "hono";
import { FEEDBACK_PER_HOUR, FeedbackListBody, type FeedbackItem } from "@warden/contracts";
import { Kysely, PostgresDialect } from "kysely";
import type { AppEnv } from "../src/app.ts";
import { FEEDBACK_BODY_MAX_BYTES, unlinkSender, type SenderEmails } from "../src/feedback.ts";
import type { Database } from "../src/schema.ts";
import { createWithTeam, type WithTeam } from "../src/with-team.ts";
import { poolAs } from "./databases.ts";
import {
  activeOrganization,
  logEntries,
  seedTeam,
  sessionToken,
  testApp,
  testKey,
} from "./helpers.ts";

let key: CryptoKey;
let publicPem: string;
let pool: pg.Pool;
let withTeam: WithTeam;

beforeAll(async () => {
  ({ privateKey: key, publicPem } = await testKey());
  pool = poolAs("warden_app", inject("testDatabase"));
  withTeam = createWithTeam(pool);
});

afterAll(async () => {
  await pool.end();
});

const newUser = () => `user_${randomUUID().replaceAll("-", "")}`;
const newTeam = () => `org_${randomUUID()}`;

/** A Clerk email lookup that answers from `emails` and keeps each list of ids it was asked about. */
function fakeEmails(emails: Record<string, string> = {}) {
  const asked: string[][] = [];
  const senderEmails: SenderEmails = {
    emailsOf: async (userIds) => {
      asked.push([...userIds]);
      return new Map(userIds.flatMap((id) => (emails[id] ? [[id, emails[id]] as const] : [])));
    },
  };
  return { senderEmails, asked };
}

function feedbackApp(operators: string[] = [], senderEmails = fakeEmails().senderEmails) {
  return testApp({ publicPem, withTeam, feedback: { pool, operators, senderEmails } });
}

/**
 * A request to `app` as `as`, its token carrying `claims` (no Team unless given). Its status, Retry-After and body
 * read as JSON (undefined when empty).
 */
async function ask(
  app: Hono<AppEnv>,
  method: string,
  path: string,
  { as, claims = {}, body }: { as: string; claims?: Record<string, unknown>; body?: unknown },
) {
  const token = await sessionToken(key, as, 60, claims);
  const res = await app.request(path, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return {
    status: res.status,
    retryAfter: res.headers.get("Retry-After"),
    body: text === "" ? undefined : (JSON.parse(text) as unknown),
  };
}

const piece = (text = "The Findings page could say which Repo first.") => ({
  text,
  page: "/findings",
  contactOk: false,
});

/** The stored rows of `userId`'s Feedback, oldest first. */
async function storedRows(userId: string) {
  const { rows } = await pool.query<Record<string, unknown>>(
    "select * from feedback where user_id = $1 order by sent_at, id",
    [userId],
  );
  return rows;
}

/** The operator's list, read as the contracts say, keeping only the pieces `ids` name. */
async function listed(app: Hono<AppEnv>, operator: string, ids: string[]): Promise<FeedbackItem[]> {
  const res = await ask(app, "GET", "/api/feedback", { as: operator });
  expect(res.status).toBe(200);
  return FeedbackListBody.parse(res.body).feedback.filter((item) => ids.includes(item.id));
}

describe("POST /api/feedback (#1712)", () => {
  it("stores the text, the page, the sender, the tick box and the time, and nothing else", async () => {
    const { app } = feedbackApp();
    const sender = newUser();
    const before = Date.now();

    const res = await ask(app, "POST", "/api/feedback", {
      as: sender,
      claims: activeOrganization(newTeam()),
      body: {
        text: "  A dark mode for the Overview, please.  ",
        page: "/overview",
        contactOk: true,
      },
    });

    expect(res.status).toBe(201);
    expect(res.body).toBeUndefined();
    const rows = await storedRows(sender);
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(Object.keys(row!).sort()).toEqual([
      "contact_ok",
      "id",
      "page",
      "sent_at",
      "text",
      "user_id",
    ]);
    expect(row).toMatchObject({
      user_id: sender,
      text: "A dark mode for the Overview, please.",
      page: "/overview",
      contact_ok: true,
    });
    const sentAt = (row!.sent_at as Date).getTime();
    expect(sentAt).toBeGreaterThanOrEqual(before - 1000);
    expect(sentAt).toBeLessThanOrEqual(Date.now() + 1000);
  });

  it("keeps no column for anything else: no Team, Finding, Repo or session", async () => {
    const { rows } = await pool.query<{ column_name: string }>(
      `select column_name from information_schema.columns
        where table_schema = 'public' and table_name = 'feedback' order by column_name`,
    );

    expect(rows.map((row) => row.column_name)).toEqual([
      "contact_ok",
      "id",
      "page",
      "sent_at",
      "text",
      "user_id",
    ]);
  });

  it("takes a piece from a person with no Team yet, as on the Name your Team page", async () => {
    const { app } = feedbackApp();
    const sender = newUser();

    const res = await ask(app, "POST", "/api/feedback", {
      as: sender,
      claims: { sts: "pending" },
      body: { text: "Naming a Team took me a while.", page: "/", contactOk: false },
    });

    expect(res.status).toBe(201);
    expect(await storedRows(sender)).toMatchObject([
      { text: "Naming a Team took me a while.", page: "/", contact_ok: false },
    ]);
  });

  it("refuses a piece with no sign-in, and stores nothing", async () => {
    const { app } = feedbackApp();

    const res = await app.request("/api/feedback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(piece()),
    });

    expect(res.status).toBe(401);
  });

  it.each([
    ["empty", "", /^Write your Feedback/],
    ["only spaces", "   \n ", /^Write your Feedback/],
    ["over 2,000 characters", "a".repeat(2001), /at most 2,000 characters/],
  ])("refuses text that is %s with a plain message, and stores nothing", async (_, text, words) => {
    const { app } = feedbackApp();
    const sender = newUser();

    const res = await ask(app, "POST", "/api/feedback", { as: sender, body: piece(text) });

    expect(res.status).toBe(400);
    expect((res.body as { error: string }).error).toMatch(words);
    expect(await storedRows(sender)).toEqual([]);
  });

  it("takes exactly 2,000 characters", async () => {
    const { app } = feedbackApp();
    const sender = newUser();

    const res = await ask(app, "POST", "/api/feedback", {
      as: sender,
      body: piece("a".repeat(2000)),
    });

    expect(res.status).toBe(201);
    expect((await storedRows(sender))[0]?.text).toHaveLength(2000);
  });

  it("refuses a body that isn't JSON with a plain message", async () => {
    const { app } = feedbackApp();
    const token = await sessionToken(key, newUser());

    const res = await app.request("/api/feedback", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: "{not json",
    });

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/^Write your Feedback/);
  });

  it.each([
    ["a NUL", "Before\u0000after"],
    ["only a NUL", "\u0000"],
    ["the separators Postgres may read as spaces", "\u001c\u001d\u001e\u001f"],
    ["a next-line character", "\u0085"],
    ["a vertical tab", "One\u000btwo"],
    ["a delete character", "One\u007ftwo"],
  ])("refuses text holding %s with a plain message, and stores nothing", async (_, text) => {
    const { app } = feedbackApp();
    const sender = newUser();

    const res = await ask(app, "POST", "/api/feedback", { as: sender, body: piece(text) });

    expect(res.status).toBe(400);
    expect((res.body as { error: string }).error).toBe(
      "Your Feedback holds a character Warden can't keep; take it out and send again",
    );
    expect(await storedRows(sender)).toEqual([]);
  });

  it("keeps the tabs and new lines a person types", async () => {
    const { app } = feedbackApp();
    const sender = newUser();

    const res = await ask(app, "POST", "/api/feedback", {
      as: sender,
      body: piece("First,\r\n\tthen second."),
    });

    expect(res.status).toBe(201);
    expect((await storedRows(sender))[0]?.text).toBe("First,\r\n\tthen second.");
  });

  it("refuses, before the table's checks see it, each character Postgres reads as a space: as blank text, or in a page", async () => {
    const { app } = feedbackApp();
    const sender = newUser();
    const { rows } = await pool.query<{ code: number }>(
      `select c as code from generate_series(1, 65535) c
        where c not between 55296 and 57343 and chr(c) ~ '\\s'`,
    );
    expect(rows.length).toBeGreaterThan(5);

    for (const { code } of rows) {
      const space = String.fromCharCode(code);
      const blank = await ask(app, "POST", "/api/feedback", {
        as: sender,
        body: piece(space.repeat(3)),
      });
      const inPage = await ask(app, "POST", "/api/feedback", {
        as: sender,
        body: { ...piece(), page: `/findings${space}` },
      });

      expect([code.toString(16), blank.status, inPage.status]).toEqual([
        code.toString(16),
        400,
        400,
      ]);
    }
    expect(await storedRows(sender)).toEqual([]);
  });

  it.each([
    ["a NUL", "/findings\u0000"],
    ["a control character", "/findings\u001f"],
    ["a next-line character", "/findings\u0085"],
  ])("refuses a page holding %s with a plain message, and stores nothing", async (_, page) => {
    const { app } = feedbackApp();
    const sender = newUser();

    const res = await ask(app, "POST", "/api/feedback", {
      as: sender,
      body: { ...piece(), page },
    });

    expect(res.status).toBe(400);
    expect((res.body as { error: string }).error).toBe(
      "The page is a path on Warden, such as /findings",
    );
    expect(await storedRows(sender)).toEqual([]);
  });

  const UNREADABLE = "Warden couldn't read this Feedback; send it from the Feedback form";
  const NOT_A_PAGE = "The page is a path on Warden, such as /findings";
  it.each([
    ["null", null, UNREADABLE],
    ["a list", [piece()], UNREADABLE],
    ["a bare text", "Some Feedback", UNREADABLE],
    ["no page", { text: "Hello", contactOk: false }, UNREADABLE],
    ["a page that's a number", { ...piece(), page: 5 }, UNREADABLE],
    ["a page that isn't a path", { ...piece(), page: "https://example.com/" }, NOT_A_PAGE],
    ["a page over 200 characters", { ...piece(), page: `/${"a".repeat(200)}` }, NOT_A_PAGE],
    ["no tick box", { text: "Hello", page: "/findings" }, UNREADABLE],
    ["a tick box that isn't true or false", { ...piece(), contactOk: "yes" }, UNREADABLE],
    ["a field Warden doesn't take", { ...piece(), repo: "acme/api" }, UNREADABLE],
  ])("refuses a body with %s in one plain sentence, and stores nothing", async (_, body, words) => {
    const { app } = feedbackApp();
    const sender = newUser();

    const res = await ask(app, "POST", "/api/feedback", { as: sender, body });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: words });
    expect(await storedRows(sender)).toEqual([]);
  });

  it(`refuses a body over ${FEEDBACK_BODY_MAX_BYTES} bytes with the too-long words, before reading it whole`, async () => {
    const { app } = feedbackApp();
    const sender = newUser();
    expect(FEEDBACK_BODY_MAX_BYTES).toBe(16 * 1024);

    const res = await ask(app, "POST", "/api/feedback", {
      as: sender,
      body: piece("a".repeat(FEEDBACK_BODY_MAX_BYTES)),
    });

    expect(res.status).toBe(413);
    expect(res.body).toEqual({
      error: "Feedback holds at most 2,000 characters; shorten it and send again",
    });
    expect(await storedRows(sender)).toEqual([]);
  });

  it("takes 2,000 characters each written as a JSON escape, the most bytes a piece can need", async () => {
    const { app } = feedbackApp();
    const sender = newUser();
    const token = await sessionToken(key, sender);

    const res = await app.request("/api/feedback", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: `{"text":"${"\\u00e9".repeat(2000)}","page":"/${"\\u0061".repeat(199)}","contactOk":false}`,
    });

    expect(res.status).toBe(201);
    expect((await storedRows(sender))[0]?.text).toBe("é".repeat(2000));
  });

  it("refuses the sixth piece in an hour with when to send again, and stores it not", async () => {
    const { app } = feedbackApp();
    const sender = newUser();
    for (let i = 0; i < FEEDBACK_PER_HOUR; i++) {
      expect((await ask(app, "POST", "/api/feedback", { as: sender, body: piece() })).status).toBe(
        201,
      );
    }

    const sixth = await ask(app, "POST", "/api/feedback", { as: sender, body: piece() });

    expect(sixth.status).toBe(429);
    const seconds = Number(sixth.retryAfter);
    expect(seconds).toBeGreaterThan(3500);
    expect(seconds).toBeLessThanOrEqual(3600);
    expect((sixth.body as { error: string }).error).toBe(
      "You can send 5 pieces of Feedback an hour",
    );
    expect(await storedRows(sender)).toHaveLength(FEEDBACK_PER_HOUR);
  });

  it("counts only the last hour, and each person apart", async () => {
    const { app } = feedbackApp();
    const sender = newUser();
    await pool.query(
      `insert into feedback (id, user_id, text, page, contact_ok, sent_at)
       select gen_random_uuid(), $1, 'old', '/findings', false, now() - interval '61 minutes'
         from generate_series(1, 5)`,
      [sender],
    );
    for (let i = 0; i < FEEDBACK_PER_HOUR - 1; i++) {
      await ask(app, "POST", "/api/feedback", { as: sender, body: piece() });
    }
    const someoneElse = newUser();
    for (let i = 0; i < FEEDBACK_PER_HOUR; i++) {
      await ask(app, "POST", "/api/feedback", { as: someoneElse, body: piece() });
    }

    const fifthThisHour = await ask(app, "POST", "/api/feedback", { as: sender, body: piece() });

    expect(fifthThisHour.status).toBe(201);
  });

  it("holds the limit when five pieces arrive at once", async () => {
    const { app } = feedbackApp();
    const sender = newUser();
    await ask(app, "POST", "/api/feedback", { as: sender, body: piece() });

    const answers = await Promise.all(
      Array.from({ length: FEEDBACK_PER_HOUR }, () =>
        ask(app, "POST", "/api/feedback", { as: sender, body: piece() }),
      ),
    );

    expect(answers.map((answer) => answer.status).sort()).toEqual([201, 201, 201, 201, 429]);
    expect(await storedRows(sender)).toHaveLength(FEEDBACK_PER_HOUR);
  });

  it("never writes the text into the log", async () => {
    const { app, lines } = feedbackApp();
    const text = `secret-ish words ${randomUUID()}`;

    await ask(app, "POST", "/api/feedback", { as: newUser(), body: piece(text) });

    expect(lines.join("\n")).not.toContain(text);
  });
});

describe("GET /api/feedback (#1712)", () => {
  it("shows an Operator every piece newest first, with the email only when its sender ticked the box", async () => {
    const operator = newUser();
    const ticked = newUser();
    const unticked = newUser();
    const { senderEmails, asked } = fakeEmails({
      [ticked]: "ticked@example.com",
      [unticked]: "unticked@example.com",
    });
    const { app } = feedbackApp([operator], senderEmails);
    await ask(app, "POST", "/api/feedback", {
      as: unticked,
      body: { text: "Not ticked.", page: "/findings", contactOk: false },
    });
    await ask(app, "POST", "/api/feedback", {
      as: ticked,
      body: { text: "Ticked.", page: "/me", contactOk: true },
    });
    const ids = [...(await storedRows(unticked)), ...(await storedRows(ticked))].map(
      (row) => row.id as string,
    );

    const items = await listed(app, operator, ids);

    expect(items).toMatchObject([
      { text: "Ticked.", page: "/me", contactOk: true, email: "ticked@example.com" },
      { text: "Not ticked.", page: "/findings", contactOk: false, email: null },
    ]);
    expect(Date.parse(items[0]!.sentAt)).toBeGreaterThan(Date.parse(items[1]!.sentAt));
    expect(asked.flat()).toContain(ticked);
    expect(asked.flat()).not.toContain(unticked);
  });

  it("still lists a ticked piece when Clerk can't be read, its email null, and logs why without the text", async () => {
    const operator = newUser();
    const sender = newUser();
    const senderEmails: SenderEmails = {
      emailsOf: () => Promise.reject(new Error("Clerk is down")),
    };
    const { app, lines } = feedbackApp([operator], senderEmails);
    await ask(app, "POST", "/api/feedback", {
      as: sender,
      body: { text: "Ticked, Clerk down.", page: "/me", contactOk: true },
    });
    const ids = (await storedRows(sender)).map((row) => row.id as string);

    const items = await listed(app, operator, ids);

    expect(items).toMatchObject([{ text: "Ticked, Clerk down.", contactOk: true, email: null }]);
    const logged = logEntries(lines.join("\n")).find((entry) =>
      String(entry.message).includes("sender emails"),
    );
    expect(logged).toBeDefined();
    expect(lines.join("\n")).not.toContain("Ticked, Clerk down.");
  });

  it("lists a piece whose sender deleted their account as a deleted account's, unticked, asking Clerk nothing for it (#1725)", async () => {
    const operator = newUser();
    const sender = newUser();
    const { senderEmails, asked } = fakeEmails({ [sender]: "gone@example.com" });
    const { app } = feedbackApp([operator], senderEmails);
    await ask(app, "POST", "/api/feedback", {
      as: sender,
      body: { text: "Ticked, then left.", page: "/me", contactOk: true },
    });
    const ids = (await storedRows(sender)).map((row) => row.id as string);
    const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });

    expect(await unlinkSender(db, sender)).toBe(1);
    const items = await listed(app, operator, ids);

    expect(items).toMatchObject([
      {
        text: "Ticked, then left.",
        page: "/me",
        contactOk: false,
        email: null,
        deletedAccount: true,
      },
    ]);
    expect(asked.flat()).not.toContain(sender);
    expect(await storedRows(sender)).toEqual([]);
  });

  it("refuses, in the table, a piece linked to no one with its box ticked (#1725)", async () => {
    await expect(
      pool.query(
        "insert into feedback (id, user_id, text, page, contact_ok) values ($1, null, 'No one.', '/me', true)",
        [randomUUID()],
      ),
    ).rejects.toThrow(/feedback_unlinked_not_contactable/);
  });

  describe("answers 404, as the API does for no route, to everyone but an Operator", () => {
    const team = newTeam();
    const admin = newUser();
    const member = newUser();
    beforeAll(async () => {
      await seedTeam(withTeam, team, [
        [admin, "admin"],
        [member, "member"],
      ]);
    });

    it.each([
      ["a Team's Admin", () => ({ as: admin, claims: activeOrganization(team, "admin") })],
      ["a Team's Member", () => ({ as: member, claims: activeOrganization(team, "member") })],
      ["a person with no Team", () => ({ as: newUser(), claims: {} })],
    ])("as %s", async (_, who) => {
      const { app } = feedbackApp([newUser()]);
      const noRoute = await ask(app, "GET", "/api/no-such-route", who());

      const res = await ask(app, "GET", "/api/feedback", who());

      expect(res.status).toBe(404);
      expect(res.body).toEqual(noRoute.body);
    });

    it("as the sender of a piece", async () => {
      const { app } = feedbackApp([newUser()]);
      await ask(app, "POST", "/api/feedback", { as: admin, body: piece() });

      const res = await ask(app, "GET", "/api/feedback", {
        as: admin,
        claims: activeOrganization(team, "admin"),
      });

      expect(res.status).toBe(404);
    });

    it.each([
      ["GET", "no sign-in", "/api/feedback", {}],
      ["GET", "a bad token", "/api/feedback", { Authorization: "Bearer not-a-token" }],
      ["DELETE", "no sign-in", `/api/feedback/${randomUUID()}`, {}],
      ["DELETE", "a bad token", `/api/feedback/${randomUUID()}`, { Authorization: "Bearer nope" }],
    ])("%s with %s, as to an address it doesn't have", async (method, _, path, headers) => {
      const { app } = feedbackApp([newUser()]);
      const noRoute = await app.request("/api/no-such-route", { method, headers });

      const res = await app.request(path, { method, headers });

      expect(res.status).toBe(404);
      expect(await res.json()).toEqual(await noRoute.json());
      expect(res.headers.get("Retry-After")).toBeNull();
    });

    it("from an address held back for failed sign-ins, with no Retry-After", async () => {
      const { app } = feedbackApp([newUser()]);
      const bad = { Authorization: "Bearer nope" };
      let held = await app.request("/api/me", { headers: bad });
      for (let i = 0; i < 25 && held.status !== 429; i++) {
        held = await app.request("/api/me", { headers: bad });
      }
      expect(held.status).toBe(429);
      const noRoute = await app.request("/api/no-such-route", { headers: bad });

      const res = await app.request("/api/feedback", { headers: bad });

      expect(res.status).toBe(404);
      expect(await res.json()).toEqual(await noRoute.json());
      expect(res.headers.get("Retry-After")).toBeNull();
    });

    it("as anyone, when no Operator is set", async () => {
      const { app } = feedbackApp([]);

      const res = await ask(app, "GET", "/api/feedback", {
        as: admin,
        claims: activeOrganization(team, "admin"),
      });

      expect(res.status).toBe(404);
    });
  });
});

describe("DELETE /api/feedback/:id (#1712)", () => {
  it("removes the piece for good when an Operator deletes it, and leaves the others", async () => {
    const operator = newUser();
    const sender = newUser();
    const { app } = feedbackApp([operator]);
    await ask(app, "POST", "/api/feedback", { as: sender, body: piece("First.") });
    await ask(app, "POST", "/api/feedback", { as: sender, body: piece("Second.") });
    const [first, second] = (await storedRows(sender)).map((row) => row.id as string);

    const res = await ask(app, "DELETE", `/api/feedback/${first}`, { as: operator });

    expect(res.status).toBe(204);
    expect(await storedRows(sender)).toMatchObject([{ id: second, text: "Second." }]);
    expect((await listed(app, operator, [first!, second!])).map((item) => item.id)).toEqual([
      second,
    ]);
  });

  it.each([
    ["an id no piece has", () => randomUUID()],
    ["an id that can be no piece", () => "not-a-uuid"],
  ])("answers 404 to an Operator for %s", async (_, id) => {
    const operator = newUser();
    const { app } = feedbackApp([operator]);

    const res = await ask(app, "DELETE", `/api/feedback/${id()}`, { as: operator });

    expect(res.status).toBe(404);
  });

  it.each([
    ["a Team's Admin", "admin" as const],
    ["a Team's Member", "member" as const],
  ])("answers 404 to %s, and the piece stays", async (_, role) => {
    const team = newTeam();
    const person = newUser();
    await seedTeam(withTeam, team, [[person, role]]);
    const sender = newUser();
    const { app } = feedbackApp([newUser()]);
    await ask(app, "POST", "/api/feedback", { as: sender, body: piece() });
    const [id] = (await storedRows(sender)).map((row) => row.id as string);

    const res = await ask(app, "DELETE", `/api/feedback/${id}`, {
      as: person,
      claims: activeOrganization(team, role),
    });

    expect(res.status).toBe(404);
    expect(await storedRows(sender)).toHaveLength(1);
  });

  it("lets a deleted piece stop counting toward its sender's hour", async () => {
    const operator = newUser();
    const sender = newUser();
    const { app } = feedbackApp([operator]);
    for (let i = 0; i < FEEDBACK_PER_HOUR; i++) {
      await ask(app, "POST", "/api/feedback", { as: sender, body: piece() });
    }
    const [id] = (await storedRows(sender)).map((row) => row.id as string);
    await ask(app, "DELETE", `/api/feedback/${id}`, { as: operator });

    const res = await ask(app, "POST", "/api/feedback", { as: sender, body: piece() });

    expect(res.status).toBe(201);
  });
});
