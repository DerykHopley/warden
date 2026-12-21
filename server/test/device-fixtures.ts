// The Device API's test fixtures (Guard Local spec #562; #790, #823, #824), shared by the device-code login tests,
// the report tests and the heartbeat tests: the app with the Devices routes on one test clock, a Device API request,
// a Team with a Laptop profile, a linked Device, a report body, the Devices' last seen, and the leave step. Each takes
// the suite's key, public key and `withTeam`, made in its `beforeAll`.
import { DeviceApiError, DeviceCodeStarted, DeviceTokenIssued, type Role } from "@warden/contracts";
import type { Hono } from "hono";
import type { CryptoKey } from "jose";
import { expect } from "vitest";
import type { AppEnv } from "../src/app.ts";
import { createFindings, type Findings } from "../src/findings/index.ts";
import {
  type ClerkOrganizations,
  createMembers,
  linkVerified,
  type LinkVerified,
} from "../src/members.ts";
import { createAgentSessions } from "../src/modules/guard/agent-sessions.ts";
import { createRequireDevice, deviceRoutes } from "../src/modules/guard/device-routes.ts";
import { createDevices, type DeviceTables, type Devices } from "../src/modules/guard/devices.ts";
import { hookEventRoutes } from "../src/modules/guard/hook-event-routes.ts";
import { createHookSettings } from "../src/modules/guard/hook-settings.ts";
import { createLogger } from "../src/log.ts";
import { pseudonymOfUserName } from "../src/modules/guard/pseudonym.ts";
import { laptopProfileRoutes } from "../src/modules/guard/laptop-profile-routes.ts";
import { createLaptopProfiles } from "../src/modules/guard/laptop-profiles.ts";
import { createStandingAcceptances } from "../src/modules/guard/standing-acceptances.ts";
import { teamDeviceRoutes } from "../src/modules/guard/team-device-routes.ts";
import type { AcceptedReleaseHashes } from "../src/modules/guard/release-hashes.ts";
import { MOVE_RULES } from "../src/wiring.ts";
import type { WithTeam } from "../src/with-team.ts";
import { ADMIN, call, newTeam, noClerk, testApp } from "./helpers.ts";
import { laptopProfileInput, type LaptopProfileInputFields } from "./laptop-profile-fixtures.ts";

export const ALICE = "user_alice";
export const BOB = "user_bob";
export const CAROL = "user_carol";

/** Two Claude org UUIDs: a Laptop profile allows ORG_A, and a login to ORG_B is outside it. */
export const ORG_A = "0b5c3e1a-7d2f-4c8e-9a6b-1f2e3d4c5b6a";
export const ORG_B = "5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b";

/** The Guard Local hash `reportOf` reports. */
export const GUARD_LOCAL_SHA = "a".repeat(64);

/** Accepted release hashes that accept only `reportOf`'s Guard Local hash, so its report raises no hash mismatch. */
export const ACCEPTING_SHA: AcceptedReleaseHashes = {
  "guard-local": [GUARD_LOCAL_SHA],
  safeagents: [],
  plugin: [],
};

/** What a suite makes in its `beforeAll`: the session key, its public half, and `withTeam` on the suite's database. */
export type DeviceSuite = { key: CryptoKey; publicPem: string; withTeam: WithTeam };

type App = Hono<AppEnv>;

/** The test Warden's pseudonym key: the one `devicesApp` turns laptop user names into pseudonyms with. */
export const PSEUDONYM_KEY = Buffer.alloc(32, 7);

/**
 * The test Warden's profile secrets key (`WARDEN_PROFILE_SECRETS_KEY`): `teamWithProfile` seals each Application key
 * with it, and `devicesApp`'s routes open them with it, so a Company device's profile answer carries the pair.
 */
export const PROFILE_SECRETS_KEY = Buffer.alloc(32, 9);

/** The pseudonym `userName` gives in `team` under `PSEUDONYM_KEY`, as the app turns it. */
export const pseudonymIn = (team: string, userName: string) =>
  pseudonymOfUserName(PSEUDONYM_KEY)(team, userName);

/**
 * The app with the Devices routes on one test clock (the Device API's, `POST /api/v1/device/events` on the same token
 * check, and the Team's Devices on the dashboard API, on one Devices store), and Clerk's membership list as `inClerk`
 * holds it (the Admin, Alice, Bob and Carol), so a case can drop a person and let the leave step run, which closes
 * their Device Findings through the Devices store as index.ts wires it (#1063). Clerk's one-person read answers from
 * `inClerk` too, so a Device request after a drop finds its person gone (#1160); the members module's kept answers run
 * on the test clock, and its log lines are `memberLines`. Each app counts its limits afresh.
 * `wrap` swaps parts of the Devices store, and `wrapFindings` parts of the Findings, so a case can make a call throw,
 * or run something just before it. `acceptedHashes` is the routes' list of accepted release hashes; left out, they use
 * the committed `ACCEPTED_RELEASE_HASHES`. With `laptopProfiles`, the Laptop profiles routes are mounted too, on the
 * same Findings, so a case can set a Standing acceptance and then report (#837). Laptop user names give pseudonyms
 * under `PSEUDONYM_KEY`, at login and on a typed link, unless `linking` is false (no pseudonym key); `wrapLink` swaps
 * the login's link write (#804). `closesLeavers: false` leaves the leave step's close unwired, as a test's
 * `createMembers` without it. The routes seal and open Application keys with `profileSecretsKey`
 * (`PROFILE_SECRETS_KEY` by default; null runs them with none set). The Device routes' own log lines are
 * `routeLines`, apart from the app's `lines` (#1093).
 */
