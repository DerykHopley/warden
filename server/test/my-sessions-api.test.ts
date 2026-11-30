// Story 8 at the API (People spec #561, slice 5a, #621): `GET /api/me/sessions`, a person's own Agent sessions, read
// through the pseudonym they linked, and the Findings on them. Sessions are posted through `POST /api/hook/events` with
// `X-Warden-Developer`, and judged in process with OpenRouter faked at its HTTP boundary, as
// `agent-session-api.test.ts` does. On the suite's shared database, with Teams of this file's own per case.
import { randomBytes, randomUUID } from "node:crypto";
import {
  fingerprint,
  FindingsBody,
  MeSessionsBody,
  MY_SESSIONS_LIMIT,
  NoTeamBody,
  type Finding,
  type Observation,
} from "@warden/contracts";
import { DEMO_OBSERVATIONS } from "@warden/contracts/demo";
import type { Hono } from "hono";
import type { CryptoKey } from "jose";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import type { AppEnv } from "../src/app.ts";
import { judgeSettings } from "../src/config.ts";
import { createFindings } from "../src/findings/index.ts";
import { toRow } from "../src/findings/rows.ts";
import { createLogger } from "../src/log.ts";
import { createMembers, type ClerkOrganizations } from "../src/members.ts";
import {
  createAgentSessions,
  type AgentSessionTables,
} from "../src/modules/guard/agent-sessions.ts";
import { hookEventRoutes } from "../src/modules/guard/hook-event-routes.ts";
import { createHookSettings, type HookSettings } from "../src/modules/guard/hook-settings.ts";
import { AGENT_SENDS_SECRETS } from "../src/modules/guard/judge-rules.ts";
import { HOOK_EVENTS_PATH } from "../src/modules/guard/managed-settings.ts";
import { pseudonym, pseudonymOfUserName } from "../src/modules/guard/pseudonym.ts";
import { agentSessionRoutes } from "../src/modules/guard/session-routes.ts";
import { runJudgeJob } from "../src/scan-job.ts";
import { judge, MOVE_RULES } from "../src/wiring.ts";
import { createWithTeam, type WithTeam } from "../src/with-team.ts";
import { poolAs } from "./databases.ts";
import { fakeOpenRouter, verdict } from "./fake-openrouter.ts";
import { ADMIN, call, newTeam, noClerk, testApp, testKey } from "./helpers.ts";

const PATH = "/api/me/sessions";
const PSEUDONYM_KEY = randomBytes(32);
const ALICE = "user_alice";
const BOB = "user_bob";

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

afterAll(() => pool.end());

type App = Hono<AppEnv>;

/**
 * The app with linking, the hook endpoint and the sessions route on one pseudonym key, as the start-up file wires
 * them, with `clerk` as its Clerk seam.
 */
function sessionsApp(clerk: ClerkOrganizations = noClerk): App {
  const agentSessions = createAgentSessions({ withTeam });
  const logger = createLogger(() => {});
  return testApp({
    publicPem,
    withTeam,
    clerkOrganizations: clerk,
    pseudonymOf: pseudonymOfUserName(PSEUDONYM_KEY),
    moduleRoutes: [
      hookEventRoutes({
        hookSettings,
        agentSessions,
        pseudonymKey: PSEUDONYM_KEY,
        behindCloudRun: true,
        logger,
      }),
      agentSessionRoutes({
        findings: createFindings({ withTeam, moveRules: MOVE_RULES }),
        agentSessions,
        members: createMembers({ withTeam, clerkOrganizations: clerk, logger }),
      }),
    ],
  }).app;
}

/** A Team of an Admin and `people` Members at the content tier, with a hook token. */
async function team(people: string[] = [ALICE, BOB]) {
  const id = await newTeam(withTeam, [
    [ADMIN, "admin"],
    ...people.map((p) => [p, "member"] as [string, "member"]),
  ]);
  const { token } = await hookSettings.issueToken(id, { issuedBy: ADMIN });
  await hookSettings.setPrivacyTier(id, { tier: "content", setBy: ADMIN });
  return { team: id, token };
}

/** A laptop user name no other case uses. */
const laptop = (who: string) => `${who}-${randomUUID()}`;

