// Team creation at the API (spec #845, slice 1b): `POST /api/teams` creates a Clerk Organization and the Team with it,
// for whoever passes the Team creation limit (stories 3, 5, 7, 8 and 10). Clerk is a fake `ClerkTeamOrganizations`, the
// Discord check a stub; each case uses Teams of its own in the suite's shared database, read back through withTeam.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { CryptoKey } from "jose";
import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest";
import type { Hono } from "hono";
import { ClerkAPIResponseError } from "@clerk/backend/errors";
import { CreatedTeamBody, TeamCreationRefusalBody } from "@warden/contracts";
import type { AppEnv } from "../src/app.ts";
import { clerkDiscordToken, clerkTeamOrganizations } from "../src/clerk-organizations.ts";
import { createDiscordCheck } from "../src/discord-check.ts";
import { createLogger } from "../src/log.ts";
import { writeCreatedTeam } from "../src/members.ts";
import type {
  ClerkTeamOrganizations,
  DiscordCheck,
  DiscordChecker,
  SessionTasks,
} from "../src/team-creation.ts";
import { ClerkRefusedLookup, ClerkSessionEnded } from "../src/team-creation.ts";
import { createWithTeam, type WithTeam } from "../src/with-team.ts";
import { poolAs } from "./databases.ts";
import { activeOrganization, logEntries, sessionToken, testApp, testKey } from "./helpers.ts";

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

const newTeam = () => `org_${randomUUID()}`;
const newUser = () => `user_${randomUUID().replaceAll("-", "")}`;
const SERVER_ID = "123456789012345678";

/** A fake Clerk that keeps each call, creating a fresh Organization unless a case says what `create` does. */
function fakeClerk(
  calls: {
    create?: (name: string, createdBy: string) => Promise<{ id: string }>;
    delete?: (id: string) => Promise<void>;
  } = {},
) {
  const sent = { create: [] as { name: string; createdBy: string }[], delete: [] as string[] };
  const clerk: ClerkTeamOrganizations = {
    create: async (name, createdBy) => {
      sent.create.push({ name, createdBy });
      return calls.create ? calls.create(name, createdBy) : { id: newTeam() };
    },
    delete: async (id) => {
      sent.delete.push(id);
      await calls.delete?.(id);
    },
  };
  return { clerk, sent };
}

/** A Discord check answering `kind` (or throwing), keeping who it was asked about. */
function stubDiscord(answer: DiscordCheck["kind"] | "throws") {
  const asked: [string, string][] = [];
  const discordCheck: DiscordChecker = {
    check: async (userId, serverId) => {
      asked.push([userId, serverId]);
      if (answer === "throws") throw new Error("the check broke");
      return { kind: answer };
    },
  };
  return { discordCheck, asked };
}

/** A promise and the calls that settle it, for a slow call a case answers when it says. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A Discord check that answers only when a case says: each call is one of `running`, in the order asked. */
function slowDiscord() {
  const asked: [string, string][] = [];
  const running: ReturnType<typeof deferred<DiscordCheck>>[] = [];
  const discordCheck: DiscordChecker = {
    check: (userId, serverId) => {
      asked.push([userId, serverId]);
      const call = deferred<DiscordCheck>();
      running.push(call);
      return call.promise;
    },
  };
  return { discordCheck, asked, running };
}

/**
 * The rate limit's clock at 0, with `reached` resolving on the clock's next read once a case arms it. A press reads the
 * clock as it counts its attempt, just before it goes on to the Discord check, so a case arms it to learn that a press
 * it sent has joined the check that's running (the check is joined before the press's first await).
 */
function pressClock() {
  let next: (() => void) | undefined;
  return {
    now: () => {
      next?.();
      next = undefined;
      return 0;
    },
    /** Resolves on the clock's next read, a macrotask later, so the press reading it has reached the check. */
    reached: () =>
      new Promise<void>((resolve) => {
        next = () => setTimeout(resolve, 0);
      }),
  };
}

type Options = Parameters<typeof testApp>[0];

/**
 * The app with Team creation as `options` set it, and `create` posting a body as a signed-in person. `withTeam` is the
 * suite's unless a case hands in one that fails.
 */
function creating(options: Omit<Options, "publicPem" | "withTeam"> & { withTeam?: WithTeam }) {
  const { app, lines } = testApp({ publicPem, withTeam, ...options });
  return {
    create: (userId: string, body: unknown, claims: Record<string, unknown> = {}) =>
      post(app, userId, body, claims),
    lines,
  };
}

