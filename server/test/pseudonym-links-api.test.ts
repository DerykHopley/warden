// A person links their laptop user name to their pseudonym (People spec #561, story 5; #610): `PUT /api/me/pseudonym`
// claims it, `GET /api/me/pseudonym` reads it back. The user name is never stored or logged, a claim is first come,
// and Teams stay apart. Through the real app on the suite's shared database, each case with Teams of its own.
import { randomBytes, randomUUID } from "node:crypto";
import {
  ConflictBody,
  NoTeamBody,
  PseudonymLinkBody,
  PseudonymLinkStatusBody,
  PseudonymRefusalBody,
} from "@warden/contracts";
import type { Hono } from "hono";
import type { CryptoKey } from "jose";
import { sql } from "kysely";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import type { AppEnv } from "../src/app.ts";
import {
  createAgentSessions,
  type AgentSessionTables,
} from "../src/modules/guard/agent-sessions.ts";
import { hookEventRoutes } from "../src/modules/guard/hook-event-routes.ts";
import { createHookSettings, type HookSettings } from "../src/modules/guard/hook-settings.ts";
import { HOOK_EVENTS_PATH } from "../src/modules/guard/managed-settings.ts";
import { pseudonymOfUserName } from "../src/modules/guard/pseudonym.ts";
import { createLogger } from "../src/log.ts";
import { createWithTeam, type WithTeam } from "../src/with-team.ts";
import { poolAs } from "./databases.ts";
import {
  ADMIN,
  call,
  giveLaptopProfile,
  newTeam,
  sessionToken,
  testApp,
  testKey,
} from "./helpers.ts";

const PATH = "/api/me/pseudonym";
/** The tests' own pseudonym key, a random 32 bytes as `hook-events-api.test.ts` makes it. */
const PSEUDONYM_KEY = randomBytes(32);

let key: CryptoKey;
let publicPem: string;
let pool: pg.Pool;
let withTeam: WithTeam;
let hookSettings: HookSettings;

beforeAll(async () => {
  ({ privateKey: key, publicPem } = await testKey());
  pool = poolAs("warden_app", inject("testDatabase"));
  withTeam = createWithTeam(pool);
  hookSettings = createHookSettings({ withTeam });
});

afterAll(async () => {
  await pool.end();
});

/** A user name no other case uses, so a search of tables and logs for it finds only this case's. */
const marker = () => `marker-${randomUUID()}`;

/**
 * The app with linking set up (the tests' key, wired as the start-up file wires it) unless `keyless`, and the hook
 * event routes on the same key. `lines` are every log line written, the hook's own included.
 */
function linksApp({ keyless = false } = {}) {
  const hookLines: string[] = [];
  const hook = hookEventRoutes({
    hookSettings,
    agentSessions: createAgentSessions({ withTeam }),
    pseudonymKey: PSEUDONYM_KEY,
    behindCloudRun: true,
    logger: createLogger((line) => hookLines.push(line)),
  });
  const { app, lines } = testApp({
    publicPem,
    withTeam,
    moduleRoutes: [hook],
    pseudonymOf: keyless ? undefined : pseudonymOfUserName(PSEUDONYM_KEY),
  });
  return { app, logged: () => [...lines, ...hookLines].join("\n") };
}

type App = Hono<AppEnv>;

const claim = (app: App, as: string, team: string, body: unknown) =>
  call(app, key, "PUT", PATH, { as, teamId: team, body });

const read = (app: App, as: string, team: string) =>
  call(app, key, "GET", PATH, { as, teamId: team });

/** The Team's links, read as that Team, with each row's transaction id (`xmin`), so a write shows. */
const links = (team: string) =>
  withTeam(team, async (tx) => {
    const { rows } = await sql<{
      user_id: string;
      pseudonym: string;
      linked_at: Date;
      linked_by: string;
      xmin: string;
    }>`select user_id, pseudonym, linked_at, linked_by, xmin::text from pseudonym_links
        order by user_id`.execute(tx);
    return rows;
  });

/** The developer (a pseudonym) of each of the Team's Agent sessions, as the hook stored it. */
const storedDevelopers = (team: string) =>
  withTeam(team, async (tx) => {
    const rows = await tx
      .$extendTables<AgentSessionTables>()
      .selectFrom("agent_sessions")
      .select("developer")
      .execute();
    return rows.map(({ developer }) => developer);
  });

