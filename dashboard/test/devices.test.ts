// @vitest-environment node
// `deviceName` (Guard Local spec #562, story 8; #897): a Device Finding's Asset named readably, "<person>'s Company
// device", from the Team's Devices and the person's name in Clerk. The pages that show it are Findings.test.tsx's.
import type { TeamDevice } from "@warden/contracts";
import { describe, expect, it } from "vitest";
import { deviceName, personDevicePlace } from "../src/devices.ts";
import type { ClerkUser } from "../src/person-name.ts";

const ADA_LAPTOP = "6b1e2c3d-4f5a-4b6c-8d7e-9f0a1b2c3d4e";
const ADA_DESKTOP = "7c2f3d4e-5a6b-4c7d-9e8f-0a1b2c3d4e5f";
const ADA_SPARE = "8d3a4e5f-6b7c-4d8e-8f9a-1b2c3d4e5f60";
const ADA_PHONE = "9e4b5f6a-7c8d-4e9f-9a0b-2c3d4e5f6071";
const GRACE_LAPTOP = "0f5c6a7b-8d9e-4f0a-8b1c-3d4e5f607182";
const NOBODYS_LAPTOP = "1a6d7b8c-9e0f-4a1b-9c2d-4e5f60718293";

/** A Device of `userId`'s, of `kind`, made at `createdAt`, never seen. */
const device = (
  id: string,
  userId: string,
  kind: TeamDevice["kind"],
  createdAt: string,
): TeamDevice => ({ id, userId, kind, createdAt, lastSeenAt: null, latestReport: null });

const clerkUsers = new Map<string, ClerkUser>([
  ["user_ada", { firstName: "Ada", lastName: "Lovelace", identifier: "ada@example.com" }],
  ["user_grace", { firstName: null, lastName: null, identifier: "grace@example.com" }],
]);

const onDevice = (ref: string) => ({ kind: "device" as const, ref });

describe("deviceName", () => {
  it("names a Device by its person's Clerk name and its kind", () => {
    const devices = [
      device(ADA_LAPTOP, "user_ada", "company", "2026-11-01T09:00:00Z"),
      device(ADA_PHONE, "user_ada", "personal", "2026-11-02T09:00:00Z"),
    ];
    expect(deviceName(onDevice(ADA_LAPTOP), devices, clerkUsers)).toBe(
      "Ada Lovelace's Company device",
    );
    expect(deviceName(onDevice(ADA_PHONE), devices, clerkUsers)).toBe(
      "Ada Lovelace's Personal device",
    );
  });

  it("numbers a person's second and third Device of one kind by when each was made; the other kind and another person stay unnumbered", () => {
    // Listed out of `createdAt` order: the oldest keeps the plain name whatever the list's order.
    const devices = [
      device(ADA_SPARE, "user_ada", "company", "2026-11-03T09:00:00Z"),
      device(ADA_LAPTOP, "user_ada", "company", "2026-11-01T09:00:00Z"),
      device(ADA_PHONE, "user_ada", "personal", "2026-11-02T09:00:00Z"),
      device(ADA_DESKTOP, "user_ada", "company", "2026-11-02T09:00:00Z"),
      device(GRACE_LAPTOP, "user_grace", "company", "2026-11-04T09:00:00Z"),
    ];
    const name = (ref: string) => deviceName(onDevice(ref), devices, clerkUsers);
    expect(name(ADA_LAPTOP)).toBe("Ada Lovelace's Company device");
    expect(name(ADA_DESKTOP)).toBe("Ada Lovelace's Company device (2)");
    expect(name(ADA_SPARE)).toBe("Ada Lovelace's Company device (3)");
    expect(name(ADA_PHONE)).toBe("Ada Lovelace's Personal device");
    expect(name(GRACE_LAPTOP)).toBe("grace@example.com's Company device");
  });

  it("names the person by their email without a Clerk name, and by their user id without a Clerk membership", () => {
    const devices = [
      device(GRACE_LAPTOP, "user_grace", "company", "2026-11-01T09:00:00Z"),
      device(NOBODYS_LAPTOP, "user_gone", "personal", "2026-11-01T09:00:00Z"),
    ];
    expect(deviceName(onDevice(GRACE_LAPTOP), devices, clerkUsers)).toBe(
      "grace@example.com's Company device",
    );
    expect(deviceName(onDevice(NOBODYS_LAPTOP), devices, clerkUsers)).toBe(
      "user_gone's Personal device",
    );
  });

  it("returns null for an Asset that isn't a Device, a ref the list doesn't hold, or no list", () => {
    const devices = [device(ADA_LAPTOP, "user_ada", "company", "2026-11-01T09:00:00Z")];
    expect(deviceName({ kind: "repo", ref: ADA_LAPTOP }, devices, clerkUsers)).toBeNull();
    expect(deviceName({ kind: "product", ref: ADA_LAPTOP }, devices, clerkUsers)).toBeNull();
    expect(deviceName(onDevice(NOBODYS_LAPTOP), devices, clerkUsers)).toBeNull();
    expect(deviceName(onDevice(ADA_LAPTOP), null, clerkUsers)).toBeNull();
  });

  it("returns null while Clerk's memberships are still loading, rather than naming the person by user id", () => {
    const devices = [device(ADA_LAPTOP, "user_ada", "company", "2026-11-01T09:00:00Z")];
    expect(deviceName(onDevice(ADA_LAPTOP), devices, null)).toBeNull();
  });
});

describe("personDevicePlace", () => {
  it("numbers a Device among all its person's Devices, either kind, oldest first; another person's don't count", () => {
    const devices = [
      device(ADA_PHONE, "user_ada", "personal", "2026-11-02T09:00:00Z"),
      device(GRACE_LAPTOP, "user_grace", "company", "2026-10-01T09:00:00Z"),
      device(ADA_LAPTOP, "user_ada", "company", "2026-11-01T09:00:00Z"),
      device(ADA_SPARE, "user_ada", "company", "2026-11-03T09:00:00Z"),
    ];
    const place = (i: number) => personDevicePlace(devices[i]!, devices);
    expect([place(2), place(0), place(3), place(1)]).toEqual(["", " (2)", " (3)", ""]);
    expect(
      personDevicePlace(device(NOBODYS_LAPTOP, "user_ada", "company", "2026-11-04"), devices),
    ).toBe("");
  });
});