async function post(
  app: Hono<AppEnv>,
  userId: string,
  body: unknown,
  claims: Record<string, unknown>,
) {
  const token = await sessionToken(key, userId, 60, claims);
  const res = await app.request("/api/teams", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return {
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
    retryAfter: res.headers.get("Retry-After"),
  };
}

/** Everything stored for `team`, read as that Team. */
function stored(team: string) {
  return withTeam(team, async (tx) => ({
    teams: await tx.selectFrom("teams").select("id").execute(),
    members: await tx.selectFrom("team_members").select(["user_id", "role"]).execute(),
    history: await tx
      .selectFrom("role_history")
      .select(["user_id", "role_before", "role_after", "change", "actor_id"])
      .execute(),
  }));
}

const nothingStored = { teams: [], members: [], history: [] };

/** The log lines at `severity` whose message is `message`. */
const logged = (lines: string[], severity: string, message: string) =>
  logEntries(lines.join("")).filter((e) => e.severity === severity && e.message === message);

const refusedFor = (reason: string) => ({
  status: 403,
  body: { error: expect.any(String), code: "team_creation_refused", reason },
});

describe("POST /api/teams: who may create a Team", () => {
  it("creates the Team for someone on the Team creators list, under discord with no server id (stories 3, 8)", async () => {
    const founder = newUser();
    const { clerk, sent } = fakeClerk();
    const { create } = creating({ teamCreators: [founder], teamCreation: { clerk } });

    const answer = await create(founder, { name: "  Acme  " });

    expect(answer.status).toBe(201);
    const { team, name } = CreatedTeamBody.parse(answer.body);
    expect(name).toBe("Acme");
    expect(sent.create).toEqual([{ name: "Acme", createdBy: founder }]);
    expect(await stored(team)).toEqual({
      teams: [{ id: team }],
      members: [{ user_id: founder, role: "admin" }],
      history: [
        {
          user_id: founder,
          role_before: null,
          role_after: "admin",
          change: "created_team",
          actor_id: founder,
        },
      ],
    });
  });

  it("creates the Team for someone off the list under open (story 7)", async () => {
    const { clerk } = fakeClerk();
    const { create } = creating({ teamCreation: { clerk, limit: "open" } });

    expect((await create(newUser(), { name: "Acme" })).status).toBe(201);
  });

  it("refuses someone off the list under discord with no server id, without asking Clerk (story 5)", async () => {
    const { clerk, sent } = fakeClerk();
    const { create } = creating({ teamCreators: ["user_listed"], teamCreation: { clerk } });

    const answer = await create(newUser(), { name: "Acme" });

    expect(answer).toMatchObject(refusedFor("not_on_team_creators_list"));
    expect(TeamCreationRefusalBody.parse(answer.body)).toEqual(answer.body);
    // Clerk names a Team's id, so with no create there's no Team a row could be written for.
    expect(sent.create).toEqual([]);
  });

  it("logs that refusal at info with the user id and reason only", async () => {
    const userId = newUser();
    const { create, lines } = creating({ teamCreation: { clerk: fakeClerk().clerk } });

    await create(userId, { name: "Secret name" });

    const refusals = logged(lines, "INFO", "Team creation refused");
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toEqual({
      userId,
      reason: "not_on_team_creators_list",
      severity: "INFO",
      message: "Team creation refused",
      time: expect.any(String),
    });
    expect(lines.join("")).not.toContain("Secret name");
  });

  /** The real Discord check, its Clerk token read answering `scopes` and Discord's list answering `servers`. */
  const realCheck = (scopes: string[], servers: "in_server" | "token_refused") =>
    createDiscordCheck({
      discordToken: clerkDiscordToken({
        getUserOauthAccessToken: async () => ({
          data: [{ token: "discord_token_in", scopes }],
        }),
      }),
      discordServers: { includes: async () => servers },
      logger: createLogger(() => {}),
    });

  // #855's verifier, item 1: the 403 with no limit reason logged nothing. The real check's rows go through more of
  // the path than a stubbed answer would.
  it.each([
    ["the real check, scopes without guilds", realCheck(["identify"], "in_server")],
    ["the real check, Discord's token_refused", realCheck(["identify", "guilds"], "token_refused")],
  ])(
    "logs the 403 discord_sign_in_again at info with the user id and reason only, from %s",
    async (_name, discordCheck) => {
      const userId = newUser();
      const { create, lines } = creating({
        teamCreation: { clerk: fakeClerk().clerk, discordServerId: SERVER_ID, discordCheck },
      });

      const answer = await create(userId, { name: "Secret name" });

      expect(answer.status).toBe(403);
      expect(TeamCreationRefusalBody.parse(answer.body)).toEqual({
        error: expect.any(String),
        code: "discord_sign_in_again",
      });
      const refusals = logged(lines, "INFO", "Team creation refused");
      expect(refusals).toEqual([
        {
          userId,
          reason: "discord_sign_in_again",
          severity: "INFO",
          message: "Team creation refused",
          time: expect.any(String),
        },
      ]);
      expect(lines.join("")).not.toContain("Secret name");
      expect(lines.join("")).not.toContain("discord_token_in");
    },
  );

  it("lets someone already in a Team create another (story 10)", async () => {
    const founder = newUser();
    const theirs = newTeam();
    await writeCreatedTeam(withTeam, { team: theirs, userId: founder });
    const { clerk } = fakeClerk();
    const { create } = creating({ teamCreators: [founder], teamCreation: { clerk } });

    const answer = await create(founder, { name: "Second" }, activeOrganization(theirs, "admin"));

    expect(answer.status).toBe(201);
    expect(CreatedTeamBody.parse(answer.body).team).not.toBe(theirs);
  });

  it("answers 401 with no session", async () => {
    const { app } = testApp({ publicPem, withTeam });
    const res = await app.request("/api/teams", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Acme" }),
    });

    expect(res.status).toBe(401);
  });
});

