// A Team's Laptop profiles at the API (Guard Local spec #562, stories 1 and 2; #807, #809), mounted by the app through
// `moduleRoutes` (ADR 0005): an Admin lists, creates and edits them, and gives each person one. Admin-only; the Team is
// always the session's, never the request's. No answer carries an Application key, and there is no delete route yet.
// Nothing here logs: the app's request line is the only line.
import {
  LaptopProfileAssignBody,
  LaptopProfileCreateBody,
  LaptopProfileEditBody,
  NO_SUCH_LAPTOP_PROFILE,
  type LaptopProfileRefusalBody,
  type LaptopProfilesBody,
} from "@warden/contracts";
import { z } from "zod";
import type { MountRoutes } from "../../app.ts";
import { pathId } from "../../path-id.ts";
import { refusedBody } from "../../refused-body.ts";
import type { LaptopProfiles } from "./laptop-profiles.ts";

export const LAPTOP_PROFILES_PATH = "/api/team/laptop-profiles";

const NAME_TAKEN: LaptopProfileRefusalBody = {
  error: "Another Laptop profile in your Team has that name",
  code: "name_taken",
};
const TOO_MANY: LaptopProfileRefusalBody = {
  error: "Your Team has 20 Laptop profiles, the most it can hold",
  code: "too_many_profiles",
};
const NOT_SET_UP: LaptopProfileRefusalBody = {
  error: "Laptop profiles aren't set up here",
  code: "profiles_not_set_up",
};
const NO_SUCH_PROFILE = { error: NO_SUCH_LAPTOP_PROFILE };
const NO_SUCH_MEMBER = { error: "No such member" };

export function laptopProfileRoutes({
  laptopProfiles,
}: {
  laptopProfiles: LaptopProfiles;
}): MountRoutes {
  return (app, requireRole) => {
    app.get(LAPTOP_PROFILES_PATH, requireRole("admin"), async (c) => {
      const team = c.get("team");
      const body: LaptopProfilesBody = {
        profiles: await laptopProfiles.list(team),
        assignments: await laptopProfiles.assignments(team),
      };
      return c.json(body);
    });

    // An Admin gives a person a Laptop profile, replacing any they have, or takes theirs away with null (story 2).
    app.put("/api/team/members/:userId/laptop-profile", requireRole("admin"), async (c) => {
      const parsed = LaptopProfileAssignBody.safeParse(await c.req.json().catch(() => undefined));
      if (!parsed.success) return c.json({ error: refusedBody(parsed.error) }, 400);
      // An id that can be no stored one is no member, before Postgres sees it: a blank one too, which the assignment's
      // check would refuse as a 500.
      const userId = pathId(c.req.param("userId"));
      if (userId === undefined || userId.trim() === "") return c.json(NO_SUCH_MEMBER, 404);
      const team = c.get("team");
      const { laptopProfileId } = parsed.data;
      const result =
        laptopProfileId === null
          ? await laptopProfiles.takeAway(team, userId)
          : await laptopProfiles.give(team, userId, laptopProfileId, c.get("session").userId);
      switch (result) {
        case "given":
        case "taken":
          return c.body(null, 204);
        case "no_such_member":
          return c.json(NO_SUCH_MEMBER, 404);
        case "no_such_profile":
          return c.json(NO_SUCH_PROFILE, 404);
      }
    });

    app.post(LAPTOP_PROFILES_PATH, requireRole("admin"), async (c) => {
      // A body that isn't JSON parses as undefined, which the schema refuses.
      const parsed = LaptopProfileCreateBody.safeParse(await c.req.json().catch(() => undefined));
      if (!parsed.success) return c.json({ error: refusedBody(parsed.error) }, 400);
      const result = await laptopProfiles.create(
        c.get("team"),
        parsed.data,
        c.get("session").userId,
      );
      switch (result.kind) {
        case "created":
          return c.json(result.profile, 201);
        case "name_taken":
          return c.json(NAME_TAKEN, 409);
        case "too_many_profiles":
          return c.json(TOO_MANY, 409);
        case "not_set_up":
          return c.json(NOT_SET_UP, 503);
      }
    });

    app.put(`${LAPTOP_PROFILES_PATH}/:id`, requireRole("admin"), async (c) => {
      // An id that isn't a UUID names no profile: a 404, as an unknown one is.
      const id = z.uuid().safeParse(c.req.param("id"));
      if (!id.success) return c.json(NO_SUCH_PROFILE, 404);
      const parsed = LaptopProfileEditBody.safeParse(await c.req.json().catch(() => undefined));
      if (!parsed.success) return c.json({ error: refusedBody(parsed.error) }, 400);
      const result = await laptopProfiles.edit(
        c.get("team"),
        id.data,
        parsed.data,
        c.get("session").userId,
      );
      switch (result.kind) {
        case "edited":
          return c.json(result.profile);
        case "no_such_profile":
          return c.json(NO_SUCH_PROFILE, 404);
        case "name_taken":
          return c.json(NAME_TAKEN, 409);
        case "not_set_up":
          return c.json(NOT_SET_UP, 503);
      }
    });
  };
}
