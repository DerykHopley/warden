// The Me page's first day at the API (People spec #561, stories 6 and 7; #615): `GET /api/me` says when a visit is a
// person's first, `GET /api/me/first-day` ends it and answers whether the first-day section is hidden with the Team's
// Privacy tier, and `PUT /api/me/first-day` hides it or brings it back. Each person and each Team keep their own.
// Through the real app on the suite's shared database, each case with Teams of its own.
import { randomUUID } from "node:crypto";
import { FirstDayBody, FirstDayStartBody, MeBody, NoTeamBody, type Role } from "@warden/contracts";
import type { Hono } from "hono";
import type { CryptoKey } from "jose";
import { sql } from "kysely";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import type { AppEnv } from "../src/app.ts";
import { createFindings } from "../src/findings/index.ts";
import { createLogger } from "../src/log.ts";
import { createMembers, type Members } from "../src/members.ts";
import { createHookSettings, type HookSettings } from "../src/modules/guard/hook-settings.ts";
import { createWithTeam, type WithTeam } from "../src/with-team.ts";
import { poolAs } from "./databases.ts";
import { ADMIN, call, newTeam, noClerk, sessionToken, testApp, testKey } from "./helpers.ts";

const PATH = "/api/me/first-day";

let key: CryptoKey;
let publicPem: string;
let pool: pg.Pool;
let withTeam: WithTeam;
let hookSettings: HookSettings;
let app: Hono<AppEnv>;

beforeAll(async () => {
  ({ privateKey: key, publicPem } = await testKey());
  pool = poolAs("warden_app", inject("testDatabase"));
  withTeam = createWithTeam(pool);
  hookSettings = createHookSettings({ withTeam });
  // The fake Clerk seam (helpers' `noClerk`): everyone opening an existing Team joins it as a Member.
  ({ app } = testApp({ publicPem, withTeam }));
});

afterAll(async () => {
  await pool.end();
});

const me = async (as: string, team: string) => {
  const res = await call(app, key, "GET", "/api/me", { as, teamId: team });
  expect(res.status).toBe(200);
  return MeBody.parse(res.body);
};

const read = (as: string, team: string, path = PATH) =>
  call(app, key, "GET", path, { as, teamId: team });

const change = (as: string, team: string, body: unknown) =>
  call(app, key, "PUT", PATH, { as, teamId: team, body });

/** The first-day answer `res` holds, after checking it's a 200 that parses as FirstDayBody. */
const firstDay = (res: { status: number; body: unknown }) => {
  expect(res.status).toBe(200);
  return FirstDayBody.parse(res.body);
};

/** The Team's first-day rows, read as that Team, with each row's transaction id (`xmin`), so a write shows. */
const rows = (team: string) =>
  withTeam(team, async (tx) => {
    const { rows } = await sql<{
      user_id: string;
      lands_on_me: boolean;
      dismissed_at: Date | null;
      xmin: string;
    }>`select user_id, lands_on_me, dismissed_at, xmin::text from first_days order by user_id`.execute(
      tx,
    );
    return rows;
  });

/**
 * An Admin's place as the first-day chat saved it in migration 0027's column (#945), before the path replaced the chat
 * (spec #1275): the column stays, no longer read or written.
 */
const OLD_PLACE = {
  at: { at: "step", module: "patch", step: "add-product" },
  asked: ["guard", "patch"],
  started: ["patch"],
};

/** Writes `place` into the person's first-day row, as the chat's save did. */
const storePlace = (team: string, userId: string, place: unknown) =>
  withTeam(team, (tx) =>
    tx
      .insertInto("first_days")
      .values({ team_id: team, user_id: userId, lands_on_me: false, place: JSON.stringify(place) })
      .onConflict((conflict) =>
        conflict.columns(["team_id", "user_id"]).doUpdateSet({ place: JSON.stringify(place) }),
      )
      .execute(),
  );

/** The place stored in the person's first-day row, as the column holds it. */
const storedPlace = (team: string, userId: string) =>
  withTeam(team, async (tx) => {
    const row = await tx
      .selectFrom("first_days")
      .select("place")
      .where("user_id", "=", userId)
      .executeTakeFirstOrThrow();
    return row.place;
  });

