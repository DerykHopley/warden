import { describe, expect, it } from "vitest";
import {
  ConflictBody,
  CreateTeamBody,
  FirstDayBody,
  FirstDayChangeBody,
  LinkedPerson,
  MeBody,
  PendingClaim,
  PseudonymClaimBody,
  PseudonymLinkBody,
  PseudonymLinksBody,
  RoleChangeBody,
  TeamCreationRefusalBody,
  TeamMember,
} from "../src/index.ts";
import { expectRefused } from "./refused.ts";

const member = { userId: "user_a", role: "lead", joinedAt: "2026-11-24T10:00:00.000Z" };

describe("TeamMember", () => {
  it("accepts the kept Admin who has left the Team, marked left, and refuses left as anything but true (it's left out for everyone else)", () => {
    const kept = { ...member, role: "admin", left: true };
    expect(TeamMember.parse(kept)).toEqual(kept);
    expectRefused(TeamMember, { ...member, left: false }, "left");
  });
});

describe("RoleChangeBody", () => {
  // PUT /api/team/members/:userId/role's own test keeps only its not-JSON row, so these are the rule's one test.
  it.each([
    ["a Role outside the three", { role: "owner" }],
    ["no Role", {}],
  ])("refuses %s", (_name, body) => {
    expectRefused(RoleChangeBody, body, "role");
  });
});

describe("ConflictBody", () => {
  // The other codes fail tsc when dropped from the list: the server sends each, or the dashboard compares against it.
  // These would too, but #610's Check names already_linked and pseudonym_taken, and the last two came after the
  // test audit's list, which this cut follows.
  it.each(["already_linked", "pseudonym_taken", "has_laptop_profile", "name_taken"])(
    "accepts the code %s",
    (code) => {
      const body = { error: "words", code };
      expect(ConflictBody.parse(body)).toEqual(body);
    },
  );
});

describe("PseudonymClaimBody", () => {
  it("accepts a laptop user name, kept as it is (the server reads it as the hook reads its header)", () => {
    expect(PseudonymClaimBody.parse({ userName: " alice " })).toEqual({ userName: " alice " });
  });

  // PUT /api/me/pseudonym's own test has no row for it, so this is the rule's one test.
  it("refuses a userName that isn't a string", () => {
    expectRefused(PseudonymClaimBody, { userName: 7 }, "userName");
  });
});

const link = { pseudonym: "a".repeat(64), linkedAt: "2026-11-30T10:00:00.000Z", verified: false };

describe("PseudonymLinkBody", () => {
  it("accepts a verified link (made at login, Guard Local spec #562, story 7)", () => {
    const verified = { ...link, verified: true };
    expect(PseudonymLinkBody.parse(verified)).toEqual(verified);
  });

  it.each([
    ["no verified", undefined],
    ["a verified that isn't a boolean", "yes"],
  ])("refuses a link with %s", (_name, verified) => {
    expectRefused(PseudonymLinkBody, { ...link, verified }, "verified");
  });

  it.each([
    ["upper-case hex", "A".repeat(64)],
    ["too short", "a".repeat(63)],
    ["not hex", "g".repeat(64)],
  ])("refuses a pseudonym that's %s", (_name, pseudonym) => {
    expectRefused(PseudonymLinkBody, { ...link, pseudonym }, "pseudonym");
  });
});

describe("PseudonymLinksBody (People spec #561, story 9; Guard Local spec #562, story 7)", () => {
  const linked = { userId: "user_a", linkedAt: "2026-11-30T10:00:00.000Z", verified: true };
  const claim = { userId: "user_b", claimedAt: "2026-12-01T10:00:00.000Z", heldBy: "user_a" };

  it("accepts links marked verified or not, and the pending claims, held by someone or nobody", () => {
    const body = {
      links: [linked, { ...linked, userId: "user_c", verified: false }],
      claims: [claim, { ...claim, userId: "user_d", heldBy: null }],
    };
    expect(PseudonymLinksBody.parse(body)).toEqual(body);
  });

  it("refuses an entry that carries the pseudonym", () => {
    expectRefused(
      PseudonymLinksBody,
      { links: [{ ...linked, pseudonym: "a".repeat(64) }], claims: [] },
      "pseudonym",
    );
  });

  it("refuses a pending claim that carries the pseudonym", () => {
    expectRefused(
      PseudonymLinksBody,
      { links: [], claims: [{ ...claim, pseudonym: "a".repeat(64) }] },
      "pseudonym",
    );
    expectRefused(PendingClaim, { ...claim, pseudonym: "a".repeat(64) }, "pseudonym");
  });

  it.each([
    ["no verified", { ...linked, verified: undefined }, "verified"],
    ["a verified that isn't a boolean", { ...linked, verified: "yes" }, "verified"],
  ])("refuses a link with %s", (_name, entry, field) => {
    expectRefused(LinkedPerson, entry, field);
  });

  it.each([
    ["no claimedAt", { ...claim, claimedAt: undefined }, "claimedAt"],
    ["a claimedAt that isn't a timestamp", { ...claim, claimedAt: "yesterday" }, "claimedAt"],
    ["no heldBy (null names nobody)", { ...claim, heldBy: undefined }, "heldBy"],
    ["an empty heldBy", { ...claim, heldBy: "" }, "heldBy"],
    ["an empty userId", { ...claim, userId: "" }, "userId"],
  ])("refuses a pending claim with %s", (_name, entry, field) => {
    expectRefused(PendingClaim, entry, field);
  });

  it("refuses a body with no claims", () => {
    expectRefused(PseudonymLinksBody, { links: [linked] }, "claims");
  });
});

