// Where an Admin is in their first day on Me (#945): which question, offer or step of Guard, Patch and Vouch Warden's
// conversation has reached, kept per person per Team so a returning Admin carries on. The server takes only places the
// first day's script has, so a place it no longer has reads as none, and the conversation starts again.
import { z } from "zod";
import { Module } from "./finding.ts";

/** The modules the first day asks about, in the order it asks. */
export const FIRST_DAY_MODULES = ["guard", "patch", "vouch"] as const satisfies readonly Module[];

/**
 * Each module's steps, in the order the first day walks them; the dashboard's checklist names and links each. Patch
 * lists GitHub's steps too: it shows the one a Team without Repos needs next.
 */
export const FIRST_DAY_STEPS = {
  guard: ["connect-github", "choose-repos", "first-scan", "agent-hook"],
  patch: ["connect-github", "choose-repos", "add-product", "product-findings"],
  vouch: ["catalogue", "audit-ready"],
} as const satisfies Record<Module, readonly string[]>;

export type FirstDayStep = (typeof FIRST_DAY_STEPS)[Module][number];
const FirstDayStep = z.enum([...new Set(Object.values(FIRST_DAY_STEPS).flat())] as [
  FirstDayStep,
  ...FirstDayStep[],
]);

const ModuleStep = z
  .strictObject({ at: z.literal("step"), module: Module, step: FirstDayStep })
  .refine(
    ({ module, step }) => (FIRST_DAY_STEPS[module] as readonly string[]).includes(step),
    "a step is one of its module's own",
  );

/**
 * A place the conversation can come back to from the pages it shows around: a module's question, its offer, one of
 * its steps, the invite or the end.
 */
export const FirstDayStop = z.union([
  z.strictObject({ at: z.literal("ask"), module: Module }),
  z.strictObject({ at: z.literal("offer"), module: Module }),
  ModuleStep,
  z.strictObject({ at: z.literal("invite") }),
  z.strictObject({ at: z.literal("end") }),
]);
export type FirstDayStop = z.infer<typeof FirstDayStop>;

/** Where the conversation is: a stop, or showing the pages around, with the stop Carry on goes back to. */
export const FirstDayPosition = z.union([
  FirstDayStop,
  z.strictObject({ at: z.literal("pages"), back: FirstDayStop }),
]);
export type FirstDayPosition = z.infer<typeof FirstDayPosition>;

const modules = z
  .array(Module)
  .max(FIRST_DAY_MODULES.length)
  .refine((list) => new Set(list).size === list.length, "each module once");

/**
 * An Admin's place in their first day: where it is, the modules it has asked about or offered (so the next question
 * is one not yet asked), and the modules the Admin chose to start.
 */
export const FirstDayPlace = z.strictObject({
  at: FirstDayPosition,
  asked: modules,
  started: modules,
});
export type FirstDayPlace = z.infer<typeof FirstDayPlace>;

/** `PUT /api/me/first-day/place`'s body, and its answer: the signed-in Admin's own place, and nobody else's. */
export const FirstDayPlaceChangeBody = z.strictObject({ place: FirstDayPlace });
export type FirstDayPlaceChangeBody = z.infer<typeof FirstDayPlaceChangeBody>;

/**
 * `GET /api/me/first-day/start`'s answer: each check every Role's first day needs (#1336), and no more. Whether the
 * Team has a Product, whether any module's Scan has run, whether the Team has any Finding, whatever run brought it (a
 * Spot run's too, #951), whether it has a GitHub installation, whether it has a Repo Asset, and whether a second person
 * has ever joined it. `invited` stays true once a second person has opened Warden in the Team, even after they leave
 * (#1343): it counts the Team's members and the people its Role history names. It never counts a pending Invitation,
 * or a person Clerk has who hasn't opened Warden yet: the read never asks Clerk.
 */
export const FirstDayStartBody = z.strictObject({
  productAdded: z.boolean(),
  scanRun: z.boolean(),
  hasFinding: z.boolean(),
  githubConnected: z.boolean(),
  reposChosen: z.boolean(),
  invited: z.boolean(),
});
export type FirstDayStartBody = z.infer<typeof FirstDayStartBody>;
