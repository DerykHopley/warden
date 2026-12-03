// Where an Admin is in their first day's guide (#945): which question, offer or step of Guard, Patch and Vouch it has
// reached, kept per person per Team so a returning Admin carries on. The server takes only places the guide's script
// has, so a place it no longer has reads as none, and the guide starts again.
import { z } from "zod";

/** The modules the guide asks about, in the order it asks. */
export const GUIDE_MODULES = ["guard", "patch", "vouch"] as const;
export const GuideModule = z.enum(GUIDE_MODULES);
export type GuideModule = z.infer<typeof GuideModule>;

/** Each module's steps, in the order the guide walks them; the dashboard's checklist names and links each. */
export const GUIDE_STEPS = {
  guard: ["connect-github", "choose-repos", "first-scan", "agent-hook"],
  patch: ["connect-github", "add-product", "product-findings"],
  vouch: ["catalogue", "audit-ready"],
} as const satisfies Record<GuideModule, readonly string[]>;

export type GuideStep = (typeof GUIDE_STEPS)[GuideModule][number];
const GuideStep = z.enum([...new Set(Object.values(GUIDE_STEPS).flat())] as [
  GuideStep,
  ...GuideStep[],
]);

const ModuleStep = z
  .strictObject({ at: z.literal("step"), module: GuideModule, step: GuideStep })
  .refine(
    ({ module, step }) => (GUIDE_STEPS[module] as readonly string[]).includes(step),
    "a step is one of its module's own",
  );

/** A place the guide can return to from the tour: a module's question, its offer, one of its steps, the invite or the end. */
export const GuideStop = z.union([
  z.strictObject({ at: z.literal("ask"), module: GuideModule }),
  z.strictObject({ at: z.literal("offer"), module: GuideModule }),
  ModuleStep,
  z.strictObject({ at: z.literal("invite") }),
  z.strictObject({ at: z.literal("end") }),
]);
export type GuideStop = z.infer<typeof GuideStop>;

/** Where the guide is: a stop, or the tour of the pages with the stop Carry on goes back to. */
export const GuidePosition = z.union([
  GuideStop,
  z.strictObject({ at: z.literal("tour"), back: GuideStop }),
]);
export type GuidePosition = z.infer<typeof GuidePosition>;

const modules = z
  .array(GuideModule)
  .max(GUIDE_MODULES.length)
  .refine((list) => new Set(list).size === list.length, "each module once");

/**
 * An Admin's place in the guide: where it is, the modules it has asked about or offered (so the next question is one
 * not yet asked), and the modules the Admin chose to start.
 */
export const GuidePlace = z.strictObject({ at: GuidePosition, asked: modules, started: modules });
export type GuidePlace = z.infer<typeof GuidePlace>;

/** `PUT /api/me/first-day/guide-place`'s body, and its answer: the signed-in Admin's own place, and nobody else's. */
export const GuidePlaceChangeBody = z.strictObject({ place: GuidePlace });
export type GuidePlaceChangeBody = z.infer<typeof GuidePlaceChangeBody>;