describe("POST /api/teams: the Discord check (under discord with a server id)", () => {
  const sendsToClerk = { status: 201 };
  it.each([
    ["in_discord_server", sendsToClerk],
    ["not_in_discord_server", refusedFor("not_in_discord_server")],
    ["not_signed_in_with_discord", refusedFor("not_signed_in_with_discord")],
    [
      "discord_sign_in_again",
      { status: 403, body: { error: expect.any(String), code: "discord_sign_in_again" } },
    ],
    [
      "discord_unreachable",
      { status: 503, body: { error: expect.any(String), code: "discord_unreachable" } },
    ],
    ["throws", { status: 503, body: { error: expect.any(String), code: "discord_unreachable" } }],
  ] as const)(
    "answers %s as the table says, asking Clerk only when they're in",
    async (kind, expected) => {
      const userId = newUser();
      const { discordCheck, asked } = stubDiscord(kind);
      const { clerk, sent } = fakeClerk();
      const { create } = creating({
        teamCreation: { clerk, discordServerId: SERVER_ID, discordCheck },
      });

      const answer = await create(userId, { name: "Acme" });

      expect(answer).toMatchObject(expected);
      if (answer.status !== 201)
        expect(TeamCreationRefusalBody.parse(answer.body)).toEqual(answer.body);
      expect(asked).toEqual([[userId, SERVER_ID]]);
      expect(sent.create).toHaveLength(kind === "in_discord_server" ? 1 : 0);
    },
  );

  // #1721: Warden is open to anyone, so a refusal names no community a Team is kept for; the reason stays in the body.
  it("refuses someone outside the Discord server in words that name no community", async () => {
    const { discordCheck } = stubDiscord("not_in_discord_server");
    const { clerk } = fakeClerk();
    const { create } = creating({
      teamCreation: { clerk, discordServerId: SERVER_ID, discordCheck },
    });

    const answer = await create(newUser(), { name: "Acme" });

    expect(answer.status).toBe(403);
    expect(answer.body).toEqual({
      error: "Creating a Team isn't open to you yet; you can still join a Team by Invitation",
      code: "team_creation_refused",
      reason: "not_in_discord_server",
    });
  });

  it("fails closed with no Discord check wired: 503 discord_unreachable, and one error line says so", async () => {
    const { clerk, sent } = fakeClerk();
    const { create, lines } = creating({ teamCreation: { clerk, discordServerId: SERVER_ID } });

    const answer = await create(newUser(), { name: "Acme" });

    expect(answer).toMatchObject({ status: 503, body: { code: "discord_unreachable" } });
    expect(sent.create).toEqual([]);
    const errors = logEntries(lines.join("")).filter((e) => e.severity === "ERROR");
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toMatch(/no Discord check is wired/);
  });

  it("creates the Team for someone in the server through the real check, over Clerk's token read and Discord's list (story 4)", async () => {
    const userId = newUser();
    const read: string[] = [];
    const asked: [string, string][] = [];
    const discordCheck = createDiscordCheck({
      discordToken: clerkDiscordToken({
        getUserOauthAccessToken: async (id, provider) => {
          read.push(`${id} ${provider}`);
          return { data: [{ token: "discord_token_in", scopes: ["identify", "guilds"] }] };
        },
      }),
      discordServers: {
        includes: async (token, serverId) => {
          asked.push([token, serverId]);
          return "in_server";
        },
      },
      logger: createLogger(() => {}),
    });
    const { clerk, sent } = fakeClerk();
    const { create, lines } = creating({
      teamCreation: { clerk, discordServerId: SERVER_ID, discordCheck },
    });

    const answer = await create(userId, { name: "Acme" });

    expect(answer.status).toBe(201);
    expect(sent.create).toEqual([{ name: "Acme", createdBy: userId }]);
    expect(read).toEqual([`${userId} discord`]);
    expect(asked).toEqual([["discord_token_in", SERVER_ID]]);
    expect(lines.join("")).not.toContain("discord_token_in");
  });

  // #855, bug 1: `undefined` from the route's switch means "may create", so an answer outside the five fails closed.
  it.each([
    ["a kind outside the five", { kind: "rate_limited" }, "rate_limited"],
    ["an answer with no kind", undefined, undefined],
  ])(
    "answers %s 503 discord_unreachable, creating nothing, one error line a try, taken back",
    async (_name, answer, kind) => {
      const userId = newUser();
      const wouldBe = newTeam();
      const { clerk, sent } = fakeClerk({ create: async () => ({ id: wouldBe }) });
      const discordCheck = {
        check: async () => answer as unknown as DiscordCheck,
      } satisfies DiscordChecker;
      const { create, lines } = creating({
        teamCreation: { clerk, discordServerId: SERVER_ID, discordCheck, now: () => 0 },
      });

      for (let i = 0; i < 6; i++) {
        const answered = await create(userId, { name: "Acme" });
        expect(answered).toMatchObject({ status: 503, body: { code: "discord_unreachable" } });
      }
      expect(sent.create).toEqual([]);
      expect(await stored(wouldBe)).toEqual(nothingStored);
      const errors = logEntries(lines.join("")).filter((e) => e.severity === "ERROR");
      expect(errors).toHaveLength(6);
      expect(errors[0]).toEqual({
        userId,
        kind,
        severity: "ERROR",
        message: expect.stringMatching(/answer outside its five/),
        time: expect.any(String),
      });
    },
  );

  it("fires the check's signal as it answers 503 discord_unreachable at its timeout, so the check's call to Discord stops (#908)", async () => {
    const signals: (AbortSignal | undefined)[] = [];
    const discordCheck: DiscordChecker = {
      check: (_userId, _serverId, signal) => {
        signals.push(signal);
        return new Promise(() => {});
      },
    };
    const { create } = creating({
      teamCreation: {
        clerk: fakeClerk().clerk,
        discordServerId: SERVER_ID,
        discordCheck,
        clerkTimeoutMs: 20,
      },
    });

    const answer = await create(newUser(), { name: "Acme" });

    expect(answer).toMatchObject({ status: 503, body: { code: "discord_unreachable" } });
    expect(signals.map((signal) => signal?.aborted)).toEqual([true]);
  });

  it("still creates the Team for someone on the list with no Discord check wired", async () => {
    const founder = newUser();
    const { create } = creating({
      teamCreators: [founder],
      teamCreation: { clerk: fakeClerk().clerk, discordServerId: SERVER_ID },
    });

    expect((await create(founder, { name: "Acme" })).status).toBe(201);
  });
});

describe("POST /api/teams: the body", () => {
  const NO_NAME = "Give your Team a name";
  const INVISIBLE = "A Team name can't hold a control or invisible character, such as a newline";
  // One plain sentence for the first refusal, with no field name in front (#889).
  it.each([
    ["a missing name", {}, NO_NAME],
    ["an empty name", { name: "" }, NO_NAME],
    ["a body that isn't JSON", "{name: Acme", NO_NAME],
    ["a 65-character name", { name: "a".repeat(65) }, "A Team name is at most 64 characters"],
    ["a name with a newline", { name: "Acme\nTeam" }, INVISIBLE],
    [
      "a name with a leading joiner (U+200D)",
      { name: "\u{200D}Acme" },
      "A Team name can hold an invisible joiner only between two visible characters",
    ],
  ])("answers 400 for %s in plain words, and doesn't count it", async (_name, body, error) => {
    const userId = newUser();
    const { clerk, sent } = fakeClerk();
    const { create } = creating({ teamCreation: { clerk } });

    for (let i = 0; i < 6; i++) {
      const answer = await create(userId, body);
      expect(answer.status).toBe(400);
      expect(answer.body).toEqual({ error });
    }
    // Six 400s held nothing back: the five counted attempts are still there.
    for (let i = 0; i < 5; i++) expect((await create(userId, { name: "Acme" })).status).toBe(403);
    expect(sent.create).toEqual([]);
  });
});

