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
  body?: z.ZodType;
  answers: readonly DeviceApiAnswer[];
}

/** Every `/v1` route, which the OpenAPI document is built from. Device-code login, reports and the hook add theirs. */
export const deviceApiV1Routes: readonly DeviceApiRoute[] = [];
