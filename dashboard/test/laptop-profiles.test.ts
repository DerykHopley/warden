// The Laptop profiles calls' answers (#818, #842): People shows who has each profile, so the read keeps the body's
// assignments beside its profiles, and Setup shows each profile's Standing acceptances; the read tells its two 403s
// apart by their code. Setting a Standing acceptance reads each answer into one kind. Setup's give asks only while the
// Admin holds none (#1247). What each refusal shows is
// LaptopProfilesSection.test.tsx's and People.test.tsx's.
import type {
  LaptopProfile,
  LaptopProfileAssignment,
  StandingAcceptance,
  StandingAcceptanceSetBody,
} from "@warden/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fetchLaptopProfiles,
  giveLaptopProfile,
  saveLaptopProfile,
  setStandingAcceptance,
} from "../src/laptop-profiles.ts";
import { authorizations, callsTo, fetchMock, json, meIn, serve, type Routes } from "./fake-api.ts";

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const getToken = async () => "session-token" as string | null;

const PROFILE: LaptopProfile = {
  id: "4f0c1a52-6f0e-4d8e-9f3a-0b6f2c9d1e11",
  name: "Kauri laptops",
  agents: ["claude-code"],
  mode: "flag",
  allowedOrgs: ["0b8f7c52-2d4e-4f6a-9b1c-3e5d7f9a1b2c"],
  langfuseHost: "https://cloud.langfuse.com",
};
const ASSIGNMENT: LaptopProfileAssignment = { userId: "user_b", laptopProfileId: PROFILE.id };
const ACCEPTANCE: StandingAcceptance = {
  id: "9c1e2f30-4a5b-4c6d-8e7f-0a1b2c3d4e5f",
  laptopProfileId: PROFILE.id,
  ruleId: "guard/device-login-outside-org",
  deviceKind: "company",
  reason: "Contractors sign in to the client's org",
  reviewAt: "2027-03-01T00:00:00.000Z",
  setBy: "user_1",
  setAt: "2026-12-02T09:00:00.000Z",
};
const SET_BODY: StandingAcceptanceSetBody = {
  ruleId: "guard/device-login-outside-org",
  deviceKind: "company",
  reason: "Contractors sign in to the client's org",
  reviewAt: "2027-03-01T00:00:00.000+00:00",
};
const SET_PATH = `/api/team/laptop-profiles/${PROFILE.id}/standing-acceptances`;

describe("fetchLaptopProfiles", () => {
  it("answers the body's assignments and Standing acceptances with its profiles", async () => {
    serve({
      laptopProfiles: () =>
        json(200, {
          profiles: [PROFILE],
          assignments: [ASSIGNMENT],
          standingAcceptances: [ACCEPTANCE],
        }),
    });
    expect(await fetchLaptopProfiles(getToken)).toEqual({
      kind: "profiles",
      profiles: [PROFILE],
      assignments: [ASSIGNMENT],
      standingAcceptances: [ACCEPTANCE],
    });
  });

  it("reads a 403 coded no_team as no Team, and any other 403 as not an Admin", async () => {
    serve({
      laptopProfiles: () => json(403, { error: "Choose a Team first", code: "no_team" }),
    });
    expect(await fetchLaptopProfiles(getToken)).toEqual({ kind: "no-team" });

    serve({ laptopProfiles: () => json(403, { error: "Your Role can't do this" }) });
    expect(await fetchLaptopProfiles(getToken)).toEqual({ kind: "not-admin" });
  });
});

describe("saveLaptopProfile", () => {
  // #1215: the form reads a 400 by field, so it's told apart from the coded 409s and the 503, which show as they come.
  it("answers a 400 as invalid, with the server's words", async () => {
    const words = "allowedOrgs: is empty; langfuseHost: isn't a URL";
    serve({ me: meIn("org_kauri", "admin"), saveLaptopProfile: () => json(400, { error: words }) });
    const result = await saveLaptopProfile(getToken, "org_kauri", null, {
      name: "Interns",
      agents: ["claude-code"],
      mode: "flag",
      allowedOrgs: [],
      langfuseHost: "not a url",
    });

    expect(result).toEqual({ kind: "invalid", words });
  });
});

