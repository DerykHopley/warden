// The Device API v1 (ADR 0010): what Guard Local and Warden say to each other, under `/api/v1` on Warden's one origin,
// authenticated by the Device token, never by Clerk. `openapi/render.ts` builds the OpenAPI document from the routes
// listed here, and Guard Local's Rust types are generated from that document. Fields are snake_case, and an answer
// tolerates a field it doesn't know (`z.object`, never strict), so the server may add one within `/v1`; a breaking
// change (a removed or renamed field, a new required request field, a changed type) goes to `/v2`.
import { z } from "zod";
import { DeviceKind } from "./device-kind.ts";
import { contractsRegistry, NOT_BLANK, NOT_BLANK_MESSAGE, uniqueItemsRegistry } from "./finding.ts";
import { SESSION_ID_PATTERN, SESSION_ID_RULE } from "./hook.ts";
import { APPLICATION_KEY_MAX, LaptopProfileAgent } from "./laptop-profiles.ts";

/** The body every Device API refusal answers: words to show, and an optional code to tell the cause by. */
export const DeviceApiError = z
  .object({
    error: z.string().min(1).regex(NOT_BLANK, NOT_BLANK_MESSAGE),
    code: z.string().optional(),
  })
  .register(contractsRegistry, {
    id: "DeviceApiError",
    description: "The body every Device API refusal answers.",
  });
export type DeviceApiError = z.infer<typeof DeviceApiError>;

/** One answer a route gives: its status, what it means, and its body's schema (none for an empty body). */
export interface DeviceApiAnswer {
  status: number;
  description: string;
  schema?: z.ZodType;
}

/**
 * One Device API route. Each schema it names is registered in `contractsRegistry`, so the document carries it under
 * `components.schemas` by that name.
 */
export interface DeviceApiRoute {
  method: "get" | "post" | "put" | "patch" | "delete";
  /** The path under `/api/v1`, as OpenAPI writes it: `/devices/{id}`. */
  path: `/${string}`;
  summary: string;
  /** True for a route that takes no Device token (device-code login's start and poll): written as `security: []`. */
  noToken?: true;
  body?: z.ZodType;
  answers: readonly DeviceApiAnswer[];
}

/** The largest body device-code login's routes read; a longer one answers 413. Their fields are a few dozen bytes. */
export const DEVICE_CODE_BODY_LIMIT_BYTES = 4 * 1024;

const OVER_BODY_LIMIT = `The body is over ${DEVICE_CODE_BODY_LIMIT_BYTES / 1024} KiB`;

/** A Team id as the codes carry it before the dot: letters, digits, `_` and `-` (a Clerk Organization id). */
export const TEAM_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * A UUID: 8-4-4-4-12 hex digits, in any case. A pattern rather than `z.uuid()`, whose `format: uuid` would have the Rust
 * types need the `uuid` crate.
 */
const UUID_PATTERN =
  /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;

/**
 * `POST /device-codes`' body: the Team to log in to, from its install command, and the laptop's kind. With the laptop
 * user (`USER`, which the hook sends as `X-Warden-Developer`), the server keeps only its pseudonym, and the login links
 * it to the approving person (#804). With the Device the laptop had in the Team, the issue deletes it when it's the
 * approving person's, so one laptop stays one Device (#875). Both optional, so a laptop from before them still starts.
 */
export const DeviceCodeStartBody = z
  .strictObject({
    team: z.string().regex(TEAM_ID_PATTERN, "a Team id: letters, digits, _ and -"),
    kind: DeviceKind,
    user_name: z.string().optional(),
    replaces_device_id: z.string().regex(UUID_PATTERN, "a Device id: a UUID").optional(),
  })
  .register(contractsRegistry, {
    id: "DeviceCodeStartBody",
    description: "Starts a device-code login for a Team.",
  });
export type DeviceCodeStartBody = z.infer<typeof DeviceCodeStartBody>;

/**
 * `POST /device-codes`' answer: the secret code Guard Local polls with, the code its person types into Warden (shown
 * `XXXX-XXXX`), and how long both live and how often to poll, in seconds.
 */
export const DeviceCodeStarted = z
  .object({
    device_code: z.string().min(1),
    user_code: z.string().min(1),
    expires_in: z.number().int().positive(),
    interval: z.number().int().positive(),
  })
  .register(contractsRegistry, {
    id: "DeviceCodeStarted",
    description:
      "A device-code login, started: poll with device_code; the person approves user_code.",
  });
export type DeviceCodeStarted = z.infer<typeof DeviceCodeStarted>;