/** Every row of the Team's links, Agent sessions and events, members and Role history, each read whole as text. */
const teamRowsAsText = (team: string) =>
  withTeam(team, async (tx) => {
    const { rows } = await sql<{ row: string }>`
      select t::text as row from pseudonym_links t
      union all select t::text from agent_sessions t
      union all select t::text from agent_events t
      union all select t::text from team_members t
      union all select t::text from role_history t`.execute(tx);
    return rows.map(({ row }) => row).join("\n");
  });

/** A Team of `people` Members (and its Admin), with a hook token. */
async function team(people: string[] = ["user_alice", "user_bob"]) {
  const id = await newTeam(withTeam, [
    [ADMIN, "admin"],
    ...people.map((p) => [p, "member"] as [string, "member"]),
  ]);
  const { token } = await hookSettings.issueToken(id, { issuedBy: ADMIN });
  return { team: id, token };
}

/** A SessionStart from a laptop whose user name is `developer`, sent with the Team's hook token. */
async function hookEvent(app: App, token: string, developer: string) {
  const res = await app.request(HOOK_EVENTS_PATH, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Forwarded-For": "198.51.100.7",
      Authorization: `Bearer ${token}`,
      "X-Warden-Developer": developer,
    },
    body: JSON.stringify({ session_id: `sess-${randomUUID()}`, hook_event_name: "SessionStart" }),
  });
  expect(res.status).toBe(204);
}