describe("MeBody (#945)", () => {
  // An answer without firstDayShown would read as never shown, so the first day would greet the person again.
  it("refuses no firstDayShown", () => {
    const me = {
      userId: "user_a",
      team: "org_a",
      role: "member",
      level: "quick",
      firstVisit: false,
    };
    expectRefused(MeBody, me, "firstDayShown");
  });
});

describe("FirstDayBody and FirstDayChangeBody (People spec #561, stories 6 and 7)", () => {
  it("accepts whether the section is dismissed, with the Team's Privacy tier", () => {
    const body = { dismissed: false, privacyTier: "details" };
    expect(FirstDayBody.parse(body)).toEqual(body);
    // An answer from before the place went (spec #1275) still reads: the key it no longer has is dropped.
    expect(FirstDayBody.parse({ ...body, place: null })).toEqual(body);
  });

  // PUT /api/me/first-day's own test keeps only its not-JSON row, so these are the rule's one test.
  it.each([
    ["no dismissed", {}],
    ["a dismissed that isn't a boolean", { dismissed: "yes" }],
  ])("refuses a change with %s", (_name, body) => {
    expectRefused(FirstDayChangeBody, body, "dismissed");
  });

  // #1533: the person's own two facts are only ever set, so each takes true alone.
  it.each([
    ["findingsSeen", { findingsSeen: true }],
    ["inviteSkipped", { inviteSkipped: true }],
    ["dismissed with findingsSeen", { dismissed: true, findingsSeen: true }],
  ])("accepts %s", (_name, body) => {
    expect(FirstDayChangeBody.parse(body)).toEqual(body);
  });

  it.each([
    ["findingsSeen", false],
    ["findingsSeen", "yes"],
    ["inviteSkipped", false],
    ["inviteSkipped", 1],
  ])("refuses %s as %j", (field, value) => {
    expectRefused(FirstDayChangeBody, { [field]: value }, field);
  });
});

describe("CreateTeamBody (spec #845)", () => {
  it("trims the name", () => {
    expect(CreateTeamBody.parse({ name: "  Acme  " })).toEqual({ name: "Acme" });
  });

  // The one test of the 64 limit's accept side: the server's test and the 65-character row below refuse past it.
  it("accepts a name of 64 characters", () => {
    const name = "a".repeat(64);
    expect(CreateTeamBody.parse({ name })).toEqual({ name });
  });

  // The joiners real names use (#855, bug 2): emoji sequences and Persian words hold them.
  it.each([
    [
      "a zero-width joiner (U+200D) in an emoji",
      "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467} Family",
    ],
    ["a zero-width non-joiner (U+200C) in Persian", "می\u{200C}خواهم"],
    // A variation selector (U+FE0F, a mark, not a format character) before the joiner, as the rainbow flag has it.
    ["a zero-width joiner after a variation selector", "\u{1F3F3}\u{FE0F}\u{200D}\u{1F308} Pride"],
  ])("accepts a name with %s unchanged", (_name, name) => {
    expect(CreateTeamBody.parse({ name })).toEqual({ name });
  });

  it.each([
    ["a spaces-only name", { name: "   " }],
    ["a 65-character name", { name: "a".repeat(65) }],
    ["a name with a newline", { name: "Acme\nTeam" }],
    ["a name with a tab", { name: "Acme\tTeam" }],
    ["a name with a right-to-left override (U+202E)", { name: "Acme‮maet" }],
    ["a name with a zero-width space (U+200B)", { name: "Acme\u{200B}Team" }],
    ["a name with a left-to-right isolate (U+2066)", { name: "Acme\u{2066}Team" }],
    ["a name with a word joiner (U+2060)", { name: "Acme\u{2060}Team" }],
    ["a name with a byte order mark (U+FEFF)", { name: "Acme\u{FEFF}Team" }],
    ["a name with a tag character (U+E0041)", { name: "Acme\u{E0041}Team" }],
    // A joiner only between two visible characters (#855 review): alone, it makes a Team with no name to see.
    ["a name of one zero-width non-joiner (U+200C)", { name: "\u{200C}" }],
    ["a name of two zero-width joiners (U+200D)", { name: "\u{200D}\u{200D}" }],
    ["a name with a leading joiner", { name: "\u{200D}Acme" }],
    ["a name with a trailing joiner", { name: "Acme\u{200C}" }],
    ["a name with two joiners in a row", { name: "Ac\u{200D}\u{200D}me" }],
    ["a name with a joiner beside a space", { name: "Acme \u{200D}Team" }],
    ["a name with a joiner beside a format character", { name: "Acme\u{200D}\u{2060}Team" }],
  ])("refuses %s", (_name, body) => {
    expectRefused(CreateTeamBody, body, "name");
  });
});

describe("TeamCreationRefusalBody (spec #845)", () => {
  it("refuses a reason on another code", () => {
    const body = { error: "words", code: "discord_unreachable", reason: "not_in_discord_server" };
    expect(TeamCreationRefusalBody.safeParse(body).success).toBe(false);
  });

  it("refuses team_creation_refused with no reason", () => {
    const body = { error: "words", code: "team_creation_refused" };
    expectRefused(TeamCreationRefusalBody, body, "reason");
  });
});