/** `POST /device-codes/token`'s body: the secret code the start answered. */
export const DeviceCodePollBody = z
  .strictObject({ device_code: z.string() })
  .register(contractsRegistry, {
    id: "DeviceCodePollBody",
    description: "Asks whether a device-code login was approved.",
  });
export type DeviceCodePollBody = z.infer<typeof DeviceCodePollBody>;

/**
 * What an issue did with the laptop user the start sent (#804): `verified`, the approving person's link to its
 * pseudonym; `pending`, someone else in the Team holds it, so the person's claim waits for an Admin; `none`, no
 * pseudonym (no laptop user sent, or none could be made).
 */
export const DeviceLink = z.enum(["verified", "pending", "none"]).register(contractsRegistry, {
  id: "DeviceLink",
  description:
    "What the login did with the laptop user: linked it to the person, a pending claim, or nothing.",
});
export type DeviceLink = z.infer<typeof DeviceLink>;

/**
 * `POST /device-codes/token`'s answer once approved: the new Device and its token, sent this once, and what happened
 * to the laptop user's link. Warden always sends `link`; it's optional so an answer from an older Warden still reads.
 */
export const DeviceTokenIssued = z
  .object({
    device_id: z.string().min(1),
    device_token: z.string().min(1),
    link: DeviceLink.optional(),
  })
  .register(contractsRegistry, {
    id: "DeviceTokenIssued",
    description:
      "The new Device and its Device token, sent only this once, and what the login did with the laptop user's link.",
  });
export type DeviceTokenIssued = z.infer<typeof DeviceTokenIssued>;

/**
 * A time in UTC as `toISOString()` writes it: `2026-12-01T09:00:00.000Z`. A pattern rather than `z.iso.datetime()`,
 * whose `format: date-time` would have the Rust types need the `chrono` crate.
 */
const UtcTime = z
  .string()
  .regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/, "a UTC time");

/**
 * `GET /device`: the Device the token belongs to, and when it was last seen (its last heartbeat or accepted report),
 * null before either. Reading it doesn't count as seen.
 */
export const DeviceBody = z
  .object({ device_id: z.string().min(1), kind: DeviceKind, last_seen_at: UtcTime.nullable() })
  .register(contractsRegistry, {
    id: "DeviceBody",
    description:
      "The Device the Device token belongs to, and when it was last seen (UTC), or null if never.",
  });
export type DeviceBody = z.infer<typeof DeviceBody>;

/** The largest body a report reads; a longer one answers 413. A full report is a few hundred bytes. */
export const DEVICE_REPORT_BODY_LIMIT_BYTES = 16 * 1024;

/** The most agents one report lists. */
export const DEVICE_REPORT_AGENTS_MAX = 10;

/** The largest count of other Claude settings folders a report sends; Guard Local sends a larger count as this. */
export const DEVICE_REPORT_OTHER_CLAUDE_FOLDERS_MAX = 100;

/** An org UUID as a report sends it, in any case (`UUID_PATTERN`). Any UUID a Laptop profile allows matches it. */
const OrgUuid = z.string().regex(UUID_PATTERN, "an org UUID");

/**
 * A Langfuse host as a Laptop profile stores it: an `https://` origin (a host, and a port when it isn't 443), with no
 * path, trailing `/`, query, fragment or user name. A pattern rather than `z.url()`, so the Rust types need no URL
 * crate; the profile's own schema (`LangfuseHost`) already turned what the Admin typed into this.
 */
