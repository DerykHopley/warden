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
import type { ClerkTeamOrganizations, DiscordCheck, DiscordChecker } from "../src/team-creation.ts";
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

/** A body sent as its text, unencoded, for a body that isn't JSON. */
class RawBody {
  readonly text: string;

  constructor(text: string) {
    this.text = text;
  }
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
    body: body instanceof RawBody ? body.text : JSON.stringify(body),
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

  // #855's verifier, item 1: the 403 with no limit reason logged nothing.
  it.each([
    ["the stubbed check's answer", stubDiscord("discord_sign_in_again").discordCheck],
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
    ["a spaces-only name", { name: "   " }, NO_NAME],
    ["a name that isn't a string", { name: 5 }, NO_NAME],
    ["a body that isn't JSON", new RawBody("{name: Acme"), NO_NAME],
    ["a 65-character name", { name: "a".repeat(65) }, "A Team name is at most 64 characters"],
    ["a name with a newline", { name: "Acme\nTeam" }, INVISIBLE],
    ["a name with a zero-width space (U+200B)", { name: "Acme\u{200B}Team" }, INVISIBLE],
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
