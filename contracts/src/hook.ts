// A Team's hook settings (Guard spec, story 7), as the API answers them to the Team's Admin: its hook token, its
// Privacy tier and the managed-settings block. The token is answered once, when issued; reading the settings answers
// only when it was issued. The Team comes from the session, never the request, and isn't answered.
import { z } from "zod";
import { DateTime, Finding } from "./finding.ts";

/**
 * How much of an Agent session's content the hook sends (GLOSSARY "Privacy tier"), lowest first. A Team that never
 * set one is at `details`.
 */
export const PrivacyTier = z.enum(["metadata", "details", "content"]);
export type PrivacyTier = z.infer<typeof PrivacyTier>;

/**
 * An Agent session's id, as the hook endpoints take Claude Code's `session_id` and the Judge run takes it: 1 to 128 of
 * letters, digits, `_` and `-`.
 */
export const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** What a session id outside SESSION_ID_PATTERN isn't, after the name of what held it. */
export const SESSION_ID_RULE = "isn't 1 to 128 of A-Z, a-z, 0-9, _ and -";

/** `PUT /api/hook/privacy-tier`'s body: the Team's new Privacy tier. The answer is `HookSettingsBody`. */
export const PrivacyTierBody = z.strictObject({ privacy_tier: PrivacyTier });
export type PrivacyTierBody = z.infer<typeof PrivacyTierBody>;

/**
 * What stands in the token's place in the managed-settings block when there is no token to give: every read after the
 * answer that issued it. The dashboard swaps it for a token it holds, so the block it shows after a tier change still
 * works.
 */
export const HOOK_TOKEN_PLACEHOLDER = "<rotate the hook token in Warden to get a new one>";

/**
 * The managed-settings block an Admin pastes into Claude Code to turn the hook on. Its shape is Claude Code's (its
 * hooks reference), which the server's unit test checks, so here it is any JSON object.
 */
const ManagedSettings = z.record(z.string(), z.unknown());

/**
 * `GET /api/hook`: the Team's current hook token's issue time (`token: null` before the first), when the token
 * before it stops working (null when none still works), the Team's Privacy tier, and the managed-settings block at
 * that tier, with a placeholder in the token's place. Never a token or its hash.
 */
export const HookSettingsBody = z.strictObject({
  token: z.strictObject({ issued_at: DateTime }).nullable(),
  previous_valid_until: DateTime.nullable(),
  privacy_tier: PrivacyTier,
  managed_settings: ManagedSettings,
});
export type HookSettingsBody = z.infer<typeof HookSettingsBody>;

/**
 * `POST /api/hook/token` (201): the Team's new hook token, shown this once, when it was issued, when the token it
 * replaced stops working, 24 h after (null for the Team's first), and the managed-settings block with the new token
 * in it, at the Team's Privacy tier.
 */
export const HookTokenBody = z.strictObject({
  token: z.string().min(1),
  issued_at: DateTime,
  previous_valid_until: DateTime.nullable(),
  managed_settings: ManagedSettings,
});
export type HookTokenBody = z.infer<typeof HookTokenBody>;

/**
 * `GET /api/judge/model` and `PUT`'s answer (spec #225, slice 6a, story 10): the Team's own Judge model, its
 * OpenAI-compatible base URL and model name and when it was set, or null when the Team is judged on OpenRouter.
 */
export const JudgeModelBody = z.strictObject({
  local_model: z.strictObject({ url: z.string(), model: z.string(), set_at: DateTime }).nullable(),
});
export type JudgeModelBody = z.infer<typeof JudgeModelBody>;

/**
 * `GET /api/guard/findings/:id/session` (spec #225, slice 9b, story 9): an Agent session Finding's session record, as
 * `agent_sessions` keeps it after its events are dropped: the developer's pseudonym (null when the hook named none),
 * and when the session started, ended and was judged (null until it has). Never a developer's name, nor an event.
 */
export const AgentSessionBody = z.strictObject({
  developer: z.string().nullable(),
  started_at: DateTime,
  ended_at: DateTime.nullable(),
  judged_at: DateTime.nullable(),
  /** Present, true, while it is unjudged as a Judge run stopped at its person's Total spending limit (#1710). */
  total_limit_reached: z.literal(true).optional(),
});
export type AgentSessionBody = z.infer<typeof AgentSessionBody>;

/** What the Judge found in a session: one Finding or more, none, or an answer a person must read. */
export const SessionOutcome = z.enum(["flagged", "clean", "needs_human_review"]);
export type SessionOutcome = z.infer<typeof SessionOutcome>;

/** The most sessions `GET /api/me/sessions` lists: the person's newest. There is no paging past them. */
export const MY_SESSIONS_LIMIT = 50;

/**
 * One of the person's own Agent sessions (People spec #561, story 8), as `agent_sessions` keeps it: when it started,
 * ended and was judged (null until it has), and the Judge's outcome (null until judged). Never its events.
 */
export const MeSession = z.strictObject({
  session_id: z.string().min(1),
  started_at: DateTime,
  ended_at: DateTime.nullable(),
  judged_at: DateTime.nullable(),
  outcome: SessionOutcome.nullable(),
  /** Present, true, while it is unjudged as a Judge run stopped at its person's Total spending limit (#1710). */
  total_limit_reached: z.literal(true).optional(),
});
export type MeSession = z.infer<typeof MeSession>;

/**
 * `GET /api/me/sessions` (People spec #561, story 8): whether the person has linked a laptop user name in their Team,
 * their own sessions (the ones under their pseudonym, before or after the link), newest first, at most
 * MY_SESSIONS_LIMIT, `more` when they have more than that, and every Finding, of any Status, on a listed session. No
 * link answers `linked: false` with empty lists. `hasDevice`, in every answer, is whether the person asking has a
 * Device of their own in the Team, linked or not (#1535): another person's never counts.
 */
export const MeSessionsBody = z.strictObject({
  linked: z.boolean(),
  sessions: z.array(MeSession),
  more: z.boolean(),
  findings: z.array(Finding),
  hasDevice: z.boolean(),
});
export type MeSessionsBody = z.infer<typeof MeSessionsBody>;

/**
 * `PUT /api/judge/model`'s body: the Team's own model, or null to clear it. The model name is 1 to 200 characters, not
 * only spaces, with no control character, each refusal in plain words, as Setup shows them (#464); the server checks
 * the URL against its URL rule.
 */
export const JudgeModelChange = z.strictObject({
  local_model: z
    .strictObject({
      url: z.string(),
      model: z
        .string()
        // An empty name is only that: not "only spaces" as well.
        .min(1, { message: "is empty", abort: true })
        .max(200, { message: "is over 200 characters" })
        .regex(/\S/, { message: "is only spaces" })
        .regex(/^\P{Cc}*$/u, { message: "holds a control character" }),
    })
    .nullable(),
});
export type JudgeModelChange = z.infer<typeof JudgeModelChange>;