const LangfuseOrigin = z
  .string()
  .max(2000)
  .regex(/^https:\/\/[^\s/?#@]+$/, "an https:// origin, with no path, query or user name");

/** One half of a Langfuse Application key, as `ApplicationKey` shapes it: its prefix, then no spaces. */
const applicationKeyHalf = (prefix: "pk-lf-" | "sk-lf-") =>
  z
    .string()
    .max(APPLICATION_KEY_MAX)
    .regex(new RegExp(`^${prefix}\\S+$`), `must start ${prefix} with no spaces`);

/**
 * Where a Company device sends its traces (#1093): the company's Langfuse host and the Application key its Laptop
 * profile holds, opened for this one answer. Only a Company device's profile answer carries it.
 */
export const DeviceLangfuseTarget = z
  .object({
    host: LangfuseOrigin,
    public_key: applicationKeyHalf("pk-lf-"),
    secret_key: applicationKeyHalf("sk-lf-"),
  })
  .register(contractsRegistry, {
    id: "DeviceLangfuseTarget",
    description:
      "The company's Langfuse host (an https:// origin) and the Laptop profile's Application key, for a Company device.",
  });
export type DeviceLangfuseTarget = z.infer<typeof DeviceLangfuseTarget>;

/**
 * `GET /device/profile`: the Laptop profile the Device's person holds, read in the token's Team. Its allowed orgs are
 * lower case, as Warden stores them: a Personal device reports only the agents signed in to one of them. `langfuse` is
 * the profile's Langfuse target on a Company device, and null on a Personal device (its use stays private, story 11),
 * for a profile with no Langfuse (#1221), or when the key can't be opened. Warden always sends it; it's optional so an
 * answer from an older Warden still reads. The profile's mode is #984's.
 */
export const DeviceProfileBody = z
  .object({
    allowed_orgs: z.array(OrgUuid),
    langfuse: DeviceLangfuseTarget.nullable().optional(),
  })
  .register(contractsRegistry, {
    id: "DeviceProfileBody",
    description:
      "The Laptop profile of the Device's person: the org UUIDs it allows, lower case, and on a Company device its Langfuse target (null otherwise).",
  });
export type DeviceProfileBody = z.infer<typeof DeviceProfileBody>;

/** A file's SHA-256: 64 lower-case hex digits. */
const Sha256 = z.string().regex(/^[0-9a-f]{64}$/, "64 lower-case hex digits");

/** One agent on the Device, and the Anthropic org its login belongs to: null when it's signed out. */
export const DeviceAgentLogin = z
  .strictObject({ agent: LaptopProfileAgent, login_org: OrgUuid.nullable() })
  .register(contractsRegistry, {
    id: "DeviceAgentLogin",
    description: "An agent on the Device, and its login's org UUID, or null when signed out.",
  });
export type DeviceAgentLogin = z.infer<typeof DeviceAgentLogin>;

/** The Guard Local that sends the report: its version, as the release tag has it, and its binary's hash. */
export const GuardLocalBuild = z
  .strictObject({
    version: z.string().regex(/^[0-9]+\.[0-9]+\.[0-9]+$/, "x.y.z digits"),
    sha256: Sha256,
  })
  .register(contractsRegistry, {
    id: "GuardLocalBuild",
    description: "Guard Local's version (x.y.z) and its binary's SHA-256.",
  });
export type GuardLocalBuild = z.infer<typeof GuardLocalBuild>;

/** An installed file's hash. */
export const InstalledHash = z.strictObject({ sha256: Sha256 }).register(contractsRegistry, {
  id: "InstalledHash",
  description: "An installed file's SHA-256.",
});
export type InstalledHash = z.infer<typeof InstalledHash>;

/**
 * `POST /device/reports`' body: the agents on the Device and their logins' orgs, and the hashes of Guard Local,
 * SafeAgents and the plugin (null when not installed). A Company device also sends how many Claude settings folders it
 * found besides the routed one (#1053), as a count only; a Personal device, or an older Guard Local, leaves it out. The
 * Team, the Device and its person all come from the token.
 */
export const DeviceReportBody = z
  .strictObject({
    agents: z
      .array(DeviceAgentLogin)
      .max(DEVICE_REPORT_AGENTS_MAX)
      .refine((agents) => new Set(agents.map((a) => a.agent)).size === agents.length, {
        message: "each agent is listed once",
      })
      .register(uniqueItemsRegistry, { uniqueItems: true }),
    guard_local: GuardLocalBuild,
    safeagents: InstalledHash.nullable(),
    plugin: InstalledHash.nullable(),
    other_claude_folders: z.int().min(0).max(DEVICE_REPORT_OTHER_CLAUDE_FOLDERS_MAX).optional(),
  })
  .register(contractsRegistry, {
    id: "DeviceReportBody",
    description:
      "A Device's report: its agents and their logins' orgs, its installed hashes, and, from a Company device, how many other Claude settings folders it has.",
  });
export type DeviceReportBody = z.infer<typeof DeviceReportBody>;

/** A SafeAgents check's event name (#1068): the one name `DeviceAgentEventBody` leaves to `SafeAgentsCheckEvent`. */
const SAFEAGENTS_CHECK_EVENT = "SafeAgentsCheck";

/**
 * Any event name but SAFEAGENTS_CHECK_EVENT, as a pattern, so the OpenAPI document and the Rust types refuse a
 * malformed check as the server does, rather than reading it as a hook event.
 */
const NOT_A_SAFEAGENTS_CHECK = new RegExp(`^(?!${SAFEAGENTS_CHECK_EVENT}$)`);

/**
 * `POST /device/events`' body: one Claude Code hook event, as Claude Code writes it on a command hook's stdin. Only its
 * session and its name are read before the Team's Privacy tier filter; every other field is kept as sent, for the
 * filter and the redaction to judge. The Team and the person come from the token, never from the body. A body named
 * SafeAgentsCheck is a `SafeAgentsCheckEvent`, never this.
 */
export const DeviceAgentEventBody = z
  .looseObject({
    session_id: z.string().regex(SESSION_ID_PATTERN, SESSION_ID_RULE),
    hook_event_name: z
      .string()
      .regex(NOT_A_SAFEAGENTS_CHECK, `is ${SAFEAGENTS_CHECK_EVENT}, a SafeAgentsCheckEvent`),
  })
  .register(contractsRegistry, {
    id: "DeviceAgentEventBody",
    description:
      "One Claude Code hook event, as Claude Code writes it on a command hook's stdin: its session_id and hook_event_name, and any other fields.",
  });
export type DeviceAgentEventBody = z.infer<typeof DeviceAgentEventBody>;

/** The most signals a SafeAgents check carries. */
export const SAFEAGENTS_CHECK_SIGNALS_MAX = 20;

/** The longest reason a SafeAgents check carries, in characters. */
export const SAFEAGENTS_CHECK_REASON_MAX = 1000;

/** The longest signal field (its id, severity or title), in characters. */
const SAFEAGENTS_SIGNAL_FIELD_MAX = 256;

/** One atif-scan signal SafeAgents found on a tool call: its id, severity and title, as its journal writes them. */
export const SafeAgentsSignal = z
  .strictObject({
    id: z.string().max(SAFEAGENTS_SIGNAL_FIELD_MAX),
    severity: z.string().max(SAFEAGENTS_SIGNAL_FIELD_MAX),
    title: z.string().max(SAFEAGENTS_SIGNAL_FIELD_MAX),
  })
  .register(contractsRegistry, {
    id: "SafeAgentsSignal",
    description: "An atif-scan signal on a tool call: its id, severity and title.",
  });
export type SafeAgentsSignal = z.infer<typeof SafeAgentsSignal>;

/**
 * A SafeAgents check: one tool call SafeAgents flagged (it had a reason to block it, in log-only mode) or found
 * suspicious (signals only), sent by Guard Local in the session it belongs to. Never the call's arguments or task.
 */
export const SafeAgentsCheckEvent = z
  .strictObject({
    session_id: z.string().regex(SESSION_ID_PATTERN, SESSION_ID_RULE),
    hook_event_name: z.literal(SAFEAGENTS_CHECK_EVENT),
    tool_name: z.string(),
    tool_use_id: z.string().optional(),
    safeagents_check: z.enum(["flagged", "suspicious"]),
    safeagents_reason: z.string().max(SAFEAGENTS_CHECK_REASON_MAX).nullable(),
    safeagents_signals: z.array(SafeAgentsSignal).max(SAFEAGENTS_CHECK_SIGNALS_MAX),
  })
  .register(contractsRegistry, {
    id: "SafeAgentsCheckEvent",
    description:
      "A SafeAgents check on one tool call in a session: flagged or suspicious, its reason (null with none) and its signals.",
  });
export type SafeAgentsCheckEvent = z.infer<typeof SafeAgentsCheckEvent>;

/** `POST /device/events`' body: a SafeAgents check, or any other hook event. */
export const DeviceEventsBody = z
  .union([SafeAgentsCheckEvent, DeviceAgentEventBody])
  .register(contractsRegistry, {
    id: "DeviceEventsBody",
    description: "A SafeAgents check, or one Claude Code hook event.",
  });
export type DeviceEventsBody = z.infer<typeof DeviceEventsBody>;

const refusal = (status: number, description: string): DeviceApiAnswer => ({
  status,
  description,
  schema: DeviceApiError,
});

/**
 * The 503 every route behind the Device token gives while Warden can't ask Clerk whether the Device's person is still
 * in the Team, and holds no answer from the last minute (#1160): nothing is served or stored.
 */
const MEMBERSHIP_UNCHECKED = refusal(
  503,
  "Clerk couldn't be asked whether the Device's person is still in the Team: nothing was served or stored; try again after Retry-After (code membership_unchecked)",
);

/** Every `/v1` route, which the OpenAPI document is built from. */
export const deviceApiV1Routes: readonly DeviceApiRoute[] = [
  {
    method: "post",
    path: "/device-codes",
    summary: "Start a device-code login",
    noToken: true,
    body: DeviceCodeStartBody,
    answers: [
      { status: 201, description: "Started", schema: DeviceCodeStarted },
      refusal(400, "The body isn't a start"),
      refusal(404, "No such Team (code no_such_team)"),
      refusal(413, OVER_BODY_LIMIT),
      refusal(429, "Too many starts from this address or for this Team (code rate_limited)"),
    ],
  },
  {
    method: "post",
    path: "/device-codes/token",
    summary: "Poll a device-code login for its Device token",
    noToken: true,
    body: DeviceCodePollBody,
    answers: [
      { status: 201, description: "Approved: the Device and its token", schema: DeviceTokenIssued },
      { status: 202, description: "Not approved yet: poll again after interval" },
      refusal(400, "The body isn't a poll"),
      refusal(
        403,
        "The approver's Laptop profile was taken away before the Device was issued: the code is used up (code no_laptop_profile)",
      ),
      refusal(404, "An unknown, expired or used code (code no_such_code)"),
      refusal(413, OVER_BODY_LIMIT),
      refusal(
        429,
        "Polled sooner than interval (slow_down), or too often from this address (rate_limited)",
      ),
    ],
  },
  {
    method: "get",
    path: "/device",
    summary: "The Device this token belongs to",
    answers: [
      { status: 200, description: "The Device", schema: DeviceBody },
      refusal(401, "No Device token, or one that's no longer valid (code bad_token)"),
      refusal(403, "The Device's person has no Laptop profile (code no_laptop_profile)"),
      refusal(429, "Too many refused Device tokens from this address (code rate_limited)"),
      MEMBERSHIP_UNCHECKED,
    ],
  },
  {
    method: "get",
    path: "/device/profile",
    summary:
      "The Laptop profile of the Device's person: its allowed orgs, and on a Company device its Langfuse target",
    answers: [
      { status: 200, description: "The profile", schema: DeviceProfileBody },
      refusal(401, "No Device token, or one that's no longer valid (code bad_token)"),
      refusal(403, "The Device's person has no Laptop profile (code no_laptop_profile)"),
      refusal(429, "Too many refused Device tokens from this address (code rate_limited)"),
      MEMBERSHIP_UNCHECKED,
    ],
  },
  {
    method: "post",
    path: "/device/reports",
    summary: "Report the Device: reconciled as a Guard Scan of it",
    body: DeviceReportBody,
    answers: [
      { status: 204, description: "Taken, and reconciled as a Scan of the Device" },
      refusal(400, "The body isn't a report"),
      refusal(401, "No Device token, or one that's no longer valid (code bad_token)"),
      refusal(403, "The Device's person has no Laptop profile (code no_laptop_profile)"),
      refusal(413, `The body is over ${DEVICE_REPORT_BODY_LIMIT_BYTES / 1024} KiB`),
      refusal(
        429,
        "Too many reports from this Device or its Team, or too many refused Device tokens from this address (code rate_limited)",
      ),
      MEMBERSHIP_UNCHECKED,
    ],
  },
  {
    method: "post",
    path: "/device/heartbeat",
    summary: "Tell Warden the Device is running: sets its last_seen_at, and is never a Scan",
    answers: [
      { status: 204, description: "Seen" },
      refusal(401, "No Device token, or one that's no longer valid (code bad_token)"),
      refusal(403, "The Device's person has no Laptop profile (code no_laptop_profile)"),
      refusal(
        429,
        "Too many heartbeats from this Device or its Team, or too many refused Device tokens from this address (code rate_limited)",
      ),
      MEMBERSHIP_UNCHECKED,
    ],
  },
  {
    method: "post",
    path: "/device/events",
    summary:
      "Send one Claude Code hook event, or a SafeAgents check: stored under the Device's person, as the Team's Privacy tier keeps it",
    body: DeviceEventsBody,
    answers: [
      {
        status: 204,
        description:
          "Taken: stored as the Team's Privacy tier keeps it, or not stored (an event Warden doesn't keep)",
      },
      refusal(
        400,
        "The body isn't a JSON object, lacks a valid session_id or hook_event_name, or is a SafeAgentsCheck that isn't a valid SafeAgentsCheckEvent",
      ),
      refusal(401, "No Device token, or one that's no longer valid (code bad_token)"),
      refusal(403, "The Device's person has no Laptop profile (code no_laptop_profile)"),
      refusal(413, "The body is over 1 MiB"),
      refusal(
        429,
        "Too many events from the Team in a minute, or too many refused Device tokens from this address (code rate_limited)",
      ),
      MEMBERSHIP_UNCHECKED,
    ],
  },
];
