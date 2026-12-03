// Warden's own client for the three Clerk Backend API calls behind `POST /api/teams` (#908): creating and deleting the
// Organization a new Team is, and reading a person's Discord token for the Discord check. The SDK's
// `createClerkClient` takes no fetch, timeout or signal (https://clerk.com/docs/reference/backend/overview), and its
// request sends none (`@clerk/backend` 3.32.0's `buildRequest`), so a call the route gave up on would run on for up to
// undici's 300 s header timeout. These send the same requests the SDK does, with the route's signal and a timeout of
// their own, and throw Clerk's refusals as the SDK's ClerkAPIResponseError, so the adapters read them unchanged. Every
// other Clerk call still goes through the SDK. Nothing here logs, and no error holds the secret key.
import { ClerkAPIResponseError } from "@clerk/backend/errors";
import type { DiscordTokenApi, TeamOrganizationApi } from "./clerk-organizations.ts";
import { callJson, type Answer, type Fetch } from "./http-call.ts";
import { CLERK_TIMEOUT_MS } from "./members.ts";

/** Clerk's Backend API, as the SDK calls it. */
const CLERK_API_URL = "https://api.clerk.com/v1";

/** The API version the installed SDK asks for (`SUPPORTED_BAPI_VERSION` in `@clerk/backend` 3.32.0). */
const CLERK_API_VERSION = "2026-05-12";

type ClerkErrors = ConstructorParameters<typeof ClerkAPIResponseError>[1]["data"];

/** Clerk's refusal as the SDK throws it: its status, its `errors` (none when the body isn't Clerk's) and trace id. */
function refusal({ status, body }: Answer): ClerkAPIResponseError {
  const json = (typeof body === "object" && body !== null ? body : {}) as {
    errors?: unknown;
    clerk_trace_id?: unknown;
  };
  const errors = (Array.isArray(json.errors) ? json.errors : []).filter(
    (e): e is ClerkErrors[number] =>
      typeof e === "object" &&
      e !== null &&
      typeof (e as { code?: unknown }).code === "string" &&
      typeof (e as { message?: unknown }).message === "string",
  );
  return new ClerkAPIResponseError(`Clerk answered HTTP ${status}`, {
    data: errors,
    status,
    clerkTraceId: typeof json.clerk_trace_id === "string" ? json.clerk_trace_id : undefined,
  });
}

/** A 2xx answer outside the shape its call expects: thrown as a plain error, which the route reads as Clerk not answering. */
const outsideItsShape = (step: string, status: number) =>
  new Error(`${step} answered HTTP ${status} with a body outside its shape`);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/**
 * The calls Team creation makes, each stopped by the caller's `signal` or by `timeoutMs`, whichever comes first.
 * `fetch` is the global one, read at each call (so the browser tests' fake Clerk answers it), unless a test hands in its own.
 */
export function clerkBackendApi({
  secretKey,
  fetch = (url, init) => globalThis.fetch(url, init),
  timeoutMs = CLERK_TIMEOUT_MS,
}: {
  secretKey: string;
  fetch?: Fetch;
  timeoutMs?: number;
}): TeamOrganizationApi & DiscordTokenApi {
  /** One call's answer: its body when 2xx, else Clerk's refusal thrown. */
  async function call(
    step: string,
    method: "GET" | "POST" | "DELETE",
    path: string,
    body: Record<string, unknown> | undefined,
    signal: AbortSignal | undefined,
  ): Promise<Answer> {
    const answer = await callJson(fetch, {
      step,
      url: `${CLERK_API_URL}${path}`,
      init: {
        method,
        headers: {
          Authorization: `Bearer ${secretKey}`,
          "Clerk-API-Version": CLERK_API_VERSION,
          Accept: "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      timeoutMs,
      signal,
    });
    if (!answer.ok) throw refusal(answer);
    return answer;
  }

  return {
    async createOrganization({ name, createdBy }, signal) {
      const step = "Clerk's Organization create";
      const answer = await call(
        step,
        "POST",
        "/organizations",
        { name, created_by: createdBy },
        signal,
      );
      const id = isObject(answer.body) ? answer.body.id : undefined;
      if (typeof id !== "string") throw outsideItsShape(step, answer.status);
      return { id };
    },

    async deleteOrganization(organizationId, signal) {
      return (
        await call(
          "Clerk's Organization delete",
          "DELETE",
          `/organizations/${encodeURIComponent(organizationId)}`,
          undefined,
          signal,
        )
      ).body;
    },

    // The SDK adds the `oauth_` prefix to the provider and asks for the paginated list.
    async getUserOauthAccessToken(userId, provider, signal) {
      const step = "Clerk's Discord token read";
      const answer = await call(
        step,
        "GET",
        `/users/${encodeURIComponent(userId)}/oauth_access_tokens/oauth_${provider}?paginated=true`,
        undefined,
        signal,
      );
      const data = isObject(answer.body) ? answer.body.data : undefined;
      if (!Array.isArray(data)) throw outsideItsShape(step, answer.status);
      return {
        data: data.map((token: unknown) => {
          if (!isObject(token) || typeof token.token !== "string") {
            throw outsideItsShape(step, answer.status);
          }
          // Scopes that aren't a list (Clerk's JSON may hold null) are left for the adapter to read as none listed.
          return { token: token.token, scopes: token.scopes as string[] | undefined };
        }),
      };
    },
  };
}
