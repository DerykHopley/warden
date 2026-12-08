// The page a person lands on at `/` (`landingPage`): a first visit opens Me, anyone whose first day shows lands on Me
// (#952, spec #1275 story 5), and otherwise their Role picks the page. How the shell follows it is AppShell.test.tsx's.
import type { Role } from "@warden/contracts";
import { describe, expect, it } from "vitest";
import { adminFirstDayShows, firstDayShows, landingPage } from "../src/landing.ts";

describe("landingPage", () => {
  it.each<[string, Role, boolean, boolean, string]>([
    // An Admin's first day on Me (#945): Me while it shows, Overview once hidden.
    ["a returning Admin whose first day shows", "admin", false, true, "/me"],
    ["a returning Admin who hid their first day", "admin", false, false, "/overview"],
    // Every Role's first day on Me (spec #1275, story 5): Me while it shows, their Role's page once hidden.
    ["a returning Lead whose first day shows", "lead", false, true, "/me"],
    ["a returning Lead who hid their first day", "lead", false, false, "/overview"],
    ["a returning Member whose first day shows", "member", false, true, "/me"],
    ["a returning Member who hid their first day", "member", false, false, "/findings"],
    // A first visit opens Me, for every Role.
    ["an Admin's first visit", "admin", true, true, "/me"],
    ["a Lead's first visit", "lead", true, true, "/me"],
    ["a Member's first visit", "member", true, false, "/me"],
  ])(
    "%s: landingPage(%s, firstVisit %s, firstDayShown %s) is %s",
    (_who, role, firstVisit, firstDayShown, page) => {
      expect(landingPage({ role, firstVisit, firstDayShown })).toBe(page);
    },
  );
});

describe("adminFirstDayShows", () => {
  it.each<[Role | null, boolean, boolean]>([
    ["admin", true, true],
    ["admin", false, false],
    ["lead", true, false],
    ["member", true, false],
    // No Team, so no Role: /api/me says false then, but the rule doesn't lean on it.
    [null, true, false],
  ])("role %s, firstDayShown %s: %s", (role, firstDayShown, shows) => {
    expect(adminFirstDayShows({ role, firstDayShown })).toBe(shows);
  });
});

// Every Role's first day is a path on Me (#1378), so the shell reads the first-day start for anyone whose first day shows.
describe("firstDayShows", () => {
  it.each<[Role | null, boolean, boolean]>([
    ["admin", true, true],
    ["admin", false, false],
    ["lead", true, true],
    ["lead", false, false],
    ["member", true, true],
    ["member", false, false],
    // No Team, so no Role: /api/me says false then, but the rule doesn't lean on it.
    [null, true, false],
  ])("role %s, firstDayShown %s: %s", (role, firstDayShown, shows) => {
    expect(firstDayShows({ role, firstDayShown })).toBe(shows);
  });
});
