// An Admin's place in their first day at the API (#945): `PUT /api/me/first-day/place` saves the signed-in
// Admin's own place, only one the first day's script has, and `GET /api/me/first-day` answers it, so a returning Admin
// carries on. Each person and each Team keep their own. Through the real app on the suite's shared database, each case
// with Teams of its own.
import {
  FirstDayBody,
  FirstDayPlaceChangeBody,
  type FirstDayPlace,
  type Role,
} from "@warden/contracts";
import type { Hono } from "hono";
import type { CryptoKey } from "jose";
import { sql } from "kysely";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import type { AppEnv } from "../src/app.ts";
import { createLogger } from "../src/log.ts";
import { createMembers, type Members } from "../src/members.ts";
import { createWithTeam, type WithTeam } from "../src/with-team.ts";
import { poolAs } from "./databases.ts";
import { ADMIN, call, newTeam, noClerk, testApp, testKey } from "./helpers.ts";

const PATH = "/api/me/first-day/place";

let key: CryptoKey;
let publicPem: string;
let pool: pg.Pool;
let withTeam: WithTeam;
let app: Hono<AppEnv>;

beforeAll(async () => {
  ({ privateKey: key, publicPem } = await testKey());
  pool = poolAs("warden_app", inject("testDatabase"));
  withTeam = createWithTeam(pool);
  ({ app } = testApp({ publicPem, withTeam }));
});

afterAll(async () => {
  await pool.end();
});

const PATCH_STEP: FirstDayPlace = {
  at: { at: "step", module: "patch", step: "add-product" },
  asked: ["guard", "patch"],
  started: ["patch"],
};
const INVITE: FirstDayPlace = {
  at: { at: "invite" },
  asked: ["guard", "patch", "vouch"],
  started: [],
};

const save = (as: string, team: string, body: unknown) =>
  call(app, key, "PUT", PATH, { as, teamId: team, body });

const placeOf = async (as: string, team: string) => {
  const res = await call(app, key, "GET", "/api/me/first-day", { as, teamId: team });
  expect(res.status).toBe(200);
  return FirstDayBody.parse(res.body).place;
};

/** The Team's first-day rows, read as that Team: whose, and the place stored. */
const rows = (team: string) =>
  withTeam(team, async (tx) => {
    const { rows } = await sql<{
      user_id: string;
      lands_on_me: boolean;
      dismissed_at: Date | null;
      place: unknown;
    }>`select user_id, lands_on_me, dismissed_at, place from first_days order by user_id`.execute(
      tx,
    );
    return rows;
  });

const teamOf = (people: [userId: string, role: Role][] = []) =>
  newTeam(withTeam, [[ADMIN, "admin"], ...people]);

describe("PUT /api/me/first-day/place: an Admin saves their place", () => {
  it("answers the place saved, and GET /api/me/first-day answers it after", async () => {
    const team = await teamOf();

    const res = await save(ADMIN, team, { place: PATCH_STEP });

    expect(res.status).toBe(200);
    expect(FirstDayPlaceChangeBody.parse(res.body)).toEqual({ place: PATCH_STEP });
    expect(await placeOf(ADMIN, team)).toEqual(PATCH_STEP);
  });

  it("answers null before any place is saved", async () => {
    const team = await teamOf();

    expect(await placeOf(ADMIN, team)).toBeNull();
  });

  it("keeps the latest place, and leaves whether the first day is hidden, and the first visit, as they were", async () => {
    const team = await teamOf();
    await call(app, key, "PUT", "/api/me/first-day", {
      as: ADMIN,
      teamId: team,
      body: { dismissed: true },
    });
    const [before] = await rows(team);

    await save(ADMIN, team, { place: PATCH_STEP });
    await save(ADMIN, team, { place: INVITE });

    expect(await rows(team)).toEqual([{ ...before, place: INVITE }]);
    expect(before!.dismissed_at).toBeInstanceOf(Date);
  });

  it("answers the saved place when the first day is hidden or brought back", async () => {
    const team = await teamOf();
    await save(ADMIN, team, { place: INVITE });

    const res = await call(app, key, "PUT", "/api/me/first-day", {
      as: ADMIN,
      teamId: team,
      body: { dismissed: true },
    });

    expect(FirstDayBody.parse(res.body).place).toEqual(INVITE);
  });

  it("stores a place for an Admin stored before first days existed, without making it their first visit", async () => {
    const team = await teamOf();

    await save(ADMIN, team, { place: INVITE });

    expect(await rows(team)).toMatchObject([{ user_id: ADMIN, lands_on_me: false }]);
  });

  it.each([
    ["a body that isn't JSON", '{"place": '],
    ["no place", {}],
    [
      "a position the first day's script doesn't have",
      { place: { ...INVITE, at: { at: "welcome" } } },
    ],
    [
      "a step of another module",
      { place: { ...INVITE, at: { at: "step", module: "vouch", step: "add-product" } } },
    ],
    ["a field the place doesn't have", { place: { ...INVITE, note: "hello" } }],
  ])("answers 400 for %s, writing nothing", async (_name, body) => {
    const team = await teamOf();
    await save(ADMIN, team, { place: PATCH_STEP });
    const before = await rows(team);

    const res = await save(ADMIN, team, body);

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "Send JSON with a place the conversation has" });
    expect(await rows(team)).toEqual(before);
  });
});

