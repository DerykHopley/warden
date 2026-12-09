// `fetchMe` reads /api/me's answers into what the shell shows; the first-day and pseudonym calls read the Me page's
// (People spec #561, stories 5 to 7). What the shell and Me show for each is AppShell.test.tsx's and Me.test.tsx's.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  claimPseudonym,
  fetchFirstDay,
  fetchMe,
  fetchPseudonymLink,
  setFirstDayDismissed,
} from "../src/me.ts";
import { callsTo, fetchMock, json, serve } from "./fake-api.ts";

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const getToken = async () => "session-token" as string | null;

describe("fetchMe", () => {
  it("reads a 503 as Clerk unreachable, not as Warden's server not answering (#612)", async () => {
    serve({ me: () => json(503, { error: "Clerk couldn't be reached; try again" }) });
    expect(await fetchMe(getToken)).toEqual({ kind: "clerk-unreachable" });
  });

  it("reads a 500 as not answering", async () => {
    serve({ me: () => json(500, { error: "boom" }) });
    expect(await fetchMe(getToken)).toEqual({ kind: "not-answering" });
  });
});

const NO_TEAM = { error: "Choose a Team first", code: "no_team" };
const NOT_OPENED = {
  error: "This Team wasn't created on Warden: create your own Team, or ask for an Invitation",
  code: "team_not_opened",
};
const LINK = {
  pseudonym: "ab12cd34".repeat(8),
  linkedAt: "2026-11-30T09:00:00.000Z",
  verified: false,
};
describe("fetchFirstDay", () => {
  it.each<[string, number, object, string]>([
    ["a 403 as no Team", 403, NO_TEAM, "no-team"],
    ["a 409 as the Team not opened", 409, NOT_OPENED, "team-not-opened"],
    ["a body that doesn't parse as not answering", 200, { dismissed: "no" }, "not-answering"],
  ])("reads %s", async (_, status, body, kind) => {
    serve({ firstDay: () => json(status, body) });
    expect(await fetchFirstDay(getToken)).toEqual({ kind });
  });
});

describe("setFirstDayDismissed", () => {
  it.each<[string, number, object, string]>([
    ["a 403 as no Team", 403, NO_TEAM, "no-team"],
    ["a 409 as the Team not opened", 409, NOT_OPENED, "team-not-opened"],
  ])("reads %s", async (_, status, body, kind) => {
    serve({ setFirstDay: () => json(status, body) });
    expect(await setFirstDayDismissed(getToken, false)).toEqual({ kind });
  });
});

describe("fetchPseudonymLink", () => {
  it.each<[string, number, object, string]>([
    ["a 403 as no Team", 403, NO_TEAM, "no-team"],
    ["a 409 as the Team not opened", 409, NOT_OPENED, "team-not-opened"],
    ["a 500 as not answering", 500, { error: "boom" }, "not-answering"],
  ])("reads %s", async (_, status, body, kind) => {
    serve({ pseudonymLink: () => json(status, body) });
    expect(await fetchPseudonymLink(getToken)).toEqual({ kind });
  });
});

describe("claimPseudonym", () => {
  it.each([201, 200])("puts { userName } as typed, and reads a %i as linked", async (status) => {
    serve({ claimPseudonym: () => json(status, LINK) });

    expect(await claimPseudonym(getToken, " ada ")).toEqual({ kind: "linked", link: LINK });
    const [init] = callsTo("/api/me/pseudonym").map(([, i]) => i);
    expect(init).toMatchObject({ method: "PUT" });
    expect(JSON.parse(String(init?.body))).toEqual({ userName: " ada " });
  });

  it.each<[string, number, object, string]>([
    ["a 403 as no Team", 403, NO_TEAM, "no-team"],
    ["a 409 team_not_opened as the Team not opened", 409, NOT_OPENED, "team-not-opened"],
  ])("reads %s", async (_, status, body, kind) => {
    serve({ claimPseudonym: () => json(status, body) });
    expect(await claimPseudonym(getToken, "ada")).toEqual({ kind });
  });
});
