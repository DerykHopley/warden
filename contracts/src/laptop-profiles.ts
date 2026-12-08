// A Team's Laptop profiles, as the API answers and takes them (Guard Local spec #562, story 1; #807). A Laptop profile
// is what an Admin gives a laptop: which agents Guard Local watches, whether it flags or blocks, the Anthropic orgs
// it allows, and where it sends traces (a Langfuse host and an Application key, or neither: #1221). The Application
// key is write-only: the server seals it at rest and no answer carries it, not even its public half. The Team comes from
// the session.
import { z } from "zod";
import { DecisionReason, laterThanNow, storable } from "./decisions.ts";
import { DeviceKind } from "./device-kind.ts";
import { DateTime, ONLY_IF_NO_FAULT_YET, Text } from "./finding.ts";

/**
 * A 404's words for a Laptop profile the session's Team doesn't have, an unknown id or another Team's: the Laptop
 * profiles routes and an invitation's profile answer the same.
 */
export const NO_SUCH_LAPTOP_PROFILE = "No such Laptop profile in your Team";

/** The most Laptop profiles a Team holds. */
export const LAPTOP_PROFILES_MAX = 20;

/** The longest a Laptop profile's name is, in characters, once trimmed. */
export const LAPTOP_PROFILE_NAME_MAX = 80;

/** The most Anthropic orgs a Laptop profile allows. */
export const LAPTOP_PROFILE_ORGS_MAX = 20;

/** The longest each half of an Application key is, in characters. */
export const APPLICATION_KEY_MAX = 256;

/** An agent Guard Local watches. Claude Code only, for now. */
export const LaptopProfileAgent = z.enum(["claude-code"]);
export type LaptopProfileAgent = z.infer<typeof LaptopProfileAgent>;

/** What Guard Local does when a Guard Rule matches: flag it, or block it. */
export const LaptopProfileMode = z.enum(["flag", "block"]);
export type LaptopProfileMode = z.infer<typeof LaptopProfileMode>;

/**
 * A Laptop profile's name: 1 to 80 characters once trimmed, which the stored name then is. Unique in the Team. A NUL
 * is refused with `NUL_MESSAGE`, as Postgres can't store one in text (#815).
 */
const LaptopProfileName = z
  .string()
  .trim()
  .pipe(storable(Text(LAPTOP_PROFILE_NAME_MAX)));

/** The agents a Laptop profile watches: at least one, each listed once. */
const Agents = z
  .array(LaptopProfileAgent)
  .min(1)
  .refine((agents) => new Set(agents).size === agents.length, {
    message: "each agent is listed once",
  });

/**
 * The Anthropic orgs a Laptop profile allows, by their org UUIDs: 1 to 20, each listed once, whatever its case, as
 * Postgres stores a UUID in lower case.
 */
const AllowedOrgs = z
  .array(z.uuid())
  .min(1)
  .max(LAPTOP_PROFILE_ORGS_MAX)
  .refine((orgs) => new Set(orgs.map((org) => org.toLowerCase())).size === orgs.length, {
    message: "each org is listed once",
  });

/**
 * The Langfuse host traces go to: an `https://` origin, with no path, query, fragment or user name. A trailing `/` is
 * taken, and the origin is what's kept, so `https://Cloud.Langfuse.com/` is stored as `https://cloud.langfuse.com`.
 *
 * Zod still runs the refine and the transform on a string `z.url` has refused, so each guards its `new URL`: an
 * unguarded one threw out of `safeParse`, and the routes answered 500 (#956).
 */
const LangfuseHost = z
  .url({ protocol: /^https$/ })
  .max(2000)
  .refine(
    (value) => {
      if (!URL.canParse(value)) return false;
      const url = new URL(value);
      return url.href === `${url.origin}/`;
    },
    { message: "must be an https:// origin, with no path, query or user name" },
  )
  .transform((value) => (URL.canParse(value) ? new URL(value).origin : value));

/** A Langfuse Application key: its public key (`pk-lf-…`) and secret key (`sk-lf-…`), each at most 256 characters. */
export const ApplicationKey = z.strictObject({
  publicKey: z
    .string()
    .max(APPLICATION_KEY_MAX)
    .regex(/^pk-lf-\S+$/, "must start pk-lf- with no spaces"),
  secretKey: z
    .string()
    .max(APPLICATION_KEY_MAX)
    .regex(/^sk-lf-\S+$/, "must start sk-lf- with no spaces"),
});
export type ApplicationKey = z.infer<typeof ApplicationKey>;