describe("whose place it is", () => {
  it("refuses a body naming another person, and never writes another Admin's place", async () => {
    const team = await teamOf([["user_grace", "admin"]]);
    await save("user_grace", team, { place: INVITE });

    const res = await save(ADMIN, team, { place: PATCH_STEP, userId: "user_grace" });

    expect(res.status).toBe(400);
    expect(await placeOf("user_grace", team)).toEqual(INVITE);
    expect(await placeOf(ADMIN, team)).toBeNull();
  });

  it("saves only the session's own place, whatever the query names", async () => {
    const team = await teamOf([["user_grace", "admin"]]);

    await call(app, key, "PUT", `${PATH}?userId=user_grace`, {
      as: ADMIN,
      teamId: team,
      body: { place: PATCH_STEP },
    });

    expect(await placeOf(ADMIN, team)).toEqual(PATCH_STEP);
    expect(await placeOf("user_grace", team)).toBeNull();
  });

  it.each<Role>(["member", "lead"])(
    "answers a %s 403, writing nothing: only an Admin's first day has the conversation",
    async (role) => {
      const team = await teamOf([["user_person", role]]);

      const res = await save("user_person", team, { place: INVITE });

      expect(res.status).toBe(403);
      expect(await rows(team)).toEqual([]);
    },
  );

  it("keeps the same Admin's places in two Teams apart", async () => {
    const a = await teamOf();
    const b = await teamOf();

    await save(ADMIN, a, { place: PATCH_STEP });

    expect(await placeOf(ADMIN, b)).toBeNull();
    expect(await placeOf(ADMIN, a)).toEqual(PATCH_STEP);
  });

  it("answers 403 no_team, writing nothing, when the leave step drops the Admin after requireRole let them in", async () => {
    const team = await teamOf([["user_grace", "admin"]]);
    const real = createMembers({
      withTeam,
      clerkOrganizations: noClerk,
      logger: createLogger(() => {}),
    });
    const members: Members = {
      ...real,
      setFirstDayPlace: async (change) => {
        await withTeam(team, (tx) =>
          tx.deleteFrom("team_members").where("user_id", "=", change.userId).execute(),
        );
        return real.setFirstDayPlace(change);
      },
    };
    const { app: dropping } = testApp({ publicPem, withTeam, members });

    const res = await call(dropping, key, "PUT", PATH, {
      as: "user_grace",
      teamId: team,
      body: { place: INVITE },
    });

    expect(res.status).toBe(403);
    expect(await rows(team)).toEqual([]);
  });
});

describe("a stored place the first day's script no longer has", () => {
  it("reads as null, so the conversation starts again", async () => {
    const team = await teamOf();
    await save(ADMIN, team, { place: PATCH_STEP });
    await withTeam(team, (tx) =>
      tx
        .updateTable("first_days")
        .set({ place: JSON.stringify({ ...PATCH_STEP, at: { at: "retired-step" } }) })
        .execute(),
    );

    expect(await placeOf(ADMIN, team)).toBeNull();
  });
});
