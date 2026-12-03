// Warden's own client for the Clerk Backend API calls behind `POST /api/teams` (#908): the SDK's fetch takes no
// signal, so these three are sent here, where the route's signal can stop them. A fake fetch stands in for Clerk: each
// case reads the request it was sent and answers as Clerk's API does. No test reaches Clerk.
import { inspect } from "node:util";
import { ClerkAPIResponseError } from "@clerk/backend/errors";
import { describe, expect, it } from "vitest";
import { clerkBackendApi } from "./clerk-backend-api.ts";
import type { Fetch } from "./http-call.ts";

const SECRET = "sk_test_never_in_an_error";

type Sent = { url: string; method: string; headers: Headers; body: unknown; signal: AbortSignal };

/** A fake Clerk answering each request with `answer`, keeping what it was sent. */
function fakeClerk(answer: (sent: Sent) => Response | Promise<Response>) {
  const sent: Sent[] = [];
  const fetch: Fetch = async (url, init) => {
    const request: Sent = {
      url,
      method: init.method ?? "GET",
      headers: new Headers(init.headers),
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      signal: init.signal!,
    };
    sent.push(request);
    return answer(request);
  };
  return { fetch, sent };
}

/** A fetch that answers only when its signal fires, rejecting with the signal's reason, as fetch does. */
const untilAborted = (sent: Sent) =>
  new Promise<Response>((_, reject) => {
    sent.signal.addEventListener("abort", () => reject(sent.signal.reason), { once: true });
  });

describe("clerkBackendApi's calls", () => {
  it("creates an Organization: POST /v1/organizations with the name and created_by, answering its id", async () => {
    const { fetch, sent } = fakeClerk(() =>
      Response.json({ object: "organization", id: "org_new", name: "Acme" }),
    );

    const created = await clerkBackendApi({ secretKey: SECRET, fetch }).createOrganization({
      name: "Acme",
      createdBy: "user_1",
    });

    expect(created).toEqual({ id: "org_new" });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      url: "https://api.clerk.com/v1/organizations",
      method: "POST",
      body: { name: "Acme", created_by: "user_1" },
    });
    expect(Object.fromEntries(sent[0]!.headers)).toEqual({
      authorization: `Bearer ${SECRET}`,
      "clerk-api-version": "2026-05-12",
      "content-type": "application/json",
      accept: "application/json",
    });
  });

  it("deletes an Organization: DELETE /v1/organizations/<id>", async () => {
    const { fetch, sent } = fakeClerk(() =>
      Response.json({ object: "organization", id: "org_new", deleted: true }),
    );

    await clerkBackendApi({ secretKey: SECRET, fetch }).deleteOrganization("org_new");

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      url: "https://api.clerk.com/v1/organizations/org_new",
      method: "DELETE",
      body: undefined,
    });
    expect(sent[0]!.headers.get("authorization")).toBe(`Bearer ${SECRET}`);
  });

  it("reads a person's Discord tokens: GET .../oauth_access_tokens/oauth_discord?paginated=true, answering each token and its scopes", async () => {
    const { fetch, sent } = fakeClerk(() =>
      Response.json({
        data: [
          {
            object: "oauth_access_token",
            token: "tok_1",
            provider: "oauth_discord",
            scopes: ["guilds"],
          },
          { object: "oauth_access_token", token: "tok_2", provider: "oauth_discord" },
        ],
        total_count: 2,
      }),
    );

    const tokens = await clerkBackendApi({ secretKey: SECRET, fetch }).getUserOauthAccessToken(
      "user_1",
      "discord",
    );

    expect(tokens).toEqual({
      data: [
        { token: "tok_1", scopes: ["guilds"] },
        { token: "tok_2", scopes: undefined },
      ],
    });
    expect(sent[0]).toMatchObject({
      url: "https://api.clerk.com/v1/users/user_1/oauth_access_tokens/oauth_discord?paginated=true",
      method: "GET",
    });
  });

  it("puts each id in its path escaped, so an id can't name another path", async () => {
    const { fetch, sent } = fakeClerk(() => Response.json({ data: [] }));

    await clerkBackendApi({ secretKey: SECRET, fetch }).getUserOauthAccessToken(
      "user_1/../x?y",
      "discord",
    );

    expect(sent[0]!.url).toBe(
      "https://api.clerk.com/v1/users/user_1%2F..%2Fx%3Fy/oauth_access_tokens/oauth_discord?paginated=true",
    );
  });
});