export function devicesApp(
  { publicPem, withTeam }: DeviceSuite,
  {
    wrap = (devices) => devices,
    wrapFindings = (findings) => findings,
    acceptedHashes,
    laptopProfiles = false,
    linking = true,
    wrapLink = (link) => link,
    closesLeavers = true,
    profileSecretsKey = PROFILE_SECRETS_KEY,
    wrapClerk = (clerk) => clerk,
    clerkTimeoutMs,
    deletion,
  }: {
    wrap?: (devices: Devices) => Devices;
    /** Deleting an account (#1725): testApp's `deletion`, on this app's members module. */
    deletion?: Parameters<typeof testApp>[0]["deletion"];
    /** Swaps parts of the Clerk fake, so a case can count its calls or make one throw or hang. */
    wrapClerk?: (clerk: ClerkOrganizations) => ClerkOrganizations;
    /** How long the members module waits for Clerk; short in a case of Clerk not answering. */
    clerkTimeoutMs?: number;
    wrapFindings?: (findings: Findings) => Findings;
    acceptedHashes?: AcceptedReleaseHashes;
    laptopProfiles?: boolean;
    linking?: boolean;
    wrapLink?: (link: LinkVerified) => LinkVerified;
    closesLeavers?: boolean;
    profileSecretsKey?: Buffer | null;
  } = {},
) {
  const secretsKey = profileSecretsKey ?? undefined;
  const routeLines: string[] = [];
  const logger = createLogger((line) => routeLines.push(line));
  const pseudonymOf = linking ? pseudonymOfUserName(PSEUDONYM_KEY) : undefined;
  const clock = { at: Date.parse("2026-12-01T09:00:00Z") };
  const now = () => clock.at;
  const inClerk = new Set([ADMIN, ALICE, BOB, CAROL]);
  // One person's membership is null exactly when Clerk's list doesn't hold them, as Clerk answers it (#1160).
  const clerk = wrapClerk({
    ...noClerk,
    memberIds: async () => [...inClerk],
    invitedRole: async (_organizationId, userId) => (inClerk.has(userId) ? {} : null),
  });
  const findings = wrapFindings(createFindings({ withTeam, moveRules: MOVE_RULES }));
  const devices = wrap(
    createDevices({ withTeam, now, linkVerified: wrapLink(linkVerified), findings }),
  );
  const memberLines: string[] = [];
  const members = createMembers({
    withTeam,
    clerkOrganizations: clerk,
    logger: createLogger((line) => memberLines.push(line)),
    ...(clerkTimeoutMs === undefined ? {} : { clerkTimeoutMs }),
    ...(closesLeavers ? { closeLeaversDevices: devices.closeLeaversDevices } : {}),
    now,
  });
  const requireDevice = createRequireDevice({ devices, members, behindCloudRun: true, now });
  const { app, lines } = testApp({
    publicPem,
    withTeam,
    members,
    deletion,
    pseudonymOf,
    moduleRoutes: [
      deviceRoutes({
        devices,
        members,
        findings,
        behindCloudRun: true,
        now,
        acceptedHashes,
        pseudonymOf,
        profileSecretsKey: secretsKey,
        logger,
        requireDevice,
      }),
      // `POST /api/v1/device/events`, on the same token check, as index.ts mounts it.
      hookEventRoutes({
        hookSettings: createHookSettings({ withTeam }),
        agentSessions: createAgentSessions({ withTeam }),
        pseudonymKey: PSEUDONYM_KEY,
        behindCloudRun: true,
        logger,
        now,
        device: { requireDevice, devices, pseudonymLink: members.pseudonymLink },
      }),
      teamDeviceRoutes({ devices, members }),
      ...(laptopProfiles
        ? [
            laptopProfileRoutes({
              laptopProfiles: createLaptopProfiles({ withTeam, profileSecretsKey: secretsKey }),
              standingAcceptances: createStandingAcceptances({ withTeam }),
              findings,
            }),
          ]
        : []),
    ],
  });
  return { app, lines, routeLines, memberLines, clock, inClerk, findings };
}

