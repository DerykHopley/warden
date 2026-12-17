// Deleting a Team and deleting an account (#1725; the owner's decisions on #6). An Admin deletes their Team after
// typing its name; anyone deletes their own account after typing DELETE_ACCOUNT_PHRASE, unless they're the only Admin of
// a Team. Both delete at once, with no grace period.
import { z } from "zod";

/** `DELETE /api/team`'s body: the Team's name, typed by the Admin, which must match its name exactly. */
export const DeleteTeamBody = z.strictObject(
  { name: z.string({ error: "Type the Team's name to delete it" }) },
  { error: "Type the Team's name to delete it" },
);
export type DeleteTeamBody = z.infer<typeof DeleteTeamBody>;

/** What a deleted Team's Admin reads when Clerk deleted its Organization too. */
export const TEAM_DELETED = "Team deleted";

/** What they read when Warden's data is gone, but Clerk's Organization couldn't be deleted (logged for an Operator). */
export const TEAM_DELETED_CLEAN_UP_UNFINISHED = "Team deleted; sign-in clean-up didn't finish";

/**
 * `DELETE /api/team`'s 200: the Team's data is gone. `cleanUpFinished` says whether Clerk's Organization went too, and
 * `message` is the line the Admin reads.
 */
export const DeletedTeamBody = z.discriminatedUnion("cleanUpFinished", [
  z.strictObject({ cleanUpFinished: z.literal(true), message: z.literal(TEAM_DELETED) }),
  z.strictObject({
    cleanUpFinished: z.literal(false),
    message: z.literal(TEAM_DELETED_CLEAN_UP_UNFINISHED),
  }),
]);
export type DeletedTeamBody = z.infer<typeof DeletedTeamBody>;

/** The words a person types to delete their account, as they're written here. */
export const DELETE_ACCOUNT_PHRASE = "delete my account";

/** `DELETE /api/me`'s body: the confirmation the person typed, which must be DELETE_ACCOUNT_PHRASE. */
export const DeleteAccountBody = z.strictObject(
  { confirm: z.string({ error: `Type “${DELETE_ACCOUNT_PHRASE}” to delete your account` }) },
  { error: `Type “${DELETE_ACCOUNT_PHRASE}” to delete your account` },
);
export type DeleteAccountBody = z.infer<typeof DeleteAccountBody>;

/**
 * `DELETE /api/me`'s 409: the person is the only Admin of these Teams (by name), so nothing was deleted. They make
 * someone else Admin there, or delete the Team, first.
 */
export const OnlyAdminBody = z.strictObject({
  error: z.string(),
  code: z.literal("only_admin"),
  teams: z.array(z.string()).min(1),
});
export type OnlyAdminBody = z.infer<typeof OnlyAdminBody>;
