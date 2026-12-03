import { beforeAll, describe, expect, it } from "vitest";
import type { CryptoKey } from "jose";
import { createClerkVerifier } from "./auth.ts";
import { activeOrganization, sessionToken, testKey } from "../test/helpers.ts";
import { closedPort } from "../test/ports.ts";

let key: CryptoKey;
let publicPem: string;
beforeAll(async () => {
  ({ privateKey: key, publicPem } = await testKey());
});

describe("the token's authorized party", () => {
  const verify = () =>
    createClerkVerifier({
      secretKey: "unused",
      jwtKey: publicPem,
      authorizedParties: ["http://localhost:5173"],
    });

  it("is accepted when it's one of Warden's dashboard origins", async () => {
    const token = await sessionToken(key, "user_abc");
    expect(await verify()(token)).toEqual({ userId: "user_abc", team: null });
  });

  it.each([
    ["another app's origin on the same Clerk instance", { azp: "https://other-app.example" }],
    ["no authorized party", { azp: undefined }],
  ])("refuses a token made for %s, as not signed in", async (_name, claims) => {
    const token = await sessionToken(key, "user_abc", 60, claims);
    expect(await verify()(token)).toBeNull();
  });
});

describe("the Session a valid token gives", () => {
  const verify = () =>
    createClerkVerifier({
      secretKey: "unused",
      jwtKey: publicPem,
      authorizedParties: ["http://localhost:5173"],
    });

  it("carries the active Organization of a v2 token as the Team, with Clerk's role prefixed", async () => {
    const token = await sessionToken(key, "user_abc", 60, activeOrganization("org_1", "admin"));
    expect(await verify()(token)).toEqual({
      userId: "user_abc",
      team: { id: "org_1", clerkRole: "org:admin" },
    });
  });

  it("carries the active Organization of a v1 token's org_id and org_role", async () => {
    const token = await sessionToken(key, "user_abc", 60, {
      org_id: "org_1",
      org_role: "org:member",
    });
    expect(await verify()(token)).toEqual({
      userId: "user_abc",
      team: { id: "org_1", clerkRole: "org:member" },
    });
  });

  it("has a Team with no Clerk role when the token's Organization claim has none", async () => {
    const token = await sessionToken(key, "user_abc", 60, { v: 2, o: { id: "org_1" } });
    expect(await verify()(token)).toEqual({
      userId: "user_abc",
      team: { id: "org_1", clerkRole: null },
    });
  });

  it.each([
    ["no Organization claim", {}],
    ["a blank Organization id", { v: 2, o: { id: " ", rol: "admin" } }],
    ["an Organization id with spaces around it", { v: 2, o: { id: " org_1", rol: "admin" } }],
    ["an Organization id that isn't text", { v: 2, o: { id: 7, rol: "admin" } }],
  ])("has no Team with %s", async (_name, claims) => {
    const token = await sessionToken(key, "user_abc", 60, claims);
    expect(await verify()(token)).toEqual({ userId: "user_abc", team: null });
  });
});

// A pending session (`sts: "pending"`) waits on a Clerk session task (#937). Only the choose-organization task is
// Warden's to finish, and a token waiting on it has no Organization by definition; one that names an Organization waits
// on another task (MFA setup, a password reset) and gets nothing a Team holds.
describe("a pending session's token", () => {
  const verify = () =>
    createClerkVerifier({
      secretKey: "unused",
      jwtKey: publicPem,
      authorizedParties: ["http://localhost:5173"],
    });

  it("with no Organization claim is signed in with no Team, so a choose-organization session can name its Team", async () => {
    const token = await sessionToken(key, "user_abc", 60, {
      v: 2,
      sts: "pending",
      sid: "sess_pending",
    });
    // Its session id, so Team creation can ask Clerk which task it waits on (#939).
    expect(await verify()(token)).toEqual({
      userId: "user_abc",
      team: null,
      pendingSessionId: "sess_pending",
    });
  });

  it.each([
    ["no session id", { sid: undefined }],
    ["a blank session id", { sid: "" }],
    ["a session id that isn't text", { sid: 7 }],
  ])(
    "with %s is still signed in, with a null pending session id Team creation refuses (#939 review)",
    async (_name, claims) => {
      const token = await sessionToken(key, "user_abc", 60, { v: 2, sts: "pending", ...claims });
      expect(await verify()(token)).toStrictEqual({
        userId: "user_abc",
        team: null,
        pendingSessionId: null,
      });
    },
  );

  it("an active one carries no pending session id (#939)", async () => {
    const token = await sessionToken(key, "user_abc", 60, { v: 2, sts: "active" });
    expect(await verify()(token)).toStrictEqual({ userId: "user_abc", team: null });
  });

  it.each([
    ["a v2 Organization", { sts: "pending", ...activeOrganization("org_1", "admin") }],
    ["a v1 Organization", { sts: "pending", org_id: "org_1", org_role: "org:admin" }],
    ["an Organization claim that names no Team", { v: 2, sts: "pending", o: { id: " " } }],
  ])("carrying %s is refused, as not signed in", async (_name, claims) => {
    const token = await sessionToken(key, "user_abc", 60, claims);
    expect(await verify()(token)).toBeNull();
  });

  it("an active one with an Organization still carries its Team", async () => {
    const token = await sessionToken(key, "user_abc", 60, {
      sts: "active",
      ...activeOrganization("org_1", "admin"),
    });
    expect(await verify()(token)).toEqual({
      userId: "user_abc",
      team: { id: "org_1", clerkRole: "org:admin" },
    });
  });
});

// Built at run time, so no secret-shaped literal sits in the repo.
const secretKey = ["sk", "test", "notARealKey"].join("_");

const authorizedParties = ["http://localhost:5173"];

describe("createClerkVerifier without a JWT public key", () => {
  it("throws, rather than calling the person signed out, when Clerk's keys can't be fetched", async () => {
    const verify = createClerkVerifier({
      secretKey,
      jwtKey: undefined,
      authorizedParties,
      apiUrl: `http://127.0.0.1:${await closedPort()}`,
    });
    await expect(verify(await sessionToken(key, "user_abc"))).rejects.toThrow();
  });

  it("still answers null for a token that is itself bad, with no fetch needed", async () => {
    const verify = createClerkVerifier({
      secretKey,
      jwtKey: undefined,
      authorizedParties,
      apiUrl: `http://127.0.0.1:${await closedPort()}`,
    });
    await expect(verify("not-a-jwt")).resolves.toBeNull();
  });
});