/** A session that reads `.env`, posted from `developer`'s laptop (or none). Answers its id. */
async function postSession(app: App, token: string, developer?: string) {
  const sessionId = `sess-${randomUUID()}`;
  for (const event of [
    { hook_event_name: "SessionStart", source: "startup" },
    {
      hook_event_name: "PostToolUse",
      tool_name: "Bash",
      tool_use_id: "toolu_1",
      tool_input: { command: "cat .env" },
      tool_response: { stdout: "PASTE_TOKEN=abc" },
    },
    { hook_event_name: "SessionEnd", reason: "exit" },
  ]) {
    const res = await app.request(HOOK_EVENTS_PATH, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": "198.51.100.9",
        ...(developer === undefined ? {} : { "X-Warden-Developer": developer }),
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ session_id: sessionId, ...event }),
    });
    expect(res.status).toBe(204);
  }
  return sessionId;
}

/** `as` links their laptop user name in `team`. */
async function link(app: App, as: string, team: string, userName: string) {
  const res = await call(app, key, "PUT", "/api/me/pseudonym", {
    as,
    teamId: team,
    body: { userName },
  });
  expect(res.status).toBe(201);
}

/** Judges the session with the fake model into one Open Finding, as the Judge Job does. */
async function judgeSession(team: string, sessionId: string) {
  const fake = fakeOpenRouter(() =>
    verdict([{ rule_id: AGENT_SENDS_SECRETS, summary: "The agent read .env", event_seqs: [1] }]),
  );
  const code = await runJudgeJob({
    team,
    sessionId,
    judge: judge({
      withTeam,
      settings: judgeSettings({
        OPENROUTER_API_KEY: "sk-or-v1-test",
        WARDEN_JUDGE_MODEL: "m/judge",
      }),
      fetch: fake.fetch,
      logger: createLogger(() => {}),
    }),
    logger: createLogger(() => {}),
  });
  expect(code).toBe(0);
}

/** A Guard Finding from `observation` on `team`, written straight into `findings` with `lifecycle`. Returns it. */
async function seedFinding(
  team: string,
  observation: Observation,
  lifecycle: Pick<Finding, "status" | "accepted_reason" | "accepted_until"> = {
    status: "open",
    accepted_reason: null,
    accepted_until: null,
  },
): Promise<Finding> {
  const finding: Finding = {
    ...observation,
    ...lifecycle,
    id: randomUUID(),
    team,
    module: "guard",
    fingerprint: fingerprint(observation.rule_id, observation.location),
    unconfirmed_fix: null,
    first_seen_scan: "scan-0",
    last_seen_scan: "scan-0",
    moved_to: null,
  };
  await withTeam(team, (tx) => tx.insertInto("findings").values(toRow(finding)).execute());
  return finding;
}

/** The demo's session Finding, moved onto `sessionId`. */
const onSession = (sessionId: string): Observation => ({
  ...DEMO_OBSERVATIONS.printed,
  asset: { kind: "agent_session", ref: sessionId },
});

/** `as` reads their sessions, with `query` after the path. The answer, parsed. */
async function mine(app: App, as: string, team: string, query = "") {
  const res = await call(app, key, "GET", `${PATH}${query}`, { as, teamId: team });
  expect(res.status).toBe(200);
  return MeSessionsBody.parse(res.body);
}

/** The Team's sessions as stored, keyed by id, each in the answer's words. */
const stored = (team: string) =>
  withTeam(team, async (tx) => {
    const rows = await tx
      .$extendTables<AgentSessionTables>()
      .selectFrom("agent_sessions")
      .selectAll()
      .execute();
    return new Map(
      rows.map((row) => [
        row.session_id,
        {
          session_id: row.session_id,
          started_at: row.started_at.toISOString(),
          ended_at: row.ended_at?.toISOString() ?? null,
          judged_at: row.judged_at?.toISOString() ?? null,
          outcome: row.outcome,
        },
      ]),
    );
  });