/** The 400 a change body PUT can't read answers, whatever field is wrong. */
const CHANGE_REFUSED =
  "Send JSON with dismissed as true or false, findingsSeen as true, or inviteSkipped as true";

/** The rows holding either of the person's own two facts (#1533), read as the Team. */
const facts = (team: string) =>
  withTeam(team, async (tx) => {
    const { rows } = await sql<{
      user_id: string;
      findings_seen_at: Date | null;
      invite_skipped_at: Date | null;
    }>`select user_id, findings_seen_at, invite_skipped_at from first_days
       where findings_seen_at is not null or invite_skipped_at is not null
       order by user_id`.execute(tx);
    return rows;
  });

/** What `as`'s own first day reads (`GET /api/me/first-day/start`). */
const startOf = async (as: string, team: string) => {
  const res = await read(as, team, `${PATH}/start`);
  expect(res.status).toBe(200);
  return FirstDayStartBody.parse(res.body);
};

/** The Team's first Repo Scan, a Patch one that found nothing. */
const scan = (team: string) =>
  createFindings({ withTeam, moveRules: {} }).reconcile({
    id: `scan-${randomUUID()}`,
    team,
    module: "patch",
    started_at: "2026-12-01T09:00:00Z",
    assets: [{ kind: "product", ref: "prod_search" }],
    rules: ["patch/known-cve"],
    observations: [],
  });

/** A Team whose people (its Admin, and these) were stored before first days existed: none has a first-day row. */
const teamOf = (people: [userId: string, role: Role][] = []) =>
  newTeam(withTeam, [[ADMIN, "admin"], ...people]);

describe("GET /api/me: a person's first visit", () => {
  it("answers firstVisit true from the first visit, still true on a second, and false once the first day is read", async () => {
    const team = await teamOf();

    expect((await me("user_grace", team)).firstVisit).toBe(true);
    expect((await me("user_grace", team)).firstVisit).toBe(true);

    firstDay(await read("user_grace", team));

    expect((await me("user_grace", team)).firstVisit).toBe(false);
  });

  it("reads the first day twice the same: still not dismissed, and the second read writes nothing", async () => {
    const team = await teamOf();
    await me("user_grace", team);

    expect(firstDay(await read("user_grace", team))).toMatchObject({ dismissed: false });
    const before = await rows(team);
    expect(firstDay(await read("user_grace", team))).toMatchObject({ dismissed: false });

    expect(before).toMatchObject([{ user_id: "user_grace", lands_on_me: false }]);
    expect(await rows(team)).toEqual(before);
  });

  it("answers firstVisit false, and dismissed false, to someone stored before first days existed (no row)", async () => {
    const team = await teamOf([["user_ada", "member"]]);

    expect((await me("user_ada", team)).firstVisit).toBe(false);
    expect(firstDay(await read("user_ada", team)).dismissed).toBe(false);
    expect(await rows(team)).toEqual([]);
  });
});