/** A Device API request with no session: `body` as JSON (or as it is, a string), `token` as the bearer. */
export async function device(
  app: App,
  method: string,
  path: string,
  { body, token, from = "203.0.113.7" }: { body?: unknown; token?: string; from?: string } = {},
) {
  const res = await app.request(`/api/v1${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      "X-Forwarded-For": from,
      ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
    },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
  const text = await res.text();
  return {
    status: res.status,
    retryAfter: res.headers.get("Retry-After"),
    cacheControl: res.headers.get("Cache-Control"),
    body: text === "" ? undefined : (JSON.parse(text) as unknown),
    text,
  };
}

/** The refusal's code, read as a DeviceApiError. */
export const codeOf = (answer: { body: unknown }) => DeviceApiError.parse(answer.body).code;

/**
 * A Device for `as` in `team`: started, approved and polled, with the clock moved past the interval. With `userName`,
 * the start sends it as the laptop user, so the issue links its pseudonym to `as` (#804).
 */
export async function issued(
  { key }: DeviceSuite,
  app: App,
  clock: { at: number },
  as: string,
  team: string,
  kind = "company",
  userName?: string,
) {
  const start = await device(app, "POST", "/device-codes", {
    body: { team, kind, ...(userName === undefined ? {} : { user_name: userName }) },
  });
  expect(start.status).toBe(201);
  const codes = DeviceCodeStarted.parse(start.body);
  const approved = await call(app, key, "POST", "/api/me/device-codes/approve", {
    as,
    teamId: team,
    body: { userCode: codes.user_code },
  });
  expect(approved.status).toBe(204);
  clock.at += 5_000;
  const polled = await device(app, "POST", "/device-codes/token", {
    body: { device_code: codes.device_code },
  });
  expect(polled.status).toBe(201);
  return DeviceTokenIssued.parse(polled.body);
}

/** Alice's Device in `team`, of `kind`: as `issued` makes it. */
export const linked = (
  suite: DeviceSuite,
  app: App,
  clock: { at: number },
  team: string,
  kind = "company",
) => issued(suite, app, clock, ALICE, team, kind);

/**
 * A new Team with its Admin and Alice, a Member given a Laptop profile allowing only `allowedOrgs`, and `others` in it
 * too, with no profile. `profile` replaces any of the profile's other fields (its Langfuse host, its Application key);
 * the key is sealed with `sealedWith`, `PROFILE_SECRETS_KEY` by default, as `devicesApp`'s routes open it.
 */
export async function teamWithProfile(
  { withTeam }: DeviceSuite,
  allowedOrgs: string[],
  others: [userId: string, role: Role][] = [],
  {
    profile = {},
    sealedWith = PROFILE_SECRETS_KEY,
  }: { profile?: LaptopProfileInputFields; sealedWith?: Buffer } = {},
) {
  const t = await newTeam(withTeam, [[ADMIN, "admin"], [ALICE, "member"], ...others]);
  const laptopProfiles = createLaptopProfiles({ withTeam, profileSecretsKey: sealedWith });
  const created = await laptopProfiles.create(
    t,
    laptopProfileInput({ allowedOrgs, ...profile }),
    ADMIN,
  );
  if (created.kind !== "created") throw new Error(`No Laptop profile made: ${created.kind}`);
  expect(await laptopProfiles.give(t, ALICE, created.profile.id, ADMIN)).toBe("given");
  return t;
}

/** A valid report of `claude-code` signed in to `loginOrg`, Guard Local at `GUARD_LOCAL_SHA`; `fields` replace any. */
export const reportOf = (loginOrg: string | null, fields: Record<string, unknown> = {}) => ({
  agents: [{ agent: "claude-code", login_org: loginOrg }],
  guard_local: { version: "0.1.1", sha256: GUARD_LOCAL_SHA },
  safeagents: null,
  plugin: null,
  ...fields,
});

/** The Team's Devices' `last_seen_at`, by id. */
export const lastSeen = async ({ withTeam }: DeviceSuite, team: string) =>
  Object.fromEntries(
    (
      await withTeam(team, (tx) =>
        tx
          .$extendTables<DeviceTables>()
          .selectFrom("devices")
          .select(["id", "last_seen_at"])
          .execute(),
      )
    ).map((row) => [row.id, row.last_seen_at]),
  );

/**
 * Starts the leave step without waiting for it, for a race test: Clerk no longer lists any of `who`, then the Admin
 * lists the Team's people. The members list's answer.
 */
export function leaving(
  { key }: DeviceSuite,
  app: App,
  inClerk: Set<string>,
  team: string,
  who: string[],
) {
  for (const userId of who) inClerk.delete(userId);
  return call(app, key, "GET", "/api/team/members", { as: ADMIN, teamId: team });
}

/** Lets the leave step run: Clerk no longer lists `who`, then the Admin lists the Team's people, answered 200. */
export async function leave(
  suite: DeviceSuite,
  app: App,
  inClerk: Set<string>,
  team: string,
  who: string,
): Promise<void> {
  expect((await leaving(suite, app, inClerk, team, [who])).status).toBe(200);
}
