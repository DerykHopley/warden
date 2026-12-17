// The shared contracts: the API bodies the server sends and the dashboard reads, and Finding v1 with what a module
// hands over. One zod schema gives both the type and the check. The dashboard bundles this entry point, so nothing
// here may touch the file system; the reconcile cases load from `@warden/contracts/reconcile-cases`.
// First, before any schema is built (#1517).
import "./zod-jitless.ts";
import { z } from "zod";
import { Level } from "./findings-view.ts";
import { PrivacyTier } from "./hook.ts";

export * from "./finding.ts";
export { fingerprint } from "./fingerprint.ts";
export { agentEventsHash } from "./agent-events-hash.ts";
export * from "./reconcile-case.ts";
export * from "./named-rules.ts";

/** `GET /api/health`: 200 when every part is ok, 503 naming the part that failed. */
export const HealthBody = z.object({
  status: z.enum(["ok", "unavailable"]),
  database: z.enum(["ok", "unreachable"]),
  /** Whether Postgres lists the `vector` extension as available; `unknown` when the database can't be reached. */
  vector: z.enum(["available", "missing", "unknown"]),
});
export type HealthBody = z.infer<typeof HealthBody>;

/** A person's Role in one Team (ADR 0008), lowest first. Each includes the one before it: a Lead can do what a
 * Member can. */
export const Role = z.enum(["member", "lead", "admin"]);
export type Role = z.infer<typeof Role>;

/** Whether a person with Role `has` may do what needs Role `needed`. The order is `Role`'s, and lives only there. */
export function atLeast(has: Role, needed: Role): boolean {
  return Role.options.indexOf(has) >= Role.options.indexOf(needed);
}

/** Whether a person with this Role starts a Scan: a Lead or an Admin (`POST /api/scans`). No Role starts none. */
export function startsScans(role: Role | null): boolean {
  return role !== null && atLeast(role, "lead");
}

/**
 * `GET /api/me`: the signed-in person, as the server read them from their Clerk session token, with their Team (the
 * token's active Clerk Organization id), their Role in it from Warden's own table, and the Team's Level. Each is null
 * when the token has no active Organization. `firstVisit` is true from the person's first visit to the Team (or their
 * first since they left it) until the Me page has loaded once (`GET /api/me/first-day`); false with no Team.
 * `firstDayShown` is true while the person hasn't hidden their first day on Me (#945); false with no Team.
 */
export const MeBody = z.object({
  userId: z.string().min(1),
  team: z.string().min(1).nullable(),
  role: Role.nullable(),
  level: Level.nullable(),
  firstVisit: z.boolean(),
  firstDayShown: z.boolean(),
});
export type MeBody = z.infer<typeof MeBody>;

/**
 * One person in a Team, whatever their Role, as Warden stores them: their Clerk user id, their Role, and when they
 * first opened Warden. (Not "Member", which is the lowest Role.) `left` is there only for the Team's only Admin when
 * they've left the Clerk Organization: they're kept until another Admin is made, so the Team keeps one (threat A8).
 */
export const TeamMember = z.object({
  userId: z.string().min(1),
  role: Role,
  joinedAt: z.iso.datetime(),
  left: z.literal(true).optional(),
});
export type TeamMember = z.infer<typeof TeamMember>;

/**
 * A person in the Team's Clerk Organization who hasn't opened Warden yet, so has no Role (#634): joined through Clerk,
 * not a Warden invitation, or invited and not visited since. Opening Warden moves them into `members`.
 */
export const NotOpenedPerson = z.object({ userId: z.string().min(1) });
export type NotOpenedPerson = z.infer<typeof NotOpenedPerson>;

/**
 * `GET /api/team/members`: every person in the signed-in person's Team, and everyone else Clerk's membership list holds
 * (`notOpened`). Names and emails come from Clerk. `notOpened` is empty when Clerk's list couldn't be read, and absent
 * from a server older than #634, which a reader takes as none.
 */
export const MembersBody = z.object({
  members: z.array(TeamMember),
  notOpened: z.array(NotOpenedPerson).optional(),
});
export type MembersBody = z.infer<typeof MembersBody>;

/** `PUT /api/team/members/:userId/role`'s body: the Role to give. The answer is the person's `TeamMember`. */
export const RoleChangeBody = z.object({ role: Role });
export type RoleChangeBody = z.infer<typeof RoleChangeBody>;

