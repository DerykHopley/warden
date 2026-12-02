// The Laptop profiles read's answer (#818): People shows who has each profile, so the read keeps the body's assignments
// beside its profiles, and tells its two 403s apart by their code. What each refusal shows is
// LaptopProfilesSection.test.tsx's and People.test.tsx's.
import type { LaptopProfile, LaptopProfileAssignment } from "@warden/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchLaptopProfiles } from "../src/laptop-profiles.ts";
import { fetchMock, json, serve } from "./fake-api.ts";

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

describe("fetchLaptopProfiles", () => {
  it("answers the body's assignments with its profiles", async () => {
    serve({
      laptopProfiles: () =>
        json(200, { profiles: [PROFILE], assignments: [ASSIGNMENT], standingAcceptances: [] }),
    });
    expect(await fetchLaptopProfiles(getToken)).toEqual({
      kind: "profiles",
      profiles: [PROFILE],
      assignments: [ASSIGNMENT],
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