describe("POST /api/teams: the rate limit", () => {
  it("answers each person's 6th counted attempt in an hour 429 with Retry-After, refusals and creates included", async () => {
    let clock = 1_000_000;
    const founder = newUser();
    const { clerk } = fakeClerk();
    const { create } = creating({
      teamCreators: [founder],
      teamCreation: { clerk, now: () => clock },
    });
    const refusedUser = newUser();

    for (let i = 0; i < 5; i++) expect((await create(founder, { name: "Acme" })).status).toBe(201);
    for (let i = 0; i < 5; i++)
      expect((await create(refusedUser, { name: "Acme" })).status).toBe(403);

    for (const userId of [founder, refusedUser]) {
      const held = await create(userId, { name: "Acme" });
      expect(held.status).toBe(429);
      expect(held.retryAfter).toBe("3600");
      // It counts tries, refusals included, so it speaks of tries, not Teams created (#889).
      expect(held.body).toEqual({
        error: "A person may try to create a Team at most 5 times an hour",
      });
    }

    clock += 60 * 60 * 1000;
    expect((await create(founder, { name: "Acme" })).status).toBe(201);
  });

  it("takes a 503 back, as the person is told to try again", async () => {
    const { create } = creating({
      teamCreation: {
        clerk: fakeClerk().clerk,
        discordServerId: SERVER_ID,
        discordCheck: stubDiscord("discord_unreachable").discordCheck,
        now: () => 0,
      },
    });
    const userId = newUser();

    for (let i = 0; i < 7; i++) expect((await create(userId, { name: "Acme" })).status).toBe(503);
  });

  it("doesn't hold another person by someone else's attempts", async () => {
    const { create } = creating({ teamCreation: { clerk: fakeClerk().clerk, now: () => 0 } });
    const busy = newUser();

    for (let i = 0; i < 5; i++) await create(busy, { name: "Acme" });
    expect((await create(busy, { name: "Acme" })).status).toBe(429);
    expect((await create(newUser(), { name: "Acme" })).status).toBe(403);
  });
});

/** A Clerk session lookup answering `task` as the session's current one (or throwing), keeping each session asked. */
function fakeSessionTasks(task: string | undefined | "throws") {
  const asked: string[] = [];
  const sessionTasks: SessionTasks = {
    currentTask: async (sessionId) => {
      asked.push(sessionId);
      if (task === "throws") throw new Error("Clerk is down");
      return task;
    },
  };
  return { sessionTasks, asked };
}

/** A pending session's claims, as Clerk writes them for someone in no Organization: `sts: "pending"`, no `o`. */
const PENDING = { v: 2, sts: "pending", sid: "sess_pending_939" };

