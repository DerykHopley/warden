// `fetchMe` reads /api/me's answers into what the shell shows; the first-day and pseudonym calls read the Me page's
// (People spec #561, stories 5 to 7). What the shell and Me show for each is AppShell.test.tsx's and Me.test.tsx's.
import type { FirstDayPlace } from "@warden/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  claimPseudonym,
  fetchFirstDay,
  fetchMe,
  fetchPseudonymLink,
  saveFirstDayPlace,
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
const INVITE: FirstDayPlace = {
  at: { at: "invite" },
  asked: ["guard", "patch", "vouch"],
  started: [],
};

describe("fetchFirstDay", () => {
  it("reads a 200 as the first day: hidden or not, and the Team's Privacy tier", async () => {
    serve({
      firstDay: () => json(200, { dismissed: false, privacyTier: "details", place: INVITE }),
    });
    expect(await fetchFirstDay(getToken)).toEqual({
      kind: "first-day",
      dismissed: false,
      privacyTier: "details",
      place: INVITE,
    });
  });

  it.each<[string, number, object, string]>([
    ["a 403 as no Team", 403, NO_TEAM, "no-team"],
    ["a 409 as the Team not opened", 409, NOT_OPENED, "team-not-opened"],
    ["a 500 as not answering", 500, { error: "boom" }, "not-answering"],
    ["a body that doesn't parse as not answering", 200, { dismissed: "no" }, "not-answering"],
  ])("reads %s", async (_, status, body, kind) => {
    serve({ firstDay: () => json(status, body) });
    expect(await fetchFirstDay(getToken)).toEqual({ kind });
  });
});

describe("setFirstDayDismissed", () => {
  it("puts { dismissed } with the session token, and reads the answer as saved", async () => {
    serve({
      setFirstDay: () => json(200, { dismissed: true, privacyTier: "metadata", place: null }),
    });

    expect(await setFirstDayDismissed(getToken, true)).toEqual({
      kind: "saved",
      dismissed: true,
      privacyTier: "metadata",
      place: null,
    });
    const [init] = callsTo("/api/me/first-day").map(([, i]) => i);
    expect(init).toMatchObject({
      method: "PUT",
      headers: { Authorization: "Bearer session-token", "Content-Type": "application/json" },
    });
    expect(JSON.parse(String(init?.body))).toEqual({ dismissed: true });
  });

  it.each<[string, number, object, string]>([
    ["a 403 as no Team", 403, NO_TEAM, "no-team"],
    ["a 409 as the Team not opened", 409, NOT_OPENED, "team-not-opened"],
    ["a 500 as not answering", 500, { error: "boom" }, "not-answering"],
  ])("reads %s", async (_, status, body, kind) => {
    serve({ setFirstDay: () => json(status, body) });
    expect(await setFirstDayDismissed(getToken, false)).toEqual({ kind });
  });
});

describe("saveFirstDayPlace (#945)", () => {
  it("puts { place } with the session token, and reads the answer as saved", async () => {
    serve({ saveFirstDayPlace: (body) => json(200, body) });

    expect(await saveFirstDayPlace(getToken, INVITE)).toEqual({ kind: "saved", place: INVITE });
    const [init] = callsTo("/api/me/first-day/place").map(([, i]) => i);
    expect(init).toMatchObject({
      method: "PUT",
      headers: { Authorization: "Bearer session-token", "Content-Type": "application/json" },
    });
    expect(JSON.parse(String(init?.body))).toEqual({ place: INVITE });
  });

  it.each<[string, number, object, string]>([
    ["a 403 as no Team", 403, NO_TEAM, "no-team"],
    ["a 409 as the Team not opened", 409, NOT_OPENED, "team-not-opened"],
    ["a 500 as not answering", 500, { error: "boom" }, "not-answering"],
  ])("reads %s", async (_, status, body, kind) => {
    serve({ saveFirstDayPlace: () => json(status, body) });
    expect(await saveFirstDayPlace(getToken, INVITE)).toEqual({ kind });
  });
});

describe("fetchPseudonymLink", () => {
  it.each([LINK, null])("reads a 200 as the person's link (%o)", async (link) => {
    serve({ pseudonymLink: () => json(200, { link }) });
    expect(await fetchPseudonymLink(getToken)).toEqual({ kind: "link", link });
  });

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

  it.each([
    { error: "You've already linked another user name", code: "already_linked" },
    { error: "Someone else in your Team has linked that user name", code: "pseudonym_taken" },
  ])("reads a 409 $code as a conflict, in the server's words", async (body) => {
    serve({ claimPseudonym: () => json(409, body) });
    expect(await claimPseudonym(getToken, "ada")).toEqual({ kind: "conflict", error: body.error });
  });

  it.each<[string, number, object, string]>([
    [
      "a 400 as refused",
      400,
      { error: "Send JSON with your laptop's user name as userName" },
      "refused",
    ],
    [
      "a 400 user_name_is_path as a path",
      400,
      { error: "Send only your user name", code: "user_name_is_path" },
      "user-name-is-path",
    ],
    [
      "a 400 user_name_is_shell as shell text",
      400,
      { error: "Send the user name your shell prints", code: "user_name_is_shell" },
      "user-name-is-shell",
    ],
    ["a 503 as linking not set up", 503, { error: "Linking isn't set up here" }, "not-set-up"],
    ["a 403 as no Team", 403, NO_TEAM, "no-team"],
    ["a 409 team_not_opened as the Team not opened", 409, NOT_OPENED, "team-not-opened"],
    ["a 500 as not answering", 500, { error: "boom" }, "not-answering"],
  ])("reads %s", async (_, status, body, kind) => {
    serve({ claimPseudonym: () => json(status, body) });
    expect(await claimPseudonym(getToken, "ada")).toEqual({ kind });
  });
});