describe("PUT /api/me/first-day: hiding the first-day section and bringing it back", () => {
  it("answers dismissed true, and a later GET the same; dismissed false brings it back", async () => {
    const team = await teamOf();
    await me("user_grace", team);

    expect(firstDay(await change("user_grace", team, { dismissed: true })).dismissed).toBe(true);
    expect(firstDay(await read("user_grace", team)).dismissed).toBe(true);
    expect((await rows(team))[0]!.dismissed_at).toBeInstanceOf(Date);

    expect(firstDay(await change("user_grace", team, { dismissed: false })).dismissed).toBe(false);
    expect(firstDay(await read("user_grace", team)).dismissed).toBe(false);
    expect((await rows(team))[0]!.dismissed_at).toBeNull();
  });

  it("answers /api/me firstDayShown true until it's hidden, false then, and true once it's back (#945)", async () => {
    const team = await teamOf([["user_ada", "member"]]);
    // No first-day row: never hidden.
    expect((await me("user_ada", team)).firstDayShown).toBe(true);

    await change("user_ada", team, { dismissed: true });
    expect((await me("user_ada", team)).firstDayShown).toBe(false);

    await change("user_ada", team, { dismissed: false });
    expect((await me("user_ada", team)).firstDayShown).toBe(true);
  });

  it("stores a dismissal for someone stored before first days existed, without making it their first visit", async () => {
    const team = await teamOf([["user_ada", "member"]]);

    expect(firstDay(await change("user_ada", team, { dismissed: true })).dismissed).toBe(true);

    expect(await rows(team)).toMatchObject([{ user_id: "user_ada", lands_on_me: false }]);
    expect((await me("user_ada", team)).firstVisit).toBe(false);
  });

  it("leaves a first visit going when the section is dismissed before Me has read it", async () => {
    const team = await teamOf();
    await me("user_grace", team);

    await change("user_grace", team, { dismissed: true });

    expect((await me("user_grace", team)).firstVisit).toBe(true);
  });

  // FirstDayChangeBody's contracts test holds the body's other refusals.
  it("answers 400 for a body that isn't JSON, writing nothing", async () => {
    const team = await teamOf();
    await me("user_grace", team);
    const before = await rows(team);

    const res = await change("user_grace", team, '{"dismissed": tru');

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: CHANGE_REFUSED });
    expect(await rows(team)).toEqual(before);
  });
});

describe("PUT /api/me/first-day: findingsSeen, the person opening the Findings page (#1533)", () => {
  it("does nothing before the Team's first Scan, answering 200, and sets the time once it has had one", async () => {
    const team = await teamOf([["user_lead", "lead"]]);

    const early = await change("user_lead", team, { findingsSeen: true });
    expect(firstDay(early)).toEqual({ dismissed: false, privacyTier: "details" });
    expect(await facts(team)).toEqual([]);
    expect((await startOf("user_lead", team)).findingsSeen).toBe(false);

    await scan(team);
    firstDay(await change("user_lead", team, { findingsSeen: true }));

    expect(await facts(team)).toMatchObject([
      { user_id: "user_lead", findings_seen_at: expect.any(Date), invite_skipped_at: null },
    ]);
    expect((await startOf("user_lead", team)).findingsSeen).toBe(true);
  });

  it("keeps the first time on a repeat", async () => {
    const team = await teamOf([["user_mae", "member"]]);
    await scan(team);
    firstDay(await change("user_mae", team, { findingsSeen: true }));
    const [first] = await facts(team);

    firstDay(await change("user_mae", team, { findingsSeen: true }));

    expect((await facts(team))[0]!.findings_seen_at).toEqual(first!.findings_seen_at);
  });

  it("is the person's own: another person in the Team still reads findingsSeen false", async () => {
    const team = await teamOf([
      ["user_lead", "lead"],
      ["user_mae", "member"],
    ]);
    await scan(team);

    firstDay(await change("user_lead", team, { findingsSeen: true }));

    expect((await startOf("user_lead", team)).findingsSeen).toBe(true);
    expect((await startOf("user_mae", team)).findingsSeen).toBe(false);
  });

  it("leaves a hidden first day hidden, and answers it so", async () => {
    const team = await teamOf([["user_mae", "member"]]);
    await scan(team);
    await change("user_mae", team, { dismissed: true });

    expect(firstDay(await change("user_mae", team, { findingsSeen: true })).dismissed).toBe(true);
    expect(firstDay(await read("user_mae", team)).dismissed).toBe(true);
  });

  it.each<[string, unknown]>([
    ["false", false],
    ["a string", "yes"],
  ])("refuses findingsSeen as %s with 400, writing nothing", async (_what, value) => {
    const team = await teamOf([["user_mae", "member"]]);
    await scan(team);

    const res = await change("user_mae", team, { findingsSeen: value });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: CHANGE_REFUSED });
    expect(await facts(team)).toEqual([]);
  });
});