/**
 * `POST /api/team/invitations`' body: who to invite, by email, and the Role they join with. The Team is always the
 * signed-in Admin's; a body naming another is never read. A Laptop profile of the Team, when one is chosen, is given to
 * the person at their first visit (Guard Local spec #562, story 2).
 */
export const InviteBody = z.object({
  emailAddress: z.email(),
  role: Role,
  laptopProfileId: z.uuid().optional(),
});
export type InviteBody = z.infer<typeof InviteBody>;

/** `POST /api/team/invitations`' answer: the invitation Clerk sent, by its Clerk id. */
export const InvitationBody = z.object({
  id: z.string().min(1),
  emailAddress: z.string().min(1),
  role: Role,
});
export type InvitationBody = z.infer<typeof InvitationBody>;

/**
 * One invitation not accepted yet, as `GET /api/team/invitations` lists it: the invitation, and when Clerk made it.
 * Its Role is the one it carries, or Member for one sent outside Warden (the Role its first visit gives).
 */
export const PendingInvitation = InvitationBody.extend({ invitedAt: z.iso.datetime() });
export type PendingInvitation = z.infer<typeof PendingInvitation>;

/** `GET /api/team/invitations`: the signed-in Admin's Team's pending invitations, read from Clerk. */
export const InvitationsBody = z.object({ invitations: z.array(PendingInvitation) });
export type InvitationsBody = z.infer<typeof InvitationsBody>;

/**
 * What a members route's 409 is about, so the dashboard tells its causes apart without matching words: the
 * Organization has no Team row, as it wasn't created on Warden (`team_not_opened`, #859), the change would leave no
 * Admin, the address is already invited, the address is already in the Team's Clerk Organization (#634), the person
 * already linked another laptop user name, the pseudonym is linked to someone else in the Team, a person with a
 * Laptop profile typed a link, which only their login makes (Guard Local spec #562, story 7; #848), or another
 * person linked a pending claim's name while an Admin confirmed it (#848).
 */
export const ConflictCode = z.enum([
  "team_not_opened",
  "last_admin",
  "already_invited",
  "already_member",
  "already_linked",
  "pseudonym_taken",
  "has_laptop_profile",
  "name_taken",
]);
export type ConflictCode = z.infer<typeof ConflictCode>;

/** A members route's 409 body: the words to show, and the code to tell the cause by. */
export const ConflictBody = z.object({ error: z.string(), code: ConflictCode });
export type ConflictBody = z.infer<typeof ConflictBody>;

/**
 * The invitation route's 403 for someone Clerk's membership list no longer holds (they've left the Organization), so
 * the dashboard tells it from the 403 for a Role too low without matching words.
 */
export const NoTeamBody = z.object({ error: z.string(), code: z.literal("no_team") });
export type NoTeamBody = z.infer<typeof NoTeamBody>;

/** The 403 body for no Team, or someone Clerk's membership list no longer holds: every route that refuses so sends it. */
export const NO_TEAM = {
  error: "Choose a Team first",
  code: "no_team",
} as const satisfies NoTeamBody;

/** `CreateTeamBody`'s refusal for no name: a missing, empty or spaces-only name, or a body that isn't an object. */
const NO_TEAM_NAME = "Give your Team a name";

/**
 * `POST /api/teams`' body (spec #845): the new Team's name, trimmed, then 1 to 64 characters with no control character
 * and no invisible format character but the two joiners, each between two visible characters. Clerk names the
 * Organization with it. Each refusal's message is one plain sentence the person reads as it is, with no field name in
 * front (#889): the route answers the first one. A body that isn't an object, a missing name and one that isn't a
 * string read as no name.
 */