describe("setStandingAcceptance", () => {
  const setIn = (routes: Routes) => {
    serve({ me: meIn("org_kauri", "admin"), ...routes });
    return setStandingAcceptance(getToken, "org_kauri", PROFILE.id, SET_BODY);
  };

  it("sends the body to the profile's route once /api/me confirms the Team, with that answer's token, and answers the stored row", async () => {
    let tokens = 0;
    serve({
      me: meIn("org_kauri", "admin"),
      setStandingAcceptance: () => json(201, ACCEPTANCE),
    });
    const result = await setStandingAcceptance(
      async () => `token-${++tokens}`,
      "org_kauri",
      PROFILE.id,
      SET_BODY,
    );

    expect(result).toEqual({ kind: "set", acceptance: ACCEPTANCE });
    const paths = fetchMock.mock.calls.map(([input]) => String(input));
    expect(paths).toEqual(["/api/me", SET_PATH]);
    expect(callsTo(SET_PATH)[0]?.[1]?.method).toBe("POST");
    expect(JSON.parse(String(callsTo(SET_PATH)[0]?.[1]?.body))).toEqual(SET_BODY);
    expect(authorizations(SET_PATH)).toEqual(authorizations("/api/me"));
  });

  it("sends nothing while /api/me names another Team", async () => {
    serve({ me: meIn("org_left", "admin"), setStandingAcceptance: () => json(201, ACCEPTANCE) });
    const result = await setStandingAcceptance(getToken, "org_kauri", PROFILE.id, SET_BODY);

    expect(result.kind).not.toBe("set");
    expect(callsTo(SET_PATH)).toEqual([]);
  });

  it.each([
    // #1232: the form reads a 400 by field, so it's told apart from every other refusal, which shows as it comes.
    [
      "a 400 as invalid, with the server's words",
      () => json(400, { error: "reviewAt: is over a year from now" }),
      { kind: "invalid", words: "reviewAt: is over a year from now" },
    ],
    [
      "a 500, in the server's words",
      () => json(500, { error: "Internal error" }),
      { kind: "refused", words: "Internal error" },
    ],
    ["a 403", () => json(403, { error: "Only an Admin can do this" }), { kind: "forbidden" }],
    [
      "a 404 for a profile no longer in the Team",
      () => json(404, { error: "No such Laptop profile in your Team" }),
      { kind: "gone" },
    ],
    ["a 401", () => json(401, {}), { kind: "session-ended" }],
    ["a 409", () => json(409, {}), { kind: "team-not-opened" }],
    [
      "a 429",
      () => json(429, {}, { "Retry-After": "30" }),
      { kind: "too-many-attempts", retryAfter: 30 },
    ],
    // Sent, so it may have been stored.
    ["no answer", () => Promise.reject(new TypeError("Failed to fetch")), { kind: "maybe-set" }],
    ["a 2xx whose body isn't a Standing acceptance", () => json(201, {}), { kind: "maybe-set" }],
  ] as const)("reads %s", async (_case, answer, expected) => {
    expect(await setIn({ setStandingAcceptance: answer })).toEqual(expected);
  });

  it("reads a Team check that gets no answer as not answering, with nothing sent", async () => {
    serve({ me: () => Promise.reject(new TypeError("Failed to fetch")) });
    expect(await setStandingAcceptance(getToken, "org_kauri", PROFILE.id, SET_BODY)).toEqual({
      kind: "not-answering",
    });
    expect(callsTo(SET_PATH)).toEqual([]);
  });
});

// Setup's "Use on my laptop" (#1222): only while the Admin holds none, so a stale tab never replaces one (#1247).
describe("giveLaptopProfile", () => {
  const GIVE_PATH = "/api/team/members/user_1/laptop-profile";

  it("asks for the profile only if the Admin holds none", async () => {
    const sent: unknown[] = [];
    serve({
      me: meIn("org_kauri", "admin"),
      assignLaptopProfile: (_userId, body) => (
        sent.push(body),
        new Response(null, { status: 204 })
      ),
    });

    expect(await giveLaptopProfile(getToken, "org_kauri", "user_1", PROFILE.id)).toEqual({
      kind: "given",
    });
    expect(callsTo(GIVE_PATH)[0]?.[1]?.method).toBe("PUT");
    expect(sent).toEqual([{ laptopProfileId: PROFILE.id, onlyIfNoneHeld: true }]);
  });

  it("reads a 409 coded profile_held as held", async () => {
    serve({
      me: meIn("org_kauri", "admin"),
      assignLaptopProfile: () =>
        json(409, { error: "This person already has a Laptop profile", code: "profile_held" }),
    });

    expect(await giveLaptopProfile(getToken, "org_kauri", "user_1", PROFILE.id)).toEqual({
      kind: "held",
    });
  });
});
