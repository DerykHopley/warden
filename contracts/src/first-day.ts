// The first day's shared pieces (#945, spec #1275): the modules Your modules shows, in order, and the one small read
// every Role's first-day path and the header open on.
import { z } from "zod";
import { Module } from "./finding.ts";

/** The modules Your modules shows on Me, in order. */
export const FIRST_DAY_MODULES = ["guard", "patch", "vouch"] as const satisfies readonly Module[];

/**
 * `GET /api/me/first-day/start`'s answer: each check every Role's first day needs (#1336), and no more. Whether the
 * Team has a Product, whether any module's Scan has run, whether the Team has any Finding, whatever run brought it (a
 * Spot run's too, #951), whether it has a GitHub installation, whether it has a Repo Asset, and whether a second person
 * has ever joined it. `invited` stays true once a second person has opened Warden in the Team, even after they leave
 * (#1343): it counts the Team's members and the people its Role history names. It never counts a pending Invitation,
 * or a person Clerk has who hasn't opened Warden yet: the read never asks Clerk.
 *
 * Two facts are the signed-in person's own, not the Team's (#1533): `findingsSeen`, whether they've opened the Findings
 * page since the Team had a Scan (a Member's and a Lead's step 1), and `inviteSkipped`, whether this Admin chose "It's
 * just me for now" on the invite step. Someone with no first-day row has done neither.
 */
export const FirstDayStartBody = z.strictObject({
  productAdded: z.boolean(),
  scanRun: z.boolean(),
  hasFinding: z.boolean(),
  githubConnected: z.boolean(),
  reposChosen: z.boolean(),
  invited: z.boolean(),
  findingsSeen: z.boolean(),
  inviteSkipped: z.boolean(),
});
export type FirstDayStartBody = z.infer<typeof FirstDayStartBody>;