// A pending session (`sts: "pending"`) waits on a Clerk session task, and its token doesn't say which. Only the
// choose-organization task is Warden's to finish, by creating a Team, so Clerk is asked before one is created (#939).
describe("POST /api/teams: a pending session (#939)", () => {
  it("creates the Team when Clerk says the session's current task is choose-organization", async () => {
    const userId = newUser();
    const { clerk, sent } = fakeClerk();
    const { sessionTasks, asked } = fakeSessionTasks("choose-organization");
    const { create } = creating({ teamCreation: { clerk, limit: "open", sessionTasks } });

    const answer = await create(userId, { name: "Acme" }, PENDING);

    expect(answer.status).toBe(201);
    const { team } = CreatedTeamBody.parse(answer.body);
    expect(asked).toEqual(["sess_pending_939"]);
    expect(sent.create).toEqual([{ name: "Acme", createdBy: userId }]);
    expect((await stored(team)).teams).toEqual([{ id: team }]);
  });

  it.each([["setup-mfa"]])(
    "refuses a session whose current task is %s, creating no Organization and no Team",
    async (task) => {
      const userId = newUser();
      const { clerk, sent } = fakeClerk();
      const { sessionTasks, asked } = fakeSessionTasks(task);
      const { create, lines } = creating({ teamCreation: { clerk, limit: "open", sessionTasks } });

      const answer = await create(userId, { name: "Acme" }, PENDING);

      expect(answer).toEqual({
        status: 403,
        body: {
          error: "Finish signing in first; no Team was created",
          code: "session_task_pending",
        },
        retryAfter: null,
      });
      expect(asked).toEqual(["sess_pending_939"]);
      // Clerk names a Team's id, so with no create there's no Team a row could be written for.
      expect(sent.create).toEqual([]);
      expect(logged(lines, "INFO", "Team creation refused")).toEqual([
        {
          userId,
          reason: "pending_session_task",
          task,
          severity: "INFO",
          message: "Team creation refused",
          time: expect.any(String),
        },
      ]);
    },
  );

  it("refuses a session Clerk lists no task for, creating no Organization and no Team", async () => {
    const { clerk, sent } = fakeClerk();
    const { sessionTasks } = fakeSessionTasks(undefined);
    const { create } = creating({ teamCreation: { clerk, limit: "open", sessionTasks } });

    const answer = await create(newUser(), { name: "Acme" }, PENDING);

    expect(answer.status).toBe(403);
    expect(answer.body).toEqual({
      error: "Finish signing in first; no Team was created",
      code: "session_task_pending",
    });
    expect(sent.create).toEqual([]);
  });

  it("refuses with 503 clerk_unreachable when the lookup throws, creating nothing and taking the attempt back", async () => {
    const userId = newUser();
    const { clerk, sent } = fakeClerk();
    const { sessionTasks } = fakeSessionTasks("throws");
    const { create, lines } = creating({
      teamCreation: { clerk, limit: "open", sessionTasks, now: () => 0 },
    });

    for (let i = 0; i < 6; i++) {
      const answer = await create(userId, { name: "Acme" }, PENDING);
      expect(answer.status).toBe(503);
      expect(answer.body).toEqual({ error: expect.any(String), code: "clerk_unreachable" });
    }
    expect(sent.create).toEqual([]);
    expect(
      logged(
        lines,
        "ERROR",
        "Clerk didn't say which task the session waits on; the Team wasn't created",
      ),
    ).toHaveLength(6);
  });

  it("refuses with 503 clerk_unreachable when the lookup doesn't answer in time", async () => {
    const { clerk, sent } = fakeClerk();
    const sessionTasks: SessionTasks = { currentTask: () => new Promise(() => {}) };
    const { create } = creating({
      teamCreation: { clerk, limit: "open", sessionTasks, clerkTimeoutMs: 20 },
    });

    const answer = await create(newUser(), { name: "Acme" }, PENDING);

    expect(answer).toMatchObject({ status: 503, body: { code: "clerk_unreachable" } });
    expect(sent.create).toEqual([]);
  });

  it.each([
    ["no session status", {}],
    ["an active session status", { sts: "active" }],
  ])("asks Clerk nothing for %s, and creates the Team", async (_name, claims) => {
    const { clerk } = fakeClerk();
    const { sessionTasks, asked } = fakeSessionTasks("setup-mfa");
    const { create } = creating({ teamCreation: { clerk, limit: "open", sessionTasks } });

    const answer = await create(newUser(), { name: "Acme" }, { v: 2, ...claims });

    expect(answer.status).toBe(201);
    expect(asked).toEqual([]);
  });

  it("asks Clerk only after the rate limit, so a held person sends Clerk nothing", async () => {
    const userId = newUser();
    const { sessionTasks, asked } = fakeSessionTasks("setup-mfa");
    const { create } = creating({
      teamCreation: { clerk: fakeClerk().clerk, limit: "open", sessionTasks, now: () => 0 },
    });

    for (let i = 0; i < 5; i++) await create(userId, { name: "Acme" }, PENDING);
    expect((await create(userId, { name: "Acme" }, PENDING)).status).toBe(429);
    expect(asked).toHaveLength(5);
  });

  // #939 review: Clerk answered, so taking the try back would let one person loop the shared key's calls unbounded.
  // #1008: so its words say the try counted and to wait, rather than "try again".
  it.each([401])(
    "counts the try when Clerk refuses the lookup (its %i), and its words say so",
    async (status) => {
      const userId = newUser();
      const asked: string[] = [];
      const sessionTasks: SessionTasks = {
        currentTask: async (sessionId) => {
          asked.push(sessionId);
          throw new ClerkRefusedLookup(status);
        },
      };
      const { clerk, sent } = fakeClerk();
      const { create, lines } = creating({
        teamCreation: { clerk, limit: "open", sessionTasks, now: () => 0 },
      });

      for (let i = 0; i < 5; i++) {
        const answer = await create(userId, { name: "Acme" }, PENDING);
        expect(answer).toEqual({
          status: 503,
          body: {
            error:
              "Clerk refused to answer; nothing was created, and this try counted toward your 5 an hour. Wait a few minutes before you try again",
            code: "clerk_unreachable",
          },
          retryAfter: null,
        });
      }
      expect((await create(userId, { name: "Acme" }, PENDING)).status).toBe(429);
      expect(asked).toHaveLength(5);
      expect(sent.create).toEqual([]);
      const errors = logged(
        lines,
        "ERROR",
        "Clerk refused to say which task the session waits on; the Team wasn't created",
      );
      expect(errors).toHaveLength(5);
      expect(errors[0]).toMatchObject({ userId, status });
    },
  );

  it("answers 401 not signed in when Clerk says the session ended (its 404), creating nothing", async () => {
    const userId = newUser();
    const { clerk, sent } = fakeClerk();
    const sessionTasks: SessionTasks = {
      currentTask: () => Promise.reject(new ClerkSessionEnded()),
    };
    const { create, lines } = creating({ teamCreation: { clerk, limit: "open", sessionTasks } });

    const answer = await create(userId, { name: "Acme" }, PENDING);

    // The words signing in answers, so the dashboard takes its session-ended path.
    expect(answer).toEqual({ status: 401, body: { error: "Not signed in" }, retryAfter: null });
    expect(sent.create).toEqual([]);
    expect(logged(lines, "INFO", "Team creation refused")).toEqual([
      expect.objectContaining({ userId, reason: "session_ended" }),
    ]);
  });

  it("refuses a pending session with no session id with session_task_pending, asking Clerk nothing", async () => {
    const { clerk, sent } = fakeClerk();
    const { sessionTasks, asked } = fakeSessionTasks("choose-organization");
    const { create } = creating({ teamCreation: { clerk, limit: "open", sessionTasks } });

    const answer = await create(
      newUser(),
      { name: "Acme" },
      { v: 2, sts: "pending", sid: undefined },
    );

    expect(answer).toEqual({
      status: 403,
      body: { error: "Finish signing in first; no Team was created", code: "session_task_pending" },
      retryAfter: null,
    });
    expect(TeamCreationRefusalBody.parse(answer.body)).toEqual(answer.body);
    expect(asked).toEqual([]);
    expect(sent.create).toEqual([]);
  });

  it("stops the lookup's call once it doesn't answer in time", async () => {
    let signal: AbortSignal | undefined;
    const sessionTasks: SessionTasks = {
      currentTask: (_sessionId, given) => {
        signal = given;
        return new Promise(() => {});
      },
    };
    const { create } = creating({
      teamCreation: { clerk: fakeClerk().clerk, limit: "open", sessionTasks, clerkTimeoutMs: 20 },
    });

    const answer = await create(newUser(), { name: "Acme" }, PENDING);

    expect(answer).toMatchObject({ status: 503, body: { code: "clerk_unreachable" } });
    expect(signal?.aborted).toBe(true);
  });
});