describe("clerkBackendApi's refusals", () => {
  it("throws Clerk's refusal as the SDK does: a ClerkAPIResponseError with its status, error code and trace id", async () => {
    const { fetch } = fakeClerk(() =>
      Response.json(
        {
          errors: [
            { code: "form_param_format_invalid", message: "bad", long_message: "The name is bad" },
          ],
          clerk_trace_id: "trace_1",
        },
        { status: 422 },
      ),
    );

    const error = await clerkBackendApi({ secretKey: SECRET, fetch })
      .createOrganization({ name: "Acme", createdBy: "user_1" })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ClerkAPIResponseError);
    expect(error).toMatchObject({ status: 422, clerkTraceId: "trace_1" });
    expect((error as ClerkAPIResponseError).errors[0]?.code).toBe("form_param_format_invalid");
    expect(inspect(error, { depth: Infinity })).not.toContain(SECRET);
  });

  it("throws a ClerkAPIResponseError with no errors for a refusal whose body isn't Clerk's", async () => {
    const { fetch } = fakeClerk(() => new Response("<html>Bad gateway</html>", { status: 502 }));

    const error = await clerkBackendApi({ secretKey: SECRET, fetch })
      .getUserOauthAccessToken("user_1", "discord")
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ClerkAPIResponseError);
    expect(error).toMatchObject({ status: 502, errors: [] });
  });

  it.each([
    [
      "an Organization without an id",
      () =>
        clerkBackendApi({
          secretKey: SECRET,
          fetch: answering({ object: "organization" }),
        }).createOrganization({ name: "Acme", createdBy: "user_1" }),
    ],
    [
      "a token list that isn't one",
      () =>
        clerkBackendApi({
          secretKey: SECRET,
          fetch: answering({ data: [{ token: 7 }] }),
        }).getUserOauthAccessToken("user_1", "discord"),
    ],
  ])(
    "throws, and not as Clerk's refusal, for a 2xx answer outside its shape: %s",
    async (_, call) => {
      const error = await call().catch((e: unknown) => e);

      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(ClerkAPIResponseError);
      expect(inspect(error, { depth: Infinity })).not.toContain(SECRET);
    },
  );
});

/** A fetch answering every request 200 with `body`. */
function answering(body: unknown): Fetch {
  return fakeClerk(() => Response.json(body)).fetch;
}

describe("clerkBackendApi's signal (#908)", () => {
  it.each([
    [
      "createOrganization",
      (api: ReturnType<typeof clerkBackendApi>, signal: AbortSignal) =>
        api.createOrganization({ name: "Acme", createdBy: "user_1" }, signal),
    ],
    [
      "deleteOrganization",
      (api: ReturnType<typeof clerkBackendApi>, signal: AbortSignal) =>
        api.deleteOrganization("org_new", signal),
    ],
    [
      "getUserOauthAccessToken",
      (api: ReturnType<typeof clerkBackendApi>, signal: AbortSignal) =>
        api.getUserOauthAccessToken("user_1", "discord", signal),
    ],
  ])("%s: the caller's signal aborts the fetch, and the call rejects", async (_, call) => {
    const { fetch, sent } = fakeClerk(untilAborted);
    const caller = new AbortController();

    const pending = call(
      clerkBackendApi({ secretKey: SECRET, fetch, timeoutMs: 10_000 }),
      caller.signal,
    );
    caller.abort(new Error("the route answered"));

    await expect(pending).rejects.toThrow();
    expect(sent.map((s) => s.signal.aborted)).toEqual([true]);
  });

  it("aborts a call Clerk doesn't answer within its own timeout, with no signal of the caller's", async () => {
    const { fetch, sent } = fakeClerk(untilAborted);

    const error = await clerkBackendApi({ secretKey: SECRET, fetch, timeoutMs: 20 })
      .deleteOrganization("org_new")
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("timed out after 20 ms");
    expect(sent.map((s) => s.signal.aborted)).toEqual([true]);
  });
});