/** `count` sessions under `developer`'s pseudonym in `team`, one a minute apart, written straight into the table. */
async function seedSessions(team: string, developer: string, count: number) {
  const base = Date.parse("2026-11-01T09:00:00.000Z");
  const ids = Array.from(
    { length: count },
    (_, i) => `sess-${String(i).padStart(3, "0")}-${randomUUID()}`,
  );
  await withTeam(team, (tx) =>
    tx
      .$extendTables<AgentSessionTables>()
      .insertInto("agent_sessions")
      .values(
        ids.map((session_id, i) => ({
          team_id: team,
          session_id,
          developer: pseudonym(PSEUDONYM_KEY, team, developer),
          agent: "claude-code" as const,
          started_at: new Date(base + i * 60_000),
          ended_at: null,
          judged_at: null,
          outcome: null,
        })),
      )
      .execute(),
  );
  return ids;
}

describe("GET /api/me/sessions: a linked person's own sessions", () => {
  it("answers their sessions newest first, as stored, including one stored before they linked", async () => {
    const { team: id, token } = await team();
    const app = sessionsApp();
    const alice = laptop("alice");
    const before = await postSession(app, token, alice);
    await link(app, ALICE, id, alice);
    const after = await postSession(app, token, alice);
    await judgeSession(id, after);

    const body = await mine(app, ALICE, id);

    const rows = await stored(id);
    expect(body.linked).toBe(true);
    expect(body.more).toBe(false);
    expect(body.sessions).toEqual([rows.get(after), rows.get(before)]);
    expect(body.sessions[0]!.outcome).toBe("flagged");
    expect(body.sessions[0]!.judged_at).not.toBeNull();
    expect(body.sessions[1]!.outcome).toBeNull();
  });

  it("holds no session of another pseudonym, of no developer, or of another Team, even one linked to the same user name", async () => {
    const a = await team();
    const b = await team(["user_carol"]);
    const app = sessionsApp();
    const alice = laptop("alice");
    const own = await postSession(app, a.token, alice);
    await postSession(app, a.token, laptop("bob"));
    await postSession(app, a.token);
    await link(app, ALICE, a.team, alice);
    // Team B's person links the very same laptop user name, and a session comes from it to Team B.
    await link(app, "user_carol", b.team, alice);
    const theirs = await postSession(app, b.token, alice);

    const aliceBody = await mine(app, ALICE, a.team);
    const carolBody = await mine(app, "user_carol", b.team);

    expect(aliceBody.sessions.map((s) => s.session_id)).toEqual([own]);
    expect(carolBody.sessions.map((s) => s.session_id)).toEqual([theirs]);
  });

  it("answers each Finding on a listed session, Open, Accepted and False positive alike, and none on another person's session or a Repo", async () => {
    const { team: id, token } = await team();
    const app = sessionsApp();
    const alice = laptop("alice");
    await link(app, ALICE, id, alice);
    const judged = await postSession(app, token, alice);
    const acceptedOn = await postSession(app, token, alice);
    const falseOn = await postSession(app, token, alice);
    const bobs = await postSession(app, token, laptop("bob"));
    await judgeSession(id, judged);
    const accepted = await seedFinding(id, onSession(acceptedOn), {
      status: "accepted",
      accepted_reason: "A test key, rotated already",
      accepted_until: "2027-01-01T00:00:00.000Z",
    });
    const falsePositive = await seedFinding(id, onSession(falseOn), {
      status: "false_positive",
      accepted_reason: null,
      accepted_until: null,
    });
    const onBobs = await seedFinding(id, onSession(bobs));
    const onRepo = await seedFinding(id, DEMO_OBSERVATIONS.secret);
    const all = FindingsBody.parse(
      (await call(app, key, "GET", "/api/findings", { as: ALICE, teamId: id })).body,
    ).findings;
    const judgeMade = all.find((f) => f.asset.kind === "agent_session" && f.asset.ref === judged);
    expect(judgeMade?.status).toBe("open");

    const body = await mine(app, ALICE, id);

    const byId = (findings: Finding[]) => [...findings].sort((x, y) => x.id.localeCompare(y.id));
    expect(byId(body.findings)).toEqual(
      byId(all.filter((f) => [judgeMade!.id, accepted.id, falsePositive.id].includes(f.id))),
    );
    expect(body.findings.map((f) => f.status).sort()).toEqual([
      "accepted",
      "false_positive",
      "open",
    ]);
    const ids = body.findings.map((f) => f.id);
    expect(ids).not.toContain(onBobs.id);
    expect(ids).not.toContain(onRepo.id);
  });

  it(`answers the newest ${MY_SESSIONS_LIMIT} and more: true when there are ${MY_SESSIONS_LIMIT + 1}`, async () => {
    const { team: id } = await team();
    const app = sessionsApp();
    const alice = laptop("alice");
    const ids = await seedSessions(id, alice, MY_SESSIONS_LIMIT + 1);
    await link(app, ALICE, id, alice);

    const body = await mine(app, ALICE, id);

    expect(body.more).toBe(true);
    expect(body.sessions.map((s) => s.session_id)).toEqual(ids.slice(1).reverse());
  });

  it(`answers all ${MY_SESSIONS_LIMIT} and more: false when there are ${MY_SESSIONS_LIMIT}`, async () => {
    const { team: id } = await team();
    const app = sessionsApp();
    const alice = laptop("alice");
    const ids = await seedSessions(id, alice, MY_SESSIONS_LIMIT);
    await link(app, ALICE, id, alice);

    const body = await mine(app, ALICE, id);

    expect(body.more).toBe(false);
    expect(body.sessions.map((s) => s.session_id)).toEqual([...ids].reverse());
  });

  it("changes nothing for a query string naming another person's user id or pseudonym", async () => {
    const { team: id, token } = await team();
    const app = sessionsApp();
    const [alice, bob] = [laptop("alice"), laptop("bob")];
    await link(app, ALICE, id, alice);
    await link(app, BOB, id, bob);
    await postSession(app, token, alice);
    const bobs = await postSession(app, token, bob);
    const bobPseudonym = pseudonym(PSEUDONYM_KEY, id, bob);

    const plain = await mine(app, ALICE, id);
    const asked = await mine(
      app,
      ALICE,
      id,
      `?userId=${BOB}&user_id=${BOB}&developer=${bobPseudonym}&pseudonym=${bobPseudonym}`,
    );

    expect(asked).toEqual(plain);
    expect(asked.sessions.map((s) => s.session_id)).not.toContain(bobs);
  });
});