describe("PUT /api/me/pseudonym: claiming a link", () => {
  it("answers 201 with the pseudonym the hook stores for the same laptop user name in the Team", async () => {
    const { team: id, token } = await team();
    const { app } = linksApp();
    await hookEvent(app, token, "alice");

    const res = await claim(app, "user_alice", id, { userName: "alice" });

    expect(res.status).toBe(201);
    const body = PseudonymLinkBody.parse(res.body);
    expect(await storedDevelopers(id)).toEqual([body.pseudonym]);
  });

  // HTTP drops a header value's leading and trailing whitespace, so the hook never sees a user name's outer spaces
  // and tabs (#619).
  it.each([
    ["a trailing space", "alice ", "alice"],
    ["a leading space", " alice", "alice"],
    ["a trailing tab", "alice\t", "alice"],
    ["spaces inside it, which it keeps", "mae smith", "mae smith"],
  ])("gives the hook's pseudonym for a user name with %s", async (_name, userName, header) => {
    const { team: id, token } = await team();
    const { app } = linksApp();
    await hookEvent(app, token, header);

    const res = await claim(app, "user_alice", id, { userName });

    expect(res.status).toBe(201);
    const body = PseudonymLinkBody.parse(res.body);
    expect(await storedDevelopers(id)).toEqual([body.pseudonym]);
  });

  it("stores one link (person, pseudonym, when, by them) and the user name in no column, nor in any log line", async () => {
    const { team: id, token } = await team();
    const { app, logged } = linksApp();
    const userName = marker();
    await hookEvent(app, token, userName);

    const res = await claim(app, "user_alice", id, { userName });

    expect(res.status).toBe(201);
    const body = PseudonymLinkBody.parse(res.body);
    const rows = await links(id);
    expect(rows).toEqual([
      {
        user_id: "user_alice",
        pseudonym: body.pseudonym,
        linked_at: new Date(body.linkedAt),
        linked_by: "user_alice",
        xmin: expect.any(String),
      },
    ]);
    expect(await teamRowsAsText(id)).not.toContain(userName);
    expect(logged()).not.toContain(userName);
  });

  it("refuses a second person the same user name: 409 pseudonym_taken, naming nobody, the first link unchanged", async () => {
    const { team: id } = await team();
    const { app, logged } = linksApp();
    const userName = marker();
    expect((await claim(app, "user_alice", id, { userName })).status).toBe(201);
    const before = await links(id);

    const res = await claim(app, "user_bob", id, { userName });

    expect(res.status).toBe(409);
    expect(ConflictBody.parse(res.body).code).toBe("pseudonym_taken");
    expect(res.text).not.toContain("user_alice");
    expect(res.text).not.toContain(userName);
    expect(await links(id)).toEqual(before);
    expect(PseudonymLinkStatusBody.parse((await read(app, "user_bob", id)).body)).toEqual({
      link: null,
    });
    expect(logged()).not.toContain(userName);
  });

  it("refuses a person a second user name: 409 already_linked, their link unchanged", async () => {
    const { team: id } = await team();
    const { app, logged } = linksApp();
    const [first, second] = [marker(), marker()];
    expect((await claim(app, "user_alice", id, { userName: first })).status).toBe(201);
    const before = await links(id);

    const res = await claim(app, "user_alice", id, { userName: second });

    expect(res.status).toBe(409);
    expect(ConflictBody.parse(res.body).code).toBe("already_linked");
    expect(await links(id)).toEqual(before);
    expect(logged()).not.toContain(first);
    expect(logged()).not.toContain(second);
  });

  it("answers 200 with the same link when the person claims their own user name again, writing nothing", async () => {
    const { team: id } = await team();
    const { app, logged } = linksApp();
    const userName = marker();
    const first = await claim(app, "user_alice", id, { userName });
    const before = await links(id);

    const again = await claim(app, "user_alice", id, { userName });

    expect(again.status).toBe(200);
    expect(PseudonymLinkBody.parse(again.body)).toEqual(PseudonymLinkBody.parse(first.body));
    // The same row, by the same transaction: nothing was written.
    expect(await links(id)).toEqual(before);
    expect(logged()).not.toContain(userName);
  });

  it.each([
    ["a userName that names no developer (the literal $USER)", { userName: "$USER" }],
    ["a userName of only spaces", { userName: "   " }],
    ["no userName", {}],
    ["a userName that isn't a string", { userName: 7 }],
    ["a body that isn't JSON", '{"userName": "marker-not-json'],
  ])("answers 400 for %s, storing nothing", async (_name, body) => {
    const { team: id } = await team();
    const { app, logged } = linksApp();

    const res = await claim(app, "user_alice", id, body);

    expect(res.status).toBe(400);
    expect(await links(id)).toEqual([]);
    expect(logged()).not.toContain("marker-not-json");
  });

  // #673: the hook sends the bare user name, so a linked path would never match a session.
  it.each([["/home/ada"], ["/Users/ada"], ["C:\\Users\\ada"]])(
    "answers 400 user_name_is_path for the home folder path %s, storing nothing",
    async (userName) => {
      const { team: id } = await team();
      const { app } = linksApp();

      const res = await claim(app, "user_alice", id, { userName });

      expect(res.status).toBe(400);
      expect(PseudonymRefusalBody.parse(res.body).code).toBe("user_name_is_path");
      expect(await links(id)).toEqual([]);
    },
  );

  // #712: the hook sends what the shell fills in, so a variable, `~` or the command itself would never match a session.
  // #745: so would command substitution in backticks, and Windows' `%VAR%`.
  it.each([["$HOME"], ["$USER"], ["~"], ["echo $USER"], [" ~ada"], ["`whoami`"], ["%USERNAME%"]])(
    "answers 400 user_name_is_shell for the shell text %s, storing nothing",
    async (userName) => {
      const { team: id } = await team();
      const { app } = linksApp();

      const res = await claim(app, "user_alice", id, { userName });

      expect(res.status).toBe(400);
      expect(PseudonymRefusalBody.parse(res.body).code).toBe("user_name_is_shell");
      expect(await links(id)).toEqual([]);
    },
  );

  it("answers 503 without the pseudonym key, storing and logging nothing of it, while GET still answers", async () => {
    const { team: id } = await team();
    const { app, logged } = linksApp({ keyless: true });
    const userName = marker();

    const res = await claim(app, "user_alice", id, { userName });

    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: "Linking isn't set up here" });
    expect(await links(id)).toEqual([]);
    expect(logged()).not.toContain(userName);
    const status = await read(app, "user_alice", id);
    expect(status.status).toBe(200);
    expect(PseudonymLinkStatusBody.parse(status.body)).toEqual({ link: null });
  });

  it("leaves exactly one link when two people claim the same user name at once; the other gets 409 pseudonym_taken", async () => {
    const { team: id } = await team();
    const { app } = linksApp();
    const userName = marker();

    const answers = await Promise.all([
      claim(app, "user_alice", id, { userName }),
      claim(app, "user_bob", id, { userName }),
    ]);

    expect(answers.map((res) => res.status).sort()).toEqual([201, 409]);
    const refused = answers.find((res) => res.status === 409)!;
    expect(ConflictBody.parse(refused.body).code).toBe("pseudonym_taken");
    expect(await links(id)).toHaveLength(1);
  });
});

