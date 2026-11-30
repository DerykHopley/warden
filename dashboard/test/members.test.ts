// The members calls' invitation (spec #561, story 1): `sendInvitation` posts an InviteBody and reads each answer into
// the result the People page's invitation form shows. What the form shows for each is People.test.tsx's.
import type { InvitationBody } from "@warden/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sendInvitation } from "../src/members.ts";
import { callsTo, fetchMock, json, serve } from "./fake-api.ts";

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const getToken = async () => "session-token" as string | null;
const BODY = { emailAddress: "karen@example.com", role: "lead" } as const;
const INVITATION: InvitationBody = { id: "orginv_1", ...BODY };

describe("sendInvitation", () => {
  it("posts the InviteBody with the session token, and reads a 201 that parses as invited", async () => {
    serve({ invite: () => json(201, INVITATION) });

    expect(await sendInvitation(getToken, BODY)).toEqual({
      kind: "invited",
      invitation: INVITATION,
    });
    const [init] = callsTo("/api/team/invitations").map(([, i]) => i);
    expect(init).toMatchObject({
      method: "POST",
      headers: { Authorization: "Bearer session-token", "Content-Type": "application/json" },
    });
    expect(JSON.parse(String(init?.body))).toEqual(BODY);
  });

  it("reads a 400 as refused, in the server's words", async () => {
    serve({ invite: () => json(400, { error: "emailAddress: Invalid email address" }) });
    expect(await sendInvitation(getToken, BODY)).toEqual({
      kind: "refused",
      error: "emailAddress: Invalid email address",
    });
  });

  it("reads a 400 with no words as refused with none", async () => {
    serve({ invite: () => json(400, {}) });
    expect(await sendInvitation(getToken, BODY)).toEqual({ kind: "refused", error: null });
  });

  it.each<[string, number, string, string]>([
    ["a 403 as not an Admin", 403, "Your Role can't do this", "not-admin"],
    [
      "a 409 as already invited or in the Team",
      409,
      "That address is already invited, or already in the Team",
      "already",
    ],
    [
      "a 409 for a Team its Admin hasn't opened as the Team not opened",
      409,
      "Your Team's Admin must open Warden first",
      "team-not-opened",
    ],
    ["a 502 as Clerk unreachable", 502, "Clerk didn't send the invitation", "clerk-unreachable"],
  ])("reads %s", async (_, status, error, kind) => {
    serve({ invite: () => json(status, { error }) });
    expect(await sendInvitation(getToken, BODY)).toEqual({ kind });
  });

  it("reads a 429 as too many, with Retry-After's seconds when it's sent and null when it isn't", async () => {
    serve({ invite: () => json(429, { error: "limit" }, { "Retry-After": "120" }) });
    expect(await sendInvitation(getToken, BODY)).toEqual({
      kind: "too-many-attempts",
      retryAfter: 120,
    });

    serve({ invite: () => json(429, { error: "limit" }) });
    expect(await sendInvitation(getToken, BODY)).toEqual({
      kind: "too-many-attempts",
      retryAfter: null,
    });
  });

  it.each<[string, () => Response | Promise<Response>]>([
    ["a 201 whose body doesn't parse", () => json(201, { id: "orginv_1", role: "boss" })],
    ["a 500", () => json(500, { error: "boom" })],
    ["no answer", () => Promise.reject(new TypeError("Failed to fetch"))],
  ])("reads %s as not answering", async (_, answer) => {
    serve({ invite: answer });
    expect(await sendInvitation(getToken, BODY)).toEqual({ kind: "not-answering" });
  });

  it("reads a 401 as the session ended", async () => {
    serve({ invite: () => json(401, { error: "Not signed in" }) });
    expect(await sendInvitation(getToken, BODY)).toEqual({ kind: "session-ended" });
  });
});
