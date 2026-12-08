// A Laptop profile's Application key, sealed at rest (Guard Local spec #562, story 1; #807): AES-256-GCM under
// WARDEN_PROFILE_SECRETS_KEY, with the Team id and the profile id as additional data.
import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { openApplicationKey, sealApplicationKey } from "./profile-secrets.ts";

const key = randomBytes(32);
const pair = { publicKey: `pk-lf-${randomUUID()}`, secretKey: `sk-lf-${randomUUID()}` };
const at = { team: "org_a", profile: randomUUID() };

describe("sealApplicationKey and openApplicationKey", () => {
  it("open a sealed pair back with the same key, Team and profile", () => {
    const sealed = sealApplicationKey(key, at, pair);

    expect(openApplicationKey(key, at, sealed)).toEqual(pair);
  });

  it("hold neither key's text in what they seal", () => {
    const sealed = sealApplicationKey(key, at, pair).toString("latin1");

    for (const text of [pair.publicKey, pair.secretKey, "pk-lf-", "sk-lf-"]) {
      expect(sealed).not.toContain(text);
    }
  });

  it("seal the same pair differently each time: a fresh IV per seal", () => {
    const first = sealApplicationKey(key, at, pair);
    const second = sealApplicationKey(key, at, pair);

    expect(first.equals(second)).toBe(false);
    expect(openApplicationKey(key, at, second)).toEqual(pair);
  });

  it("refuse to open with another key", () => {
    const sealed = sealApplicationKey(key, at, pair);

    expect(() => openApplicationKey(randomBytes(32), at, sealed)).toThrow();
  });

  it("refuse to open a pair moved to another profile's row, or another Team's", () => {
    const sealed = sealApplicationKey(key, at, pair);

    expect(() => openApplicationKey(key, { ...at, profile: randomUUID() }, sealed)).toThrow();
    expect(() => openApplicationKey(key, { ...at, team: "org_b" }, sealed)).toThrow();
  });

  it("can't be fooled by moving characters between the Team id and the profile id", () => {
    const sealed = sealApplicationKey(key, { team: "org_a", profile: "bc" }, pair);

    expect(() => openApplicationKey(key, { team: "org_ab", profile: "c" }, sealed)).toThrow();
  });

  it("refuse a sealed pair with a byte changed", () => {
    const sealed = sealApplicationKey(key, at, pair);
    const last = sealed.length - 1;
    sealed[last] = (sealed[last] ?? 0) ^ 1;

    expect(() => openApplicationKey(key, at, sealed)).toThrow();
  });

  it("refuse a key that isn't 32 bytes", () => {
    expect(() => sealApplicationKey(randomBytes(16), at, pair)).toThrow();
  });
});