// Story 7, in part (#809): a person with a Laptop profile links their laptop by logging in with Guard Local, so a
// typed user name is refused; an existing typed link stays, and a person without a profile types one as before.
describe("PUT /api/me/pseudonym: a person with a Laptop profile", () => {
  it("answers 409 has_laptop_profile with the profile's words, writing no link and logging no user name", async () => {
    const { team: id } = await team();
    await giveLaptopProfile(withTeam, id, ["user_alice"]);
    const { app, logged } = linksApp();
    const userName = marker();

    const res = await claim(app, "user_alice", id, { userName });

    expect(res.status).toBe(409);
    expect(ConflictBody.parse(res.body)).toEqual({
      error:
        "Your Laptop profile links your laptop when you log in with Guard Local, so a user name can't be typed here.",
      code: "has_laptop_profile",
    });
    expect(await links(id)).toEqual([]);
    expect(logged()).not.toContain(userName);
  });

  it("keeps a link typed before the profile was given, which still reads back", async () => {
    const { team: id } = await team();
    const { app } = linksApp();
    const first = await claim(app, "user_alice", id, { userName: marker() });
    expect(first.status).toBe(201);
    await giveLaptopProfile(withTeam, id, ["user_alice"]);
    const before = await links(id);

    const again = await claim(app, "user_alice", id, { userName: marker() });

    expect(again.status).toBe(409);
    expect(ConflictBody.parse(again.body).code).toBe("has_laptop_profile");
    expect(await links(id)).toEqual(before);
    expect(PseudonymLinkStatusBody.parse((await read(app, "user_alice", id)).body)).toEqual({
      link: PseudonymLinkBody.parse(first.body),
    });
  });

  it("links a person without a profile as before, while another in the Team holds one", async () => {
    const { team: id } = await team();
    await giveLaptopProfile(withTeam, id, ["user_alice"]);
    const { app } = linksApp();

    const res = await claim(app, "user_bob", id, { userName: marker() });

    expect(res.status).toBe(201);
    expect(await links(id)).toHaveLength(1);
  });
});

describe("/api/me/pseudonym: who may ask", () => {
  it.each(["PUT", "GET"])("answers %s with no session 401", async (method) => {
    const { app } = linksApp();

    const res = await app.request(PATH, {
      method,
      headers: { "Content-Type": "application/json" },
      ...(method === "PUT" ? { body: JSON.stringify({ userName: "alice" }) } : {}),
    });

    expect(res.status).toBe(401);
  });

  it.each(["PUT", "GET"])(
    "answers %s with no active Team 403, as requireRole does",
    async (method) => {
      const { app } = linksApp();
      const token = await sessionToken(key, "user_alice");

      const res = await app.request(PATH, {
        method,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        ...(method === "PUT" ? { body: JSON.stringify({ userName: "alice" }) } : {}),
      });

      expect(res.status).toBe(403);
      expect(NoTeamBody.parse(await res.json()).code).toBe("no_team");
    },
  );
});

describe("GET /api/me/pseudonym: reading your own link", () => {
  it("answers the caller's own link after a claim, and null for another person in the Team who has none", async () => {
    const { team: id } = await team();
    const { app } = linksApp();
    const claimed = PseudonymLinkBody.parse(
      (await claim(app, "user_alice", id, { userName: "alice" })).body,
    );

    const own = await read(app, "user_alice", id);
    const other = await read(app, "user_bob", id);

    expect(own.status).toBe(200);
    expect(PseudonymLinkStatusBody.parse(own.body)).toEqual({ link: claimed });
    expect(other.status).toBe(200);
    expect(PseudonymLinkStatusBody.parse(other.body)).toEqual({ link: null });
  });
});

describe("Team B and Team A's links", () => {
  it("keeps the same person's links apart: null in Team B, the same user name another pseudonym there, no Team A row seen", async () => {
    const { team: a } = await team(["user_alice"]);
    const { team: b } = await team(["user_alice"]);
    const { app } = linksApp();
    const inA = PseudonymLinkBody.parse(
      (await claim(app, "user_alice", a, { userName: "alice" })).body,
    );

    expect(PseudonymLinkStatusBody.parse((await read(app, "user_alice", b)).body)).toEqual({
      link: null,
    });

    const res = await claim(app, "user_alice", b, { userName: "alice" });
    expect(res.status).toBe(201);
    const inB = PseudonymLinkBody.parse(res.body);
    expect(inB.pseudonym).not.toBe(inA.pseudonym);

    // A query that forgets its Team still sees only Team B's rows.
    const seenByB = await withTeam(b, (tx) =>
      tx.selectFrom("pseudonym_links").select(["team_id", "pseudonym"]).execute(),
    );
    expect(seenByB).toEqual([{ team_id: b, pseudonym: inB.pseudonym }]);
  });
});