/**
 * A Laptop profile's fields, as a body and an answer carry them. Its Langfuse target is optional (#1221): `langfuseHost`
 * is null for a profile that sends no traces, which then holds no Application key either. It's never left out: a body
 * is the whole profile, and null is how it says none.
 */
const LaptopProfileFields = {
  name: LaptopProfileName,
  agents: Agents,
  mode: LaptopProfileMode,
  allowedOrgs: AllowedOrgs,
  langfuseHost: LangfuseHost.nullable(),
};

/** A body's refusal of a host with no Application key: the create's, and an edit's when there's no stored key. */
export const HOST_NEEDS_KEY = "is needed with a Langfuse host";

/** A body's refusal of an Application key with a null host. */
const KEY_NEEDS_HOST = "is needed with an Application key";

type LangfuseHalves = { langfuseHost: string | null; applicationKey?: ApplicationKey };

/** Refuses an Application key with a null host, at `langfuseHost`: a key with nowhere to send traces. */
const refuseKeyWithoutHost = (body: LangfuseHalves, ctx: z.RefinementCtx) => {
  if (body.langfuseHost === null && body.applicationKey !== undefined) {
    ctx.addIssue({ code: "custom", path: ["langfuseHost"], message: KEY_NEEDS_HOST });
  }
};

/** A Langfuse target as a parsed create carries it: a host and an Application key, or neither. */
export type LaptopProfileLangfuse =
  | { langfuseHost: string; applicationKey: ApplicationKey }
  | { langfuseHost: null; applicationKey?: undefined };

/**
 * `POST /api/team/laptop-profiles`'s body: a new Laptop profile, with a Langfuse host and an Application key, or
 * neither (`langfuseHost: null`, no `applicationKey`). One without the other is refused at the missing half, and what
 * it parses to is typed both or neither (`LaptopProfileLangfuse`), so no caller can hand the store half.
 */
export const LaptopProfileCreateBody = z
  .strictObject({
    ...LaptopProfileFields,
    applicationKey: ApplicationKey.optional(),
  })
  .superRefine((body, ctx) => {
    refuseKeyWithoutHost(body, ctx);
    // Only a host that is one: an empty or bad host is refused for itself alone, never also for a key (#1215).
    const isHost = body.langfuseHost !== null && LangfuseHost.safeParse(body.langfuseHost).success;
    if (isHost && body.applicationKey === undefined) {
      ctx.addIssue({ code: "custom", path: ["applicationKey"], message: HOST_NEEDS_KEY });
    }
  })
  // Runs only on a body the refine passed, so the second branch is a body with neither.
  .transform(
    ({ langfuseHost, applicationKey, ...fields }): LaptopProfileFieldsOf & LaptopProfileLangfuse =>
      langfuseHost !== null && applicationKey !== undefined
        ? { ...fields, langfuseHost, applicationKey }
        : { ...fields, langfuseHost: null },
  );
export type LaptopProfileCreateBody = z.output<typeof LaptopProfileCreateBody>;

/** A parsed body's fields other than its Langfuse target. */
type LaptopProfileFieldsOf = Omit<
  z.output<z.ZodObject<typeof LaptopProfileFields>>,
  "langfuseHost"
>;

/**
 * `PUT /api/team/laptop-profiles/:id`'s body: the whole Laptop profile again. Its Application key is optional: left
 * out with a host, the stored pair is kept (the server refuses it when there is none to keep); given, it replaces it.
 * `langfuseHost: null` takes the profile's Langfuse target away, its stored key too; a key with it is refused.
 */
export const LaptopProfileEditBody = z
  .strictObject({
    ...LaptopProfileFields,
    applicationKey: ApplicationKey.optional(),
  })
  .superRefine(refuseKeyWithoutHost);
export type LaptopProfileEditBody = z.infer<typeof LaptopProfileEditBody>;

/** A stored Laptop profile as an answer carries it: never its Application key. */
export const LaptopProfile = z.strictObject({ id: z.uuid(), ...LaptopProfileFields });
export type LaptopProfile = z.infer<typeof LaptopProfile>;

/** Who has which Laptop profile (story 2): one per person, at most. */
export const LaptopProfileAssignment = z.strictObject({
  userId: z.string().min(1),
  laptopProfileId: z.uuid(),
});
export type LaptopProfileAssignment = z.infer<typeof LaptopProfileAssignment>;

/**
 * The Rules a Standing acceptance may accept: the two Device Rules (the server checks this list equals its
 * `DEVICE_RULE_IDS`). Never a Judge Rule or any other: a Standing acceptance is never for agent behaviour the Judge
 * flags (GLOSSARY: Standing acceptance).
 */
