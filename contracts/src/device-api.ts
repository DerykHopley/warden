// The Device API v1 (ADR 0010): what Guard Local and Warden say to each other, under `/api/v1` on Warden's one origin,
// authenticated by the Device token, never by Clerk. `openapi/render.ts` builds the OpenAPI document from the routes
// listed here, and Guard Local's Rust types are generated from that document. Fields are snake_case, and an answer
// tolerates a field it doesn't know (`z.object`, never strict), so the server may add one within `/v1`; a breaking
// change (a removed or renamed field, a new required request field, a changed type) goes to `/v2`.
import { z } from "zod";
import { contractsRegistry, NOT_BLANK, NOT_BLANK_MESSAGE } from "./finding.ts";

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

/** What a Device is (GLOSSARY: Company device, Personal device). */
export const DeviceKind = z.enum(["company", "personal"]).register(contractsRegistry, {
  id: "DeviceKind",
  description: "A Company device or a Personal device.",
});
export type DeviceKind = z.infer<typeof DeviceKind>;

/** `POST /device-codes`' body: the Team to log in to, from its install command, and the laptop's kind. */
export const DeviceCodeStartBody = z
  .strictObject({
    team: z.string().regex(TEAM_ID_PATTERN, "a Team id: letters, digits, _ and -"),
    kind: DeviceKind,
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

/** `POST /device-codes/token`'s answer once approved: the new Device and its token, sent this once. */
export const DeviceTokenIssued = z
  .object({ device_id: z.string().min(1), device_token: z.string().min(1) })
  .register(contractsRegistry, {
    id: "DeviceTokenIssued",
    description: "The new Device and its Device token, sent only this once.",
  });
export type DeviceTokenIssued = z.infer<typeof DeviceTokenIssued>;

/** `GET /device`: the Device the token belongs to. */
export const DeviceBody = z
  .object({ device_id: z.string().min(1), kind: DeviceKind })
  .register(contractsRegistry, {
    id: "DeviceBody",
    description: "The Device the Device token belongs to.",
  });
export type DeviceBody = z.infer<typeof DeviceBody>;

const refusal = (status: number, description: string): DeviceApiAnswer => ({
  status,
  description,
  schema: DeviceApiError,
});

/** Every `/v1` route, which the OpenAPI document is built from. Reports and the hook add theirs. */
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
      refusal(429, "Too many refused Device tokens from this address (code rate_limited)"),
    ],
  },
];
