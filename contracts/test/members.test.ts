import { describe, expect, it } from "vitest";
import {
  ConflictBody,
  CreatedTeamBody,
  CreateTeamBody,
  FirstDayBody,
  FirstDayChangeBody,
  InvitationsBody,
  LinkedPerson,
  MeBody,
  MembersBody,
  NoTeamBody,
  PendingClaim,
  PendingInvitation,
  PseudonymClaimBody,
  PseudonymLinkBody,
  PseudonymLinksBody,
  PseudonymLinkStatusBody,
  RoleChangeBody,
  TeamCreationRefusalBody,
  TeamMember,
} from "../src/index.ts";
import { expectRefused } from "./refused.ts";

const member = { userId: "user_a", role: "lead", joinedAt: "2026-11-24T10:00:00.000Z" };

describe("MembersBody", () => {
  it("accepts a Team's members", () => {
    expect(MembersBody.parse({ members: [member] })).toEqual({ members: [member] });
  });

  it("accepts the people in the Clerk Organization who haven't opened Warden yet, by user id (#634)", () => {
    const body = { members: [member], notOpened: [{ userId: "user_b" }] };
    expect(MembersBody.parse(body)).toEqual(body);
  });

  it("refuses a person not opened yet with an empty user id", () => {
    expectRefused(MembersBody, { members: [member], notOpened: [{ userId: "" }] }, "userId");
  });

  it("refuses a Role outside the three", () => {
    expectRefused(MembersBody, { members: [{ ...member, role: "owner" }] }, "role");
  });

  it("refuses a joinedAt that isn't a timestamp", () => {
    expectRefused(TeamMember, { ...member, joinedAt: "yesterday" }, "joinedAt");
  });

  it("accepts the kept Admin who has left the Team, marked left", () => {
    const kept = { ...member, role: "admin", left: true };
    expect(TeamMember.parse(kept)).toEqual(kept);
  });

  it("refuses left as anything but true (it's left out for everyone else)", () => {
    expectRefused(TeamMember, { ...member, left: false }, "left");
  });
});

describe("RoleChangeBody", () => {
  it("accepts each of the three Roles", () => {
    for (const role of ["member", "lead", "admin"]) {
      expect(RoleChangeBody.parse({ role })).toEqual({ role });
    }
  });

  it.each([
    ["a Role outside the three", { role: "owner" }],
    ["no Role", {}],
  ])("refuses %s", (_name, body) => {
    expectRefused(RoleChangeBody, body, "role");
  });
});

const pending = {
  id: "orginv_1",
  emailAddress: "karen@ivy.test",
  role: "lead",
  invitedAt: "2026-11-24T10:00:00.000Z",
};

describe("InvitationsBody", () => {
  it("accepts a Team's pending invitations", () => {
    expect(InvitationsBody.parse({ invitations: [pending] })).toEqual({ invitations: [pending] });
  });

  it("refuses an invitedAt that isn't a timestamp", () => {
    expectRefused(PendingInvitation, { ...pending, invitedAt: "yesterday" }, "invitedAt");
  });

  it("refuses a Role outside the three", () => {
    expectRefused(PendingInvitation, { ...pending, role: "owner" }, "role");
  });
});

describe("ConflictBody", () => {
  it.each([
    "team_not_opened",
    "last_admin",
    "already_invited",
    "already_member",
    "already_linked",
    "pseudonym_taken",
    "has_laptop_profile",
    "name_taken",
  ])("accepts the code %s", (code) => {
    const body = { error: "words", code };
    expect(ConflictBody.parse(body)).toEqual(body);
  });

  it("refuses a code outside the list", () => {
    expectRefused(ConflictBody, { error: "words", code: "conflict" }, "code");
  });
});

describe("PseudonymClaimBody", () => {
  it("accepts a laptop user name, kept as it is (the server reads it as the hook reads its header)", () => {
    expect(PseudonymClaimBody.parse({ userName: " alice " })).toEqual({ userName: " alice " });
  });

  it.each([
    ["no userName", {}],
    ["a userName that isn't a string", { userName: 7 }],
  ])("refuses %s", (_name, body) => {
    expectRefused(PseudonymClaimBody, body, "userName");
  });
});

const link = { pseudonym: "a".repeat(64), linkedAt: "2026-11-30T10:00:00.000Z", verified: false };

