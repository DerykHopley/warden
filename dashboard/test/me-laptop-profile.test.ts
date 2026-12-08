// Me's Laptop profile calls (Guard Local spec #562, story 4; #910): `fetchMyLaptopProfile` reads whether the person has
// one, and `claimPseudonym` reads the typed link's 409 `has_laptop_profile` as its own kind, so Me reads the page again.
// What Me shows for each is MeConnectStep.test.tsx's.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { claimPseudonym, fetchMyLaptopProfile } from "../src/me.ts";
import { callsTo, fetchMock, json, serve, TEAM_NOT_CREATED } from "./fake-api.ts";

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const getToken = async () => "session-token" as string | null;

const NO_TEAM = { error: "Choose a Team first", code: "no_team" };
/** The server's 409 for an Organization with no Team row (#899). */
const NOT_OPENED = TEAM_NOT_CREATED;

describe("fetchMyLaptopProfile", () => {
  it.each([true, false])("reads a 200 as whether the person has one (%s)", async (has) => {
    serve({ myLaptopProfile: () => json(200, { hasLaptopProfile: has }) });

    expect(await fetchMyLaptopProfile(getToken)).toEqual({
      kind: "laptop-profile",
      hasLaptopProfile: has,
    });
    expect(callsTo("/api/me/laptop-profile")).toHaveLength(1);
  });

  it.each<[string, number, unknown, string]>([
    ["a 403 as no Team", 403, NO_TEAM, "no-team"],
    ["a 409 as the Team not opened", 409, NOT_OPENED, "team-not-opened"],
    ["a 500 as not answering", 500, { error: "boom" }, "not-answering"],
    ["a 200 it can't read as not answering", 200, { hasLaptopProfile: "yes" }, "not-answering"],
  ])("reads %s", async (_, status, body, kind) => {
    serve({ myLaptopProfile: () => json(status, body) });
    expect(await fetchMyLaptopProfile(getToken)).toEqual({ kind });
  });
});

describe("claimPseudonym, for a person with a Laptop profile", () => {
  it("reads a 409 has_laptop_profile as its own kind, not a conflict", async () => {
    serve({
      claimPseudonym: () =>
        json(409, {
          error:
            "You have a Laptop profile, so your laptop links when you log in with Guard Local.",
          code: "has_laptop_profile",
        }),
    });

    expect(await claimPseudonym(getToken, "ada")).toEqual({ kind: "has-laptop-profile" });
  });
});