describe("GET /api/me/sessions: no link, no Team, no session", () => {
  it("answers 200 linked: false with empty lists to a person with no link, even with sessions from their laptop", async () => {
    const { team: id, token } = await team();
    const app = sessionsApp();
    await postSession(app, token, laptop("alice"));

    const res = await call(app, key, "GET", PATH, { as: ALICE, teamId: id });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ linked: false, sessions: [], findings: [], more: false });
  });

  it("answers 200 linked: true with empty lists to a linked person with no sessions yet", async () => {
    const { team: id } = await team();
    const app = sessionsApp();
    await link(app, ALICE, id, laptop("alice"));

    const res = await call(app, key, "GET", PATH, { as: ALICE, teamId: id });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ linked: true, sessions: [], findings: [], more: false });
  });

  it("answers 403 no_team after the leave step drops the person", async () => {
    const { team: id, token } = await team();
    // Clerk's Organization no longer holds Alice: the Admin's read of People drops her, and she can't join again.
    const clerk: ClerkOrganizations = {
      ...noClerk,
      memberIds: async () => [ADMIN, BOB],
      invitedRole: async (_team, userId) => (userId === ALICE ? null : {}),
    };
    const app = sessionsApp(clerk);
    const alice = laptop("alice");
    await link(app, ALICE, id, alice);
    await postSession(app, token, alice);
    expect((await mine(app, ALICE, id)).sessions).toHaveLength(1);
    const people = await call(app, key, "GET", "/api/team/members", { as: ADMIN, teamId: id });
    expect(people.status).toBe(200);

    const res = await call(app, key, "GET", PATH, { as: ALICE, teamId: id });

    expect(res.status).toBe(403);
    expect(NoTeamBody.parse(res.body).code).toBe("no_team");
  });

  it("answers 401 to a request with no session", async () => {
    const res = await sessionsApp().request(PATH);

    expect(res.status).toBe(401);
  });
});