export const StandingAcceptanceRule = z.enum([
  "guard/device-login-outside-org",
  "guard/device-hash-mismatch",
]);
export type StandingAcceptanceRule = z.infer<typeof StandingAcceptanceRule>;

/** A year from now: the latest a Standing acceptance's review date may be, so each one is reviewed at least yearly. */
const aYearFromNow = () => {
  const at = new Date();
  at.setUTCFullYear(at.getUTCFullYear() + 1);
  return at.getTime();
};

/**
 * `POST /api/team/laptop-profiles/:id/standing-acceptances`' body (story 3; #837): one Device Rule, on one kind of
 * Device, with a reason and a review date later than now and at most a year from now. The Team and the Admin are the
 * session's, never the body's.
 */
export const StandingAcceptanceSetBody = z.strictObject({
  ruleId: StandingAcceptanceRule,
  deviceKind: DeviceKind,
  reason: DecisionReason,
  reviewAt: laterThanNow.refine((at) => Date.parse(at) <= aYearFromNow(), {
    message: "is over a year from now",
    ...ONLY_IF_NO_FAULT_YET,
  }),
});
export type StandingAcceptanceSetBody = z.infer<typeof StandingAcceptanceSetBody>;

/**
 * A Standing acceptance as stored: never changed once set. The newest for a profile, Rule and kind is the one in force
 * until its review date; `setBy` is the Admin who set it, a Clerk user id.
 */
export const StandingAcceptance = z.strictObject({
  id: z.uuid(),
  laptopProfileId: z.uuid(),
  ruleId: StandingAcceptanceRule,
  deviceKind: DeviceKind,
  reason: DecisionReason,
  reviewAt: DateTime,
  setBy: z.string().min(1),
  setAt: DateTime,
});
export type StandingAcceptance = z.infer<typeof StandingAcceptance>;

/**
 * `GET /api/team/laptop-profiles`: every Laptop profile of the session's Team, oldest first, who has each (a person
 * with none isn't listed), and for each profile the newest Standing acceptance per Rule and kind, those past their
 * review date included.
 */
export const LaptopProfilesBody = z.strictObject({
  profiles: z.array(LaptopProfile),
  assignments: z.array(LaptopProfileAssignment),
  standingAcceptances: z.array(StandingAcceptance),
});
export type LaptopProfilesBody = z.infer<typeof LaptopProfilesBody>;

/**
 * `GET /api/me/laptop-profile` (story 4; #910): whether the signed-in person has a Laptop profile in the session's
 * Team, for every Role. Never which one, its mode or its Application key: Me only chooses between the Connect step and
 * the typed-link form by it.
 */
export const MeLaptopProfileBody = z.strictObject({ hasLaptopProfile: z.boolean() });
export type MeLaptopProfileBody = z.infer<typeof MeLaptopProfileBody>;

/**
 * `PUT /api/team/members/:userId/laptop-profile`'s body (story 2): the Laptop profile to give the person, replacing
 * any they have, or `null` to take theirs away. `onlyIfNoneHeld: true` (Setup's give, #1247) gives it only while they
 * hold none: while they hold another, the route answers 409 `profile_held` and writes nothing. It's `true` when sent,
 * and only with a profile id, as a take-away has nothing to guard.
 */
export const LaptopProfileAssignBody = z
  .strictObject({
    laptopProfileId: z.uuid().nullable(),
    onlyIfNoneHeld: z.literal(true).optional(),
  })
  .superRefine((body, ctx) => {
    if (body.laptopProfileId === null && body.onlyIfNoneHeld !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["onlyIfNoneHeld"],
        message: "is only sent with a laptopProfileId",
      });
    }
  });
export type LaptopProfileAssignBody = z.infer<typeof LaptopProfileAssignBody>;

/**
 * What a Laptop profiles route's coded refusal is about: a name the Team already uses (409), a Team at its 20 (409),
 * a give sent only if none is held to a person holding another profile (409, #1247), or a server with no
 * `WARDEN_PROFILE_SECRETS_KEY` to seal the body's Application key with (503). A body with no key to seal isn't refused
 * for it (#1221).
 */
export const LaptopProfileRefusalCode = z.enum([
  "name_taken",
  "too_many_profiles",
  "profile_held",
  "profiles_not_set_up",
]);
export type LaptopProfileRefusalCode = z.infer<typeof LaptopProfileRefusalCode>;

/** A Laptop profiles route's coded refusal body: the words to show, and the code to tell the cause by. */
export const LaptopProfileRefusalBody = z.object({
  error: z.string(),
  code: LaptopProfileRefusalCode,
});
export type LaptopProfileRefusalBody = z.infer<typeof LaptopProfileRefusalBody>;