describe("POST /api/teams: when Clerk or the write fails", () => {
  it("answers 503 clerk_unreachable when Clerk throws, writing nothing and taking the attempt back", async () => {
    const founder = newUser();
    const { clerk } = fakeClerk({
      create: () => Promise.reject(new Error("Clerk is down")),
    });
    const { create } = creating({ teamCreators: [founder], teamCreation: { clerk } });

    for (let i = 0; i < 6; i++) {
      const answer = await create(founder, { name: "Acme" });
      expect(answer).toMatchObject({ status: 503, body: { code: "clerk_unreachable" } });
      expect(TeamCreationRefusalBody.parse(answer.body)).toEqual(answer.body);
    }
  });

  it("answers 503 clerk_unreachable when Clerk is slower than the timeout, and deletes the Organization it makes late", async () => {
    const founder = newUser();
    const late = newTeam();
    const { clerk, sent } = fakeClerk({
      create: () => new Promise((resolve) => setTimeout(() => resolve({ id: late }), 150)),
    });
    const { create, lines } = creating({
      teamCreators: [founder],
      teamCreation: { clerk, clerkTimeoutMs: 20 },
    });

    const answer = await create(founder, { name: "Acme" });

    expect(answer).toMatchObject({ status: 503, body: { code: "clerk_unreachable" } });
    await vi.waitFor(() => expect(sent.delete).toEqual([late]));
    expect(await stored(late)).toEqual(nothingStored);
    await vi.waitFor(() =>
      expect(logEntries(lines.join("")).some((e) => e.organization === late)).toBe(true),
    );
  });

  // #906: each press while Clerk is slow would send one more create, and make (then delete) one more Organization.
  it("answers 503 clerk_unreachable without a second create while that person's late create is in flight, then calls Clerk again once it settles", async () => {
    const founder = newUser();
    const late = newTeam();
    const slowCreate = deferred<{ id: string }>();
    let creates = 0;
    const { clerk, sent } = fakeClerk({
      create: async () => (creates++ === 0 ? slowCreate.promise : { id: newTeam() }),
    });
    const { create } = creating({
      teamCreators: [founder],
      teamCreation: { clerk, clerkTimeoutMs: 20, now: () => 0 },
    });

    expect(await create(founder, { name: "Acme" })).toMatchObject({
      status: 503,
      body: { code: "clerk_unreachable" },
    });
    const held = await create(founder, { name: "Acme" });
    expect(held).toMatchObject({ status: 503, body: { code: "clerk_unreachable" } });
    expect(TeamCreationRefusalBody.parse(held.body)).toEqual(held.body);
    expect(sent.create).toHaveLength(1);

    slowCreate.resolve({ id: late });
    await vi.waitFor(() => expect(sent.delete).toEqual([late]));

    expect((await create(founder, { name: "Acme" })).status).toBe(201);
    expect(sent.create).toHaveLength(2);
  });

  // #906 review: two presses at once (two tabs) both send a create; the first to settle mustn't free the person while
  // the other still runs.
  it("holds a person's presses while either of two late creates sent at once is still in flight", async () => {
    const founder = newUser();
    const late = [newTeam(), newTeam()];
    const slowCreates = [deferred<{ id: string }>(), deferred<{ id: string }>()];
    let creates = 0;
    const { clerk, sent } = fakeClerk({
      create: async () => slowCreates[creates++]?.promise ?? { id: newTeam() },
    });
    const { create } = creating({
      teamCreators: [founder],
      teamCreation: { clerk, clerkTimeoutMs: 20, now: () => 0 },
    });
    const clerkUnreachable = { status: 503, body: { code: "clerk_unreachable" } };

    const both = await Promise.all([
      create(founder, { name: "Acme" }),
      create(founder, { name: "Acme" }),
    ]);
    expect(both).toMatchObject([clerkUnreachable, clerkUnreachable]);
    expect(sent.create).toHaveLength(2);

    slowCreates[0]?.resolve({ id: late[0] ?? "" });
    await vi.waitFor(() => expect(sent.delete).toEqual([late[0]]));
    expect(await create(founder, { name: "Acme" })).toMatchObject(clerkUnreachable);
    expect(sent.create).toHaveLength(2);

    slowCreates[1]?.resolve({ id: late[1] ?? "" });
    await vi.waitFor(() => expect(sent.delete).toEqual(late));
    expect((await create(founder, { name: "Acme" })).status).toBe(201);
    expect(sent.create).toHaveLength(3);
  });

  it("answers 400 when Clerk refuses the name (its 422), writing nothing", async () => {
    const founder = newUser();
    const created: unknown[] = [];
    const clerk = clerkTeamOrganizations({
      createOrganization: async (params) => {
        created.push(params);
        throw new ClerkAPIResponseError("Clerk refused", {
          data: [{ code: "form_param_format_invalid", message: "bad", long_message: "bad name" }],
          status: 422,
        });
      },
      deleteOrganization: () => Promise.reject(new Error("nothing to delete")),
    });
    const { create } = creating({ teamCreators: [founder], teamCreation: { clerk } });

    const answer = await create(founder, { name: "Acme" });

    expect(answer).toEqual({
      status: 400,
      body: { error: "Clerk refused that name" },
      retryAfter: null,
    });
    expect(created).toHaveLength(1);
  });

  it("deletes the Organization and answers 500 when the Team write fails", async () => {
    const founder = newUser();
    const made = newTeam();
    const { clerk, sent } = fakeClerk({ create: async () => ({ id: made }) });
    const { create } = creating({
      teamCreators: [founder],
      withTeam: failingFirstCall(made, "before_commit"),
      teamCreation: { clerk },
    });

    const answer = await create(founder, { name: "Acme" });

    expect(answer.status).toBe(500);
    expect(sent.delete).toEqual([made]);
    expect(await stored(made)).toEqual(nothingStored);
  });

  it("logs the Organization id at error when that delete fails too", async () => {
    const founder = newUser();
    const made = newTeam();
    const { clerk } = fakeClerk({
      create: async () => ({ id: made }),
      delete: () => Promise.reject(new Error("Clerk is down")),
    });
    const { create, lines } = creating({
      teamCreators: [founder],
      withTeam: failingFirstCall(made, "before_commit"),
      teamCreation: { clerk },
    });

    expect((await create(founder, { name: "Acme" })).status).toBe(500);

    const errors = logEntries(lines.join("")).filter((e) => e.severity === "ERROR");
    expect(
      errors.some((e) => /couldn't delete/.test(String(e.message)) && e.organization === made),
    ).toBe(true);
  });

  it("keeps the Organization when Warden already has its Team (TeamAlreadyCreated), answering 500", async () => {
    const founder = newUser();
    const taken = newTeam();
    await writeCreatedTeam(withTeam, { team: taken, userId: "user_first" });
    const { clerk, sent } = fakeClerk({ create: async () => ({ id: taken }) });
    const { create } = creating({ teamCreators: [founder], teamCreation: { clerk } });

    const answer = await create(founder, { name: "Acme" });

    expect(answer.status).toBe(500);
    expect(sent.delete).toEqual([]);
    expect((await stored(taken)).members).toEqual([{ user_id: "user_first", role: "admin" }]);
  });

  it("keeps the Organization when the write committed and only its answer was lost", async () => {
    const founder = newUser();
    const made = newTeam();
    const { clerk, sent } = fakeClerk({ create: async () => ({ id: made }) });
    const { create } = creating({
      teamCreators: [founder],
      withTeam: failingFirstCall(made, "after_commit"),
      teamCreation: { clerk },
    });

    expect((await create(founder, { name: "Acme" })).status).toBe(500);
    expect(sent.delete).toEqual([]);
    expect((await stored(made)).teams).toEqual([{ id: made }]);
  });

  it("keeps the Organization and logs its id when the Team can't be read back after a failed write", async () => {
    const founder = newUser();
    const made = newTeam();
    const { clerk, sent } = fakeClerk({ create: async () => ({ id: made }) });
    const { create, lines } = creating({
      teamCreators: [founder],
      withTeam: failingEveryCall(made),
      teamCreation: { clerk },
    });

    expect((await create(founder, { name: "Acme" })).status).toBe(500);
    expect(sent.delete).toEqual([]);
    const errors = logEntries(lines.join("")).filter((e) => e.severity === "ERROR");
    expect(
      errors.some((e) => /couldn't tell/.test(String(e.message)) && e.organization === made),
    ).toBe(true);
  });

  it("logs Clerk's refusal of the name with its status and code and the user id, never the name", async () => {
    const founder = newUser();
    const clerk = clerkTeamOrganizations({
      createOrganization: () => Promise.reject(clerkError(422, "form_param_format_invalid")),
      deleteOrganization: () => Promise.reject(new Error("nothing to delete")),
    });
    const { create, lines } = creating({ teamCreators: [founder], teamCreation: { clerk } });

    await create(founder, { name: "Secret name" });

    expect(logged(lines, "WARNING", "Clerk refused the Team's name")).toEqual([
      {
        userId: founder,
        status: 422,
        clerkCode: "form_param_format_invalid",
        severity: "WARNING",
        message: "Clerk refused the Team's name",
        time: expect.any(String),
      },
    ]);
    expect(lines.join("")).not.toContain("Secret name");
  });

  it.each([
    [401, "authentication_invalid"],
    [403, "organization_not_enabled"],
  ])(
    "answers Clerk's %i as 503 clerk_unreachable, taken back, as it isn't the name at fault",
    async (status, code) => {
      const founder = newUser();
      const clerk = clerkTeamOrganizations({
        createOrganization: () => Promise.reject(clerkError(status, code)),
        deleteOrganization: () => Promise.reject(new Error("nothing to delete")),
      });
      const { create, lines } = creating({
        teamCreators: [founder],
        teamCreation: { clerk, now: () => 0 },
      });

      for (let i = 0; i < 6; i++) {
        const answer = await create(founder, { name: "Acme" });
        expect(answer).toMatchObject({ status: 503, body: { code: "clerk_unreachable" } });
      }
      const errors = logEntries(lines.join("")).filter((e) => e.severity === "ERROR");
      expect(errors[0]).toMatchObject({ userId: founder, status, clerkCode: code });
    },
  );
});

describe("POST /api/teams: a Discord check that doesn't answer", () => {
  it("answers 503 discord_unreachable after the timeout, taken back, without asking Clerk", async () => {
    const { clerk, sent } = fakeClerk();
    const discordCheck: DiscordChecker = { check: () => new Promise(() => {}) };
    const { create } = creating({
      teamCreation: {
        clerk,
        discordServerId: SERVER_ID,
        discordCheck,
        clerkTimeoutMs: 20,
        now: () => 0,
      },
    });
    const userId = newUser();

    for (let i = 0; i < 6; i++) {
      const answer = await create(userId, { name: "Acme" });
      expect(answer).toMatchObject({ status: 503, body: { code: "discord_unreachable" } });
    }
    expect(sent.create).toEqual([]);
  });

  // #906: a timed-out check runs on, so each retry starting one more would let one person start any number of them.
  const unreachable = { status: 503, body: { code: "discord_unreachable" } };

  /** The app under discord with a server id, its Discord check `slow`'s and its timeout short. */
  const slowly = (
    slow: { discordCheck: DiscordChecker },
    { clerkTimeoutMs = 20, now = () => 0 }: { clerkTimeoutMs?: number; now?: () => number } = {},
  ) => {
    const { clerk, sent } = fakeClerk();
    const { create, lines } = creating({
      teamCreation: {
        clerk,
        discordServerId: SERVER_ID,
        discordCheck: slow.discordCheck,
        clerkTimeoutMs,
        now,
      },
    });
    return { create, lines, sent };
  };

  it("answers a second press 503 while that person's check still runs, asking Discord once", async () => {
    const slow = slowDiscord();
    const { create } = slowly(slow);
    const userId = newUser();

    expect(await create(userId, { name: "Acme" })).toMatchObject(unreachable);
    expect(await create(userId, { name: "Acme" })).toMatchObject(unreachable);

    expect(slow.asked).toEqual([[userId, SERVER_ID]]);
  });

  it("gives a retry that joined the running check its late answer: in the server, so the Team is created", async () => {
    const slow = slowDiscord();
    const clock = pressClock();
    const { create, sent } = slowly(slow, { clerkTimeoutMs: 200, now: clock.now });
    const userId = newUser();

    expect(await create(userId, { name: "Acme" })).toMatchObject(unreachable);
    const joined = clock.reached();
    const retry = create(userId, { name: "Acme" });
    await joined;
    slow.running[0]?.resolve({ kind: "in_discord_server" });

    const answer = await retry;
    expect(answer.status).toBe(201);
    expect(CreatedTeamBody.parse(answer.body).name).toBe("Acme");
    expect(slow.asked).toEqual([[userId, SERVER_ID]]);
    expect(sent.create).toEqual([{ name: "Acme", createdBy: userId }]);
  });

  it("starts a fresh check on the next press once the running one settles, keeping nothing of its answer", async () => {
    const slow = slowDiscord();
    const { create } = slowly(slow);
    const userId = newUser();

    expect(await create(userId, { name: "Acme" })).toMatchObject(unreachable);
    slow.running[0]?.resolve({ kind: "discord_unreachable" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await create(userId, { name: "Acme" })).toMatchObject(unreachable);

    expect(slow.asked).toEqual([
      [userId, SERVER_ID],
      [userId, SERVER_ID],
    ]);
  });

  it("answers each press waiting on a check that throws 503 discord_unreachable, with no unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const slow = slowDiscord();
      const clock = pressClock();
      // Long enough that the throw, not the timeout, answers both presses.
      const { create, lines } = slowly(slow, { clerkTimeoutMs: 1_000, now: clock.now });
      const userId = newUser();

      let joined = clock.reached();
      const first = create(userId, { name: "Acme" });
      await joined;
      joined = clock.reached();
      const second = create(userId, { name: "Acme" });
      await joined;
      slow.running[0]?.reject(new Error("the check broke"));

      expect(await first).toMatchObject(unreachable);
      expect(await second).toMatchObject(unreachable);
      expect(slow.asked).toEqual([[userId, SERVER_ID]]);
      expect(
        logged(lines, "ERROR", "the Discord check failed; the Team wasn't created"),
      ).toHaveLength(2);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  /**
   * A Discord check the route can stop, as the real one is (#908): its first Clerk token read answers only when a case
   * says (`lateRead`), any other at once; then Discord's list answers in_discord_server, unless the check was stopped
   * first, as a stopped call to Discord never answers. `signals` holds each check's signal, in the order started.
   */
  function stoppableDiscord() {
    const signals: AbortSignal[] = [];
    const lateRead = deferred<void>();
    const discordCheck: DiscordChecker = {
      check: async (_userId, _serverId, signal) => {
        signals.push(signal!);
        if (signals.length === 1) await lateRead.promise;
        return { kind: signal!.aborted ? "discord_unreachable" : "in_discord_server" };
      },
    };
    return { discordCheck, signals, lateRead };
  }

  it("gives a retry sent after the first press gave up a fresh check once the stopped one settles, so Clerk's late token read still answers it (#908)", async () => {
    const stoppable = stoppableDiscord();
    const clock = pressClock();
    const { create, sent } = slowly(stoppable, { clerkTimeoutMs: 200, now: clock.now });
    const userId = newUser();

    expect(await create(userId, { name: "Acme" })).toMatchObject(unreachable);
    const joined = clock.reached();
    const retry = create(userId, { name: "Acme" });
    await joined;
    // It waits on the stopped check rather than start another beside it (#906).
    expect(stoppable.signals).toHaveLength(1);
    stoppable.lateRead.resolve();

    expect((await retry).status).toBe(201);
    expect(stoppable.signals.map((signal) => signal.aborted)).toEqual([true, false]);
    expect(sent.create).toEqual([{ name: "Acme", createdBy: userId }]);
  });

  it("keeps a check going while a press that joined it still waits, though the first press gave up (#908)", async () => {
    const stoppable = stoppableDiscord();
    const clock = pressClock();
    const { create } = slowly(stoppable, { clerkTimeoutMs: 400, now: clock.now });
    const userId = newUser();

    const first = create(userId, { name: "Acme" });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const joined = clock.reached();
    const second = create(userId, { name: "Acme" });
    await joined;
    expect(await first).toMatchObject(unreachable);
    stoppable.lateRead.resolve();

    expect((await second).status).toBe(201);
    expect(stoppable.signals.map((signal) => signal.aborted)).toEqual([false]);
  });

  it("starts another person's own check while the first person's still runs", async () => {
    const slow = slowDiscord();
    const { create } = slowly(slow);
    const first = newUser();
    const other = newUser();

    expect(await create(first, { name: "Acme" })).toMatchObject(unreachable);
    expect(await create(other, { name: "Acme" })).toMatchObject(unreachable);

    expect(slow.asked).toEqual([
      [first, SERVER_ID],
      [other, SERVER_ID],
    ]);
  });
});

/** Clerk's refusal with `status` and its first error's `code`, as the SDK throws it. */
const clerkError = (status: number, code: string) =>
  new ClerkAPIResponseError("Clerk refused", {
    data: [{ code, message: "refused", long_message: "Clerk refused" }],
    status,
  });

/**
 * The suite's withTeam, with its first call for `team` (the Team write) failing: before its commit, so nothing is
 * written, or after it, so the Team is written and only the answer is lost.
 */
function failingFirstCall(team: string, when: "before_commit" | "after_commit"): WithTeam {
  let failed = false;
  return async (id, work) => {
    if (id !== team || failed) return withTeam(id, work);
    failed = true;
    if (when === "after_commit") await withTeam(id, work);
    throw new Error("the connection dropped");
  };
}

/** The suite's withTeam, with every call for `team` failing before it reaches the database. */
function failingEveryCall(team: string): WithTeam {
  return async (id, work) => {
    if (id === team) throw new Error("the database is down");
    return withTeam(id, work);
  };
}
