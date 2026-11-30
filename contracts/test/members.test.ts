import { describe, expect, it } from "vitest";
import {
  ConflictBody,
  InvitationsBody,
  MembersBody,
  NoTeamBody,
  PendingInvitation,
  RoleChangeBody,
  TeamMember,
} from "../src/index.ts";
import { expectRefused } from "./refused.ts";

const member = { userId: "user_a", role: "lead", joinedAt: "2026-11-24T10:00:00.000Z" };

describe("MembersBody", () => {
  it("accepts a Team's members", () => {
    expect(MembersBody.parse({ members: [member] })).toEqual({ members: [member] });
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
  it.each(["team_not_opened", "last_admin", "already_invited"])("accepts the code %s", (code) => {
    const body = { error: "words", code };
    expect(ConflictBody.parse(body)).toEqual(body);
  });

  it("refuses a code outside the three", () => {
    expectRefused(ConflictBody, { error: "words", code: "conflict" }, "code");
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