export const CreateTeamBody = z.object(
  {
    name: z
      .string({ error: NO_TEAM_NAME })
      .trim()
      .min(1, NO_TEAM_NAME)
      .max(64, "A Team name is at most 64 characters")
      // Control characters (a newline) and format characters (a right-to-left override, U+202E, a zero-width space, the
      // tag characters) are refused alike, as they can hide or reorder text. The zero-width non-joiner (U+200C) and joiner
      // (U+200D) are allowed: Persian words and emoji sequences hold them (#855).
      .regex(
        /^(?:[^\p{Cc}\p{Cf}]|[\u{200C}\u{200D}])*$/u,
        "A Team name can't hold a control or invisible character, such as a newline",
      )
      // A joiner only between two visible characters (not a joiner, a format or control character, or a space), so a
      // name of joiners alone, or one with a joiner at its edge, is refused (#855 review). With the trim, this also
      // means the name holds a visible character: a trimmed name can't start with a space.
      .regex(
        /^(?:[^\p{Cc}\p{Cf}\p{Z}](?:[\u{200C}\u{200D}][^\p{Cc}\p{Cf}\p{Z}])*|\p{Z})*$/u,
        "A Team name can hold an invisible joiner only between two visible characters",
      ),
  },
  { error: NO_TEAM_NAME },
);
export type CreateTeamBody = z.infer<typeof CreateTeamBody>;

/** `POST /api/teams`' 201: the new Team, by its Clerk Organization id, and its name. */
export const CreatedTeamBody = z.object({ team: z.string().min(1), name: z.string() });
export type CreatedTeamBody = z.infer<typeof CreatedTeamBody>;

/**
 * Why the Team creation limit refused someone (spec #845): off the Team creators list where only the list counts, not
 * in the Discord server, or not signed in with Discord.
 */
export const TeamCreationRefusalReason = z.enum([
  "not_on_team_creators_list",
  "not_in_discord_server",
  "not_signed_in_with_discord",
]);
export type TeamCreationRefusalReason = z.infer<typeof TeamCreationRefusalReason>;

/**
 * `POST /api/teams`' coded refusal, so the dashboard tells its causes apart without matching words: the limit refused
 * (403, with its reason), Discord's sign-in needs doing again (403), the session waits on a Clerk session task other
 * than choosing an Organization, or one Clerk can't confirm (403 `session_task_pending`, #939), or Discord or Clerk
 * didn't answer (503: try again).
 */
export const TeamCreationRefusalBody = z.discriminatedUnion("code", [
  z.object({
    error: z.string(),
    code: z.literal("team_creation_refused"),
    reason: TeamCreationRefusalReason,
  }),
  z.strictObject({
    error: z.string(),
    code: z.enum([
      "discord_sign_in_again",
      "session_task_pending",
      "discord_unreachable",
      "clerk_unreachable",
    ]),
  }),
]);
export type TeamCreationRefusalBody = z.infer<typeof TeamCreationRefusalBody>;

/**
 * `PUT /api/me/pseudonym`'s body (People spec #561, story 5): the laptop user name the hook sends as
 * `X-Warden-Developer`. Kept as it is: the server reads it as the hook reads its header, so the same name gives the
 * same pseudonym. It's never stored.
 */
export const PseudonymClaimBody = z.object({ userName: z.string() });
export type PseudonymClaimBody = z.infer<typeof PseudonymClaimBody>;

/**
 * What `PUT /api/me/pseudonym`'s coded 400 is about: a user name the hook never sends, so the dashboard asks for the
 * right one without matching words. A home folder's path, holding a `/` or a `\` (#673); or shell text, holding a `$`
 * or starting with `~` (#712): a shell variable, the home shorthand or a command such as `echo $USER`, where the hook
 * sends what the shell fills in.
 */
export const PseudonymRefusalCode = z.enum(["user_name_is_path", "user_name_is_shell"]);
export type PseudonymRefusalCode = z.infer<typeof PseudonymRefusalCode>;

/** `PUT /api/me/pseudonym`'s coded 400 body: the words to show, and the code to tell the cause by. */
export const PseudonymRefusalBody = z.object({ error: z.string(), code: PseudonymRefusalCode });
export type PseudonymRefusalBody = z.infer<typeof PseudonymRefusalBody>;

/**
 * A person's link to their pseudonym in their Team (docs/data.md, "The pseudonym"), when it was made, and whether it's
 * verified (made at `guard-local login`, or an Admin's confirm of a login's claim) or typed on Me (Guard Local spec
 * #562, story 7).
 */
export const PseudonymLinkBody = z.object({
  pseudonym: z.string().regex(/^[0-9a-f]{64}$/),
  linkedAt: z.iso.datetime(),
  verified: z.boolean(),
});
export type PseudonymLinkBody = z.infer<typeof PseudonymLinkBody>;

/**
 * One person in the Team who has a link, when they made it, and whether it's verified, as `GET
 * /api/team/pseudonym-links` lists them. Never the pseudonym: People names people, and a pseudonym beside a name would
 * undo it for whoever reads People.
 */
