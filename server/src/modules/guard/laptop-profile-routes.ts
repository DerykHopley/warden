// A Team's Laptop profiles at the API (Guard Local spec #562, stories 1, 2 and 3; #807, #809, #837), mounted by the app
// through `moduleRoutes` (ADR 0005): an Admin lists, creates and edits them, gives each person one, and sets Standing
// acceptances in them. Admin-only, but for each person's own yes or no (story 4; #910); the Team is always the
// session's, never the request's. No answer carries an Application key, and there is no delete route yet. Nothing here
// logs: the app's request line is the only line.
import {
  HOST_NEEDS_KEY,
  LaptopProfileAssignBody,
  LaptopProfileCreateBody,
  LaptopProfileEditBody,
  NO_SUCH_LAPTOP_PROFILE,
  StandingAcceptanceSetBody,
  type LaptopProfileRefusalBody,
  type LaptopProfilesBody,
  type MeLaptopProfileBody,
} from "@warden/contracts";
import { z } from "zod";
import type { MountRoutes } from "../../app.ts";
import type { Findings } from "../../findings/index.ts";
import { pathId } from "../../path-id.ts";
import { refusedBody } from "../../refused-body.ts";
import {
  giveProfile,
  givenOrRefused,
  takeAwayProfile,
  type LaptopProfiles,
} from "./laptop-profiles.ts";
import { addStandingAcceptance, type StandingAcceptances } from "./standing-acceptances.ts";

export const LAPTOP_PROFILES_PATH = "/api/team/laptop-profiles";

/** Whether the signed-in person has a Laptop profile in their Team (story 4; #910): Me's one question of the Guard. */
export const MY_LAPTOP_PROFILE_PATH = "/api/me/laptop-profile";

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
/**
 * An edit giving a Langfuse host and no Application key to a profile with none stored (#1221): uncoded, like every
 * body refusal, in the create's words.
 */
const APPLICATION_KEY_NEEDED = { error: `applicationKey: ${HOST_NEEDS_KEY}` };
/** A give only if none is held, to a person holding another profile (#1247): the route serves any person, not only you. */
const PROFILE_HELD: LaptopProfileRefusalBody = {
  error: "This person already has a Laptop profile",
  code: "profile_held",
};
const NO_SUCH_PROFILE = { error: NO_SUCH_LAPTOP_PROFILE };
const NO_SUCH_MEMBER = { error: "No such member" };

export function laptopProfileRoutes({
  laptopProfiles,
  standingAcceptances,
  findings,
}: {
  laptopProfiles: LaptopProfiles;
  standingAcceptances: StandingAcceptances;
  /**
   * Accepts the Open Findings a Standing acceptance covers when it's set, closes a person's Device Findings when their
   * profile is taken away, and re-stands them when they're given another (ADR 0005: only Findings writes a Status).
   */
  findings: Pick<Findings, "acceptStanding" | "deviceChange">;
}): MountRoutes {
  return (app, requireRole) => {
    // Every Role asks for themselves: whether they have a profile in the session's Team, never which one (story 4).
    app.get(MY_LAPTOP_PROFILE_PATH, requireRole("member"), async (c) => {
      const body: MeLaptopProfileBody = {
        hasLaptopProfile: await laptopProfiles.has(c.get("team"), c.get("session").userId),
      };
      return c.json(body);
    });

    app.get(LAPTOP_PROFILES_PATH, requireRole("admin"), async (c) => {
      const team = c.get("team");
      const body: LaptopProfilesBody = {
        profiles: await laptopProfiles.list(team),
        assignments: await laptopProfiles.assignments(team),
        standingAcceptances: await standingAcceptances.list(team),
      };
      return c.json(body);
    });

    // An Admin sets a Standing acceptance in a profile (story 3; #837): the row, then each Open Finding it covers now
    // Accepted, in one transaction under the Team's Findings lock.
    app.post(
      `${LAPTOP_PROFILES_PATH}/:id/standing-acceptances`,
      requireRole("admin"),
      async (c) => {
        const id = z.uuid().safeParse(c.req.param("id"));
        if (!id.success) return c.json(NO_SUCH_PROFILE, 404);
        const parsed = StandingAcceptanceSetBody.safeParse(
          await c.req.json().catch(() => undefined),
        );
        if (!parsed.success) return c.json({ error: refusedBody(parsed.error) }, 400);
        const team = c.get("team");
        const result = await findings.acceptStanding(team, (tx) =>
          addStandingAcceptance(tx, team, id.data, parsed.data, c.get("session").userId),
        );
        switch (result.kind) {
          case "set":
            return c.json(result.acceptance, 201);
          case "no_such_profile":
            return c.json(NO_SUCH_PROFILE, 404);
        }
      },
    );

    // An Admin gives a person a Laptop profile, replacing any they have, or takes theirs away with null (story 2), in
    // one transaction under the Team's Findings lock. A take-away also Fixes the Open and Accepted Findings on each of
    // their Devices, the Admin as Actor: no later report of theirs can (#886). Another profile given stands each of
    // their Devices' Findings again under its Standing acceptances, the Admin as a reopen's Actor (#887); a refused give
    // writes nothing. With `onlyIfNoneHeld` (Setup's give, #1247), a person holding another profile keeps it: 409.
    app.put("/api/team/members/:userId/laptop-profile", requireRole("admin"), async (c) => {
      const parsed = LaptopProfileAssignBody.safeParse(await c.req.json().catch(() => undefined));
      if (!parsed.success) return c.json({ error: refusedBody(parsed.error) }, 400);
      // An id that can be no stored one is no member, before Postgres sees it: a blank one too, which the assignment's
      // check would refuse as a 500.
      const userId = pathId(c.req.param("userId"));
      if (userId === undefined || userId.trim() === "") return c.json(NO_SUCH_MEMBER, 404);
      const team = c.get("team");
      const { laptopProfileId, onlyIfNoneHeld } = parsed.data;
      const by = c.get("session").userId;
      const result =
        laptopProfileId === null
          ? (await findings.deviceChange(team, (tx) => takeAwayProfile(tx, userId, by))).kind
          : await givenOrRefused(
              async () =>
                (
                  await findings.deviceChange(team, (tx) =>
                    giveProfile(tx, team, userId, laptopProfileId, by, { onlyIfNoneHeld }),
                  )
                ).kind,
            );
      switch (result) {
        case "given":
        case "taken":
          return c.body(null, 204);
        case "profile_held":
          return c.json(PROFILE_HELD, 409);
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
        case "application_key_needed":
          return c.json(APPLICATION_KEY_NEEDED, 400);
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
        case "application_key_needed":
          return c.json(APPLICATION_KEY_NEEDED, 400);
        case "not_set_up":
          return c.json(NOT_SET_UP, 503);
      }
    });
  };
}