describe("PseudonymLinkBody and PseudonymLinkStatusBody", () => {
  it("accepts a link, and a status with a link or none", () => {
    expect(PseudonymLinkBody.parse(link)).toEqual(link);
    expect(PseudonymLinkStatusBody.parse({ link })).toEqual({ link });
    expect(PseudonymLinkStatusBody.parse({ link: null })).toEqual({ link: null });
  });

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

  it("refuses a linkedAt that isn't a timestamp", () => {
    expectRefused(PseudonymLinkBody, { ...link, linkedAt: "yesterday" }, "linkedAt");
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

describe("MeBody.firstVisit (People spec #561, story 6)", () => {
  const me = {
    userId: "user_a",
    team: "org_a",
    role: "member",
    level: "quick",
    firstDayShown: true,
  };

  it.each([true, false])("accepts firstVisit %s", (firstVisit) => {
    expect(MeBody.parse({ ...me, firstVisit })).toEqual({ ...me, firstVisit });
  });

  it.each([
    ["no firstVisit", undefined],
    ["a firstVisit that isn't a boolean", "yes"],
  ])("refuses %s", (_name, firstVisit) => {
    expectRefused(MeBody, { ...me, firstVisit }, "firstVisit");
  });

  it("refuses no firstDayShown (#945)", () => {
    expectRefused(MeBody, { ...me, firstVisit: false, firstDayShown: undefined }, "firstDayShown");
  });
});

describe("FirstDayBody and FirstDayChangeBody (People spec #561, stories 6 and 7)", () => {
  it("accepts whether the section is dismissed, with the Team's Privacy tier", () => {
    const body = { dismissed: false, privacyTier: "details" };
    expect(FirstDayBody.parse(body)).toEqual(body);
    // An answer from before the place went (spec #1275) still reads: the key it no longer has is dropped.
    expect(FirstDayBody.parse({ ...body, place: null })).toEqual(body);
  });

  it("refuses a Privacy tier outside the three", () => {
    expectRefused(FirstDayBody, { dismissed: false, privacyTier: "everything" }, "privacyTier");
  });

  it.each([true, false])("accepts a change to dismissed %s", (dismissed) => {
    expect(FirstDayChangeBody.parse({ dismissed })).toEqual({ dismissed });
  });

  it.each([
    ["no dismissed", {}],
    ["a dismissed that isn't a boolean", { dismissed: "yes" }],
  ])("refuses a change with %s", (_name, body) => {
    expectRefused(FirstDayChangeBody, body, "dismissed");
  });
});

describe("NoTeamBody", () => {
  it("accepts the no_team code", () => {
    const body = { error: "Choose a Team first", code: "no_team" };
    expect(NoTeamBody.parse(body)).toEqual(body);
  });

  it("refuses another code", () => {
    expectRefused(NoTeamBody, { error: "words", code: "role_too_low" }, "code");
  });
});

describe("CreateTeamBody (spec #845)", () => {
  it("trims the name", () => {
    expect(CreateTeamBody.parse({ name: "  Acme  " })).toEqual({ name: "Acme" });
  });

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
    ["no name", {}],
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

describe("CreatedTeamBody (spec #845)", () => {
  it("accepts the Team (its Clerk Organization id) and its name", () => {
    const body = { team: "org_1", name: "Acme" };
    expect(CreatedTeamBody.parse(body)).toEqual(body);
  });
});

describe("TeamCreationRefusalBody (spec #845)", () => {
  it.each(["not_on_team_creators_list", "not_in_discord_server", "not_signed_in_with_discord"])(
    "accepts team_creation_refused with the reason %s",
    (reason) => {
      const body = { error: "words", code: "team_creation_refused", reason };
      expect(TeamCreationRefusalBody.parse(body)).toEqual(body);
    },
  );

  it.each(["discord_sign_in_again", "discord_unreachable", "clerk_unreachable"])(
    "accepts %s with no reason",
    (code) => {
      const body = { error: "words", code };
      expect(TeamCreationRefusalBody.parse(body)).toEqual(body);
    },
  );

  it("accepts session_task_pending with no reason (#939)", () => {
    const body = { error: "words", code: "session_task_pending" };
    expect(TeamCreationRefusalBody.parse(body)).toEqual(body);
  });

  it("refuses a reason on another code", () => {
    const body = { error: "words", code: "discord_unreachable", reason: "not_in_discord_server" };
    expect(TeamCreationRefusalBody.safeParse(body).success).toBe(false);
  });

  it.each([
    ["no reason", undefined],
    ["a reason outside the three", "banned"],
  ])("refuses team_creation_refused with %s", (_name, reason) => {
    const body = { error: "words", code: "team_creation_refused", reason };
    expectRefused(TeamCreationRefusalBody, body, "reason");
  });
});