describe("PUT /api/me/first-day: inviteSkipped, an Admin's It's just me for now (#1533)", () => {
  it("sets it for an Admin, keeps the first time on a repeat, and the start reads it", async () => {
    const team = await teamOf();

    expect(firstDay(await change(ADMIN, team, { inviteSkipped: true }))).toEqual({
      dismissed: false,
      privacyTier: "details",
    });
    const [first] = await facts(team);
    expect(first).toMatchObject({ user_id: ADMIN, invite_skipped_at: expect.any(Date) });
    firstDay(await change(ADMIN, team, { inviteSkipped: true }));

    expect((await facts(team))[0]!.invite_skipped_at).toEqual(first!.invite_skipped_at);
    expect(await startOf(ADMIN, team)).toMatchObject({ invited: false, inviteSkipped: true });
  });

  it.each<Role>(["lead", "member"])(
    "answers a %s 403 with the usual refusal, writing nothing",
    async (role) => {
      const team = await teamOf([["user_person", role]]);

      const res = await change("user_person", team, { inviteSkipped: true, dismissed: true });

      expect(res.status).toBe(403);
      expect(res.body).toEqual({ error: "Your Role can't do this" });
      expect(await facts(team)).toEqual([]);
      expect((await startOf("user_person", team)).inviteSkipped).toBe(false);
    },
  );

  it("refuses inviteSkipped as false with 400, writing nothing", async () => {
    const team = await teamOf();

    const res = await change(ADMIN, team, { inviteSkipped: false });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: CHANGE_REFUSED });
    expect(await facts(team)).toEqual([]);
  });
});

describe("GET /api/me/first-day: the Team's Privacy tier, for every Role", () => {
  it.each<Role>(["member", "lead", "admin"])(
    "answers a %s details with no settings row, then content once an Admin sets it, and no other hook setting",
    async (role) => {
      const team = await teamOf([["user_person", role]]);
      await hookSettings.issueToken(team, { issuedBy: ADMIN });

      const before = await read("user_person", team);
      expect(before.body).toEqual({ dismissed: false, privacyTier: "details" });

      await hookSettings.setPrivacyTier(team, { tier: "content", setBy: ADMIN });

      const after = await read("user_person", team);
      expect(firstDay(after)).toEqual({ dismissed: false, privacyTier: "content" });
      // Exactly these fields: nothing of the hook token (its time, when the one before stops working).
      expect(Object.keys(after.body as object).sort()).toEqual(["dismissed", "privacyTier"]);
    },
  );

  it("answers PUT with the Team's Privacy tier too", async () => {
    const team = await teamOf([["user_person", "member"]]);
    await hookSettings.setPrivacyTier(team, { tier: "metadata", setBy: ADMIN });

    expect((await change("user_person", team, { dismissed: true })).body).toEqual({
      dismissed: true,
      privacyTier: "metadata",
    });
  });
});

describe("the place the first-day chat saved (spec #1275): kept in its column, no longer read or written", () => {
  it("answers GET /api/me/first-day with dismissed and the Privacy tier and no place, for an Admin with one stored", async () => {
    const team = await teamOf();
    await storePlace(team, ADMIN, OLD_PLACE);

    const res = await read(ADMIN, team);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ dismissed: false, privacyTier: "details" });
    expect(await storedPlace(team, ADMIN)).toEqual(OLD_PLACE);
  });

  it("hides and shows the first day with PUT /api/me/first-day, answering no place, and leaves the stored one", async () => {
    const team = await teamOf();
    await storePlace(team, ADMIN, OLD_PLACE);

    const hidden = await change(ADMIN, team, { dismissed: true });
    expect(hidden.status).toBe(200);
    expect(hidden.body).toEqual({ dismissed: true, privacyTier: "details" });
    expect(firstDay(await read(ADMIN, team)).dismissed).toBe(true);

    const shown = await change(ADMIN, team, { dismissed: false });
    expect(shown.body).toEqual({ dismissed: false, privacyTier: "details" });
    expect(firstDay(await read(ADMIN, team)).dismissed).toBe(false);
    expect(await storedPlace(team, ADMIN)).toEqual(OLD_PLACE);
  });

  it("saves nothing on PUT /api/me/first-day/place: it answers as any unknown API path, and the column is unchanged", async () => {
    const team = await teamOf();
    await storePlace(team, ADMIN, OLD_PLACE);
    const newer = { at: { at: "invite" }, asked: ["guard", "patch", "vouch"], started: [] };

    const res = await call(app, key, "PUT", `${PATH}/place`, {
      as: ADMIN,
      teamId: team,
      body: { place: newer },
    });

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "Not found" });
    expect(await storedPlace(team, ADMIN)).toEqual(OLD_PLACE);
  });
});

