// The Team's Devices on the dashboard API (Guard Local spec #562, story 8; #870), mounted by the app through
// `moduleRoutes` (ADR 0005): a Lead or an Admin lists them, each with its person, kind, last seen and latest accepted
// report; an Admin changes a Device's kind, which the Device's own `GET /api/v1/device` then answers, and which stands
// its Findings again under the new kind's Standing acceptances, the Admin as a reopen's Actor (#887). The Team is
// always the session's, never the request's. No answer carries a token or its hash. Nothing here logs: the app's
// request line is the only line.
import { DeviceKindChangeBody, type TeamDevicesBody } from "@warden/contracts";
import { z } from "zod";
import type { MountRoutes } from "../../app.ts";
import { isoDateTime } from "../../findings/index.ts";
import { refusedBody } from "../../refused-body.ts";
import type { Devices } from "./devices.ts";

export const TEAM_DEVICES_PATH = "/api/team/devices";

const NO_SUCH_DEVICE = { error: "No such Device" };

export function teamDeviceRoutes({
  devices,
}: {
  devices: Pick<Devices, "list" | "setKind">;
}): MountRoutes {
  return (app, requireRole) => {
    app.get(TEAM_DEVICES_PATH, requireRole("lead"), async (c) => {
      const listed = await devices.list(c.get("team"));
      const body: TeamDevicesBody = {
        devices: listed.map((device) => ({
          id: device.id,
          userId: device.userId,
          kind: device.kind,
          createdAt: isoDateTime(device.createdAt),
          lastSeenAt: device.lastSeenAt === null ? null : isoDateTime(device.lastSeenAt),
          latestReport:
            device.latestReport === null
              ? null
              : {
                  receivedAt: isoDateTime(device.latestReport.receivedAt),
                  report: device.latestReport.report,
                },
        })),
      };
      return c.json(body);
    });

    // An id that isn't a UUID is answered as one the Team doesn't have, before Postgres sees it.
    app.put(`${TEAM_DEVICES_PATH}/:id/kind`, requireRole("admin"), async (c) => {
      const id = z.uuid().safeParse(c.req.param("id"));
      if (!id.success) return c.json(NO_SUCH_DEVICE, 404);
      const parsed = DeviceKindChangeBody.safeParse(await c.req.json().catch(() => undefined));
      if (!parsed.success) return c.json({ error: refusedBody(parsed.error) }, 400);
      const set = await devices.setKind(
        c.get("team"),
        id.data,
        parsed.data.kind,
        c.get("session").userId,
      );
      if (set === "no_such_device") return c.json(NO_SUCH_DEVICE, 404);
      return c.body(null, 204);
    });
  };
}