export const LinkedPerson = z.strictObject({
  userId: z.string().min(1),
  linkedAt: z.iso.datetime(),
  verified: z.boolean(),
});
export type LinkedPerson = z.infer<typeof LinkedPerson>;

/**
 * A person's pending claim (Guard Local spec #562, story 7; #848): their login claimed a pseudonym another person in the
 * Team held, so it waits for an Admin's confirm. When it was claimed, and who holds the name now (`heldBy`), or null
 * when nobody does any more. Never the pseudonym, for `LinkedPerson`'s reason.
 */
export const PendingClaim = z.strictObject({
  userId: z.string().min(1),
  claimedAt: z.iso.datetime(),
  heldBy: z.string().min(1).nullable(),
});
export type PendingClaim = z.infer<typeof PendingClaim>;

/**
 * `GET /api/team/pseudonym-links` (People spec #561, story 9): who in the signed-in Admin's Team has a link, and the
 * pending claims waiting for an Admin's confirm (#848), earliest first.
 */
export const PseudonymLinksBody = z.strictObject({
  links: z.array(LinkedPerson),
  claims: z.array(PendingClaim),
});
export type PseudonymLinksBody = z.infer<typeof PseudonymLinksBody>;

/** `GET /api/me/pseudonym`: the signed-in person's own link in their Team, or null with none. */
export const PseudonymLinkStatusBody = z.object({ link: PseudonymLinkBody.nullable() });
export type PseudonymLinkStatusBody = z.infer<typeof PseudonymLinkStatusBody>;

/**
 * `GET /api/me/first-day` and `PUT /api/me/first-day`'s answer (People spec #561, stories 6 and 7): whether the
 * signed-in person has hidden the Me page's first-day section, and their Team's Privacy tier, which it explains. No
 * other hook setting.
 */
export const FirstDayBody = z.object({
  dismissed: z.boolean(),
  privacyTier: PrivacyTier,
});
export type FirstDayBody = z.infer<typeof FirstDayBody>;

/**
 * `PUT /api/me/first-day`'s body: hide the first-day section (`dismissed` true) or bring it back (false), and the
 * person's own two first-day facts (#1533), each only ever set, so `true` alone: `findingsSeen` (they opened the
 * Findings page) and `inviteSkipped` (an Admin chose "It's just me for now"). At least one field; a body with none is
 * refused as a missing `dismissed`, as it was before the two came.
 */
export const FirstDayChangeBody = z
  .object({
    dismissed: z.boolean().optional(),
    findingsSeen: z.literal(true).optional(),
    inviteSkipped: z.literal(true).optional(),
  })
  .refine(
    (body) =>
      body.dismissed !== undefined ||
      body.findingsSeen !== undefined ||
      body.inviteSkipped !== undefined,
    { path: ["dismissed"], message: "Send dismissed, findingsSeen or inviteSkipped" },
  );
export type FirstDayChangeBody = z.infer<typeof FirstDayChangeBody>;

/**
 * `POST /api/me/device-codes/approve`'s body (Guard Local spec #562, story 6): the code Guard Local showed, as the
 * person typed it. The server reads it with or without the hyphen, in any case. The answer is 204; a 400
 * `DeviceApiError` for a body that isn't this, or a 413 for one over `DEVICE_CODE_BODY_LIMIT_BYTES`; a `DeviceApiError`
 * with a code (`no_such_code`, `already_approved`, `rate_limited`, or `no_laptop_profile` for a person the Team's Admin
 * hasn't given a Laptop profile); or a 403 `NoTeamBody` (`no_team`) when the person has left the Team their session
 * still names.
 */
export const DeviceCodeApproveBody = z.object({ userCode: z.string().max(64) });
export type DeviceCodeApproveBody = z.infer<typeof DeviceCodeApproveBody>;

export * from "./decisions.ts";
export * from "./first-day.ts";
export * from "./findings-view.ts";
export * from "./scans.ts";
export * from "./repos.ts";
export * from "./hook.ts";
export * from "./products.ts";
export * from "./patch.ts";
export * from "./vouch.ts";
export * from "./device-kind.ts";
export * from "./device-api.ts";
export * from "./laptop-profiles.ts";
export * from "./team-devices.ts";
export * from "./chat.ts";
export * from "./feedback.ts";
export * from "./deletion.ts";