describe("/api/me/first-day: who may ask", () => {
  // Who may ask is requireRole("member")'s (require-role.test.ts): this shows only that both routes are behind it.
  it.each(["PUT", "GET"])("answers %s with no active Team 403 no_team", async (method) => {
    const token = await sessionToken(key, "user_grace");

    const res = await app.request(PATH, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      ...(method === "PUT" ? { body: JSON.stringify({ dismissed: true }) } : {}),
    });

    expect(res.status).toBe(403);
    expect(NoTeamBody.parse(await res.json()).code).toBe("no_team");
  });

  it.each(["PUT", "GET"])(
    "answers %s 403 no_team, writing nothing, when the leave step drops the person after requireRole let them in",
    async (method) => {
      const team = await teamOf([["user_grace", "member"]]);
      const real = createMembers({
        withTeam,
        clerkOrganizations: noClerk,
        logger: createLogger(() => {}),
      });
      /** The leave step's delete of the person's row, landing just before the first-day read or write. */
      const drop = (userId: string) =>
        withTeam(team, (tx) =>
          tx.deleteFrom("team_members").where("user_id", "=", userId).execute(),
        );
      const members: Members = {
        ...real,
        firstDay: async (team, userId) => (await drop(userId), real.firstDay(team, userId)),
        changeFirstDay: async (change) => (await drop(change.userId), real.changeFirstDay(change)),
      };
      const { app: dropping } = testApp({ publicPem, withTeam, members });

      const res = await call(dropping, key, method, PATH, {
        as: "user_grace",
        teamId: team,
        ...(method === "PUT" ? { body: { dismissed: true } } : {}),
      });

      expect(res.status).toBe(403);
      expect(NoTeamBody.parse(res.body).code).toBe("no_team");
      expect(await rows(team)).toEqual([]);
    },
  );
});

describe("PUT /api/me/first-day when the Privacy tier can't be read", () => {
  it("answers 500 and stores nothing", async () => {
    const team = await teamOf();
    const { app: failing } = testApp({
      publicPem,
      withTeam,
      privacyTierOf: async () => {
        throw new Error("the tier read failed");
      },
    });
    await me("user_grace", team);
    const before = await rows(team);

    const res = await call(failing, key, "PUT", PATH, {
      as: "user_grace",
      teamId: team,
      body: { dismissed: true },
    });

    expect(res.status).toBe(500);
    expect(await rows(team)).toEqual(before);
  });
});

describe("one person's first day and another's", () => {
  it("keeps Ada's section showing after Grace dismisses hers, whatever user id the request names", async () => {
    const team = await teamOf([
      ["user_ada", "member"],
      ["user_grace", "member"],
    ]);

    // A user id in the body or the query is never read: the person is always the session's.
    await change("user_grace", team, { dismissed: true, userId: "user_ada" });
    expect(firstDay(await read("user_grace", team, `${PATH}?userId=user_ada`)).dismissed).toBe(
      true,
    );

    expect(firstDay(await read("user_ada", team)).dismissed).toBe(false);
    expect((await rows(team)).map((row) => row.user_id)).toEqual(["user_grace"]);
  });
});

describe("Team B and Team A's first days", () => {
  it("keeps the same person's first days apart: dismissed in Team A, not in Team B, and no Team A row seen", async () => {
    const a = await teamOf([["user_grace", "member"]]);
    const b = await teamOf([["user_grace", "member"]]);

    expect(firstDay(await change("user_grace", a, { dismissed: true })).dismissed).toBe(true);

    expect(firstDay(await read("user_grace", b)).dismissed).toBe(false);
    // A query that forgets its Team still sees only Team B's rows: none.
    const seenByB = await withTeam(b, (tx) =>
      tx.selectFrom("first_days").select(["team_id", "user_id"]).execute(),
    );
    expect(seenByB).toEqual([]);
  });
});
