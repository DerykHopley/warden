// Every route the Device API document lists is served (ADR 0010; #790): a request with its method and path, with no
// token and an empty body, answers one of the statuses that route lists, and never the app's catch-all 404, whose body
// has no code. The app is wired as index.ts wires the Device API's routes: device-code login and the Device routes, and
// the hook endpoint's events route (#913), on one Device token check.
import { DeviceApiError, deviceApiV1Routes } from "@warden/contracts";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createFindings } from "../src/findings/index.ts";
import { createLogger } from "../src/log.ts";
import { createMembers, linkVerified } from "../src/members.ts";
import { createAgentSessions } from "../src/modules/guard/agent-sessions.ts";
import { createRequireDevice, deviceRoutes } from "../src/modules/guard/device-routes.ts";
import { createDevices } from "../src/modules/guard/devices.ts";
import { hookEventRoutes } from "../src/modules/guard/hook-event-routes.ts";
import { createHookSettings } from "../src/modules/guard/hook-settings.ts";
import { MOVE_RULES } from "../src/wiring.ts";
import { createWithTeam } from "../src/with-team.ts";
import { poolAs } from "./databases.ts";
import { noClerk, testApp, testKey } from "./helpers.ts";

let pool: pg.Pool;
let publicPem: string;

beforeAll(async () => {
  ({ publicPem } = await testKey());
  pool = poolAs("warden_app", inject("testDatabase"));
});

afterAll(async () => {
  await pool.end();
});

describe("every route in the Device API document", () => {
  it.each(deviceApiV1Routes.map((route) => [`${route.method.toUpperCase()} ${route.path}`, route]))(
    "%s is served",
    async (_name, route) => {
      const withTeam = createWithTeam(pool);
      const logger = createLogger(() => {});
      const findings = createFindings({ withTeam, moveRules: MOVE_RULES });
      const devices = createDevices({ withTeam, linkVerified, findings });
      const members = createMembers({ withTeam, clerkOrganizations: noClerk, logger });
      const requireDevice = createRequireDevice({ devices, members, behindCloudRun: true });
      const { app } = testApp({
        publicPem,
        withTeam,
        moduleRoutes: [
          deviceRoutes({
            devices,
            members,
            findings,
            behindCloudRun: true,
            pseudonymOf: undefined,
            requireDevice,
            profileSecretsKey: undefined,
            logger,
          }),
          hookEventRoutes({
            hookSettings: createHookSettings({ withTeam }),
            agentSessions: createAgentSessions({ withTeam }),
            behindCloudRun: true,
            logger,
            device: { requireDevice, devices, pseudonymLink: members.pseudonymLink },
          }),
        ],
      });
      // A path parameter gets a stand-in value.
      const path = route.path.replace(/\{[^}]+\}/g, "x");
      const res = await app.request(`/api/v1${path}`, {
        method: route.method.toUpperCase(),
        headers: { "X-Forwarded-For": "203.0.113.7" },
      });
      expect(route.answers.map((answer) => answer.status)).toContain(res.status);
      const text = await res.text();
      if (res.status === 404) expect(DeviceApiError.parse(JSON.parse(text)).code).toBeDefined();
    },
  );
});
