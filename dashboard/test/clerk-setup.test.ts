// @vitest-environment node
// Clerk's screens speak Warden's words: a Team, never an "organization" (GLOSSARY.md).
import { describe, expect, it } from "vitest";
import { localization } from "../src/clerk-setup.ts";

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (value && typeof value === "object") return Object.values(value).flatMap(strings);
  return [];
}

describe("Clerk localization", () => {
  it("names the switcher's create and manage actions for a Team", () => {
    expect(localization.organizationSwitcher.action__createOrganization).toBe("Create Team");
    expect(localization.createOrganization.title).toBe("Create Team");
    expect(localization.organizationProfile.navbar.title).toBe("Team");
  });

  // A new invitee's sign-up can end on Clerk's choose-organization task, inside Warden's sign-in (#636).
  it("names the choose-organization task's screens for a Team", () => {
    const task = localization.taskChooseOrganization;
    expect(task.chooseOrganization.title).toBe("Choose a Team");
    expect(task.chooseOrganization.subtitle).toBe("Join an existing Team or create a new one");
    expect(task.chooseOrganization.action__createOrganization).toBe("Create new Team");
    expect(task.createOrganization.title).toBe("Set up your Team");
    expect(task.createOrganization.subtitle).toBe("Enter your Team's details to continue");
    expect(strings(task).filter((s) => /organi[sz]ation/i.test(s.replace(/{{\w+}}/g, "")))).toEqual(
      [],
    );
  });

  it("never says organization, outside Clerk's own {{placeholders}}", () => {
    const all = strings(localization).map((s) => s.replace(/{{\w+}}/g, ""));
    expect(all.length).toBeGreaterThan(10);
    expect(all.filter((s) => /organi[sz]ation/i.test(s))).toEqual([]);
  });

  // Deleting a Team isn't built (#6), and Organization deletion is turned off in Clerk (`adminDeleteEnabled`, for the
  // instance and on each existing Team), so Clerk's screens never offer a delete in Warden's words.
  it("offers no delete: no delete string and no deleteOrganization key", () => {
    expect(strings(localization).filter((s) => /delet/i.test(s))).toEqual([]);
    expect(JSON.stringify(localization)).not.toContain("deleteOrganization");
  });
});
