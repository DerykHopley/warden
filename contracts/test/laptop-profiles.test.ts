// Laptop profiles' contracts (Guard Local spec #562): a profile's create and edit bodies refusing a name Postgres
// can't store (#815), and Standing acceptances' (story 3; #837): the body an Admin sets one with, what an answer
// carries, and the Laptop profiles list's field for them.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import {
  LaptopProfileAssignBody,
  LaptopProfileCreateBody,
  LaptopProfileEditBody,
  LaptopProfileRefusalCode,
  LaptopProfilesBody,
  NUL_MESSAGE,
  StandingAcceptance,
  StandingAcceptanceSetBody,
} from "../src/index.ts";
import { expectIssueAt, expectRefused } from "./refused.ts";

const profileBody = (fields: Record<string, unknown> = {}) => ({
  name: "Contractors",
  agents: ["claude-code"],
  mode: "flag",
  allowedOrgs: [randomUUID()],
  langfuseHost: "https://cloud.langfuse.com",
  applicationKey: { publicKey: "pk-lf-1", secretKey: "sk-lf-1" },
  ...fields,
});

// Postgres can't store a NUL in text, so a profile's name refuses one, even with spaces around it that trimming keeps
// (#815).
describe.each<[string, z.ZodType]>([
  ["LaptopProfileCreateBody", LaptopProfileCreateBody],
  ["LaptopProfileEditBody", LaptopProfileEditBody],
])("%s", (_name, schema) => {
  it("takes a plain name", () => {
    expect(schema.parse(profileBody())).toMatchObject({ name: "Contractors" });
  });

  it.each([["a\0b"], ["  a\0b  "]])("refuses the name %j, naming the NUL", (name) => {
    expectIssueAt(schema, profileBody({ name }), ["name"], new RegExp(`^${NUL_MESSAGE}$`));
  });

  // A host `new URL` can't parse is refused like any other bad host, not thrown out of `safeParse` (#956).
  it.each([["not a url"], ["https://"], ["https://a b.com"], ["https://cloud.lang\0fuse.com"]])(
    "refuses the Langfuse host %j that isn't a URL, without throwing",
    (langfuseHost) => {
      expectIssueAt(schema, profileBody({ langfuseHost }), ["langfuseHost"]);
    },
  );

  it("keeps a good Langfuse host's origin, in lower case", () => {
    expect(
      schema.parse(profileBody({ langfuseHost: "https://Cloud.Langfuse.com/" })),
    ).toMatchObject({ langfuseHost: "https://cloud.langfuse.com" });
  });
});

/** `body` with `fields` left out. */
const without = (body: Record<string, unknown>, ...fields: string[]) =>
  Object.fromEntries(Object.entries(body).filter(([field]) => !fields.includes(field)));

// A Laptop profile's Langfuse target is optional: a host and an Application key, or neither, `langfuseHost: null`
// saying none (#1221).
describe("LaptopProfileCreateBody's Langfuse target (#1221)", () => {
  it("takes a host and a key", () => {
    expect(LaptopProfileCreateBody.parse(profileBody())).toMatchObject({
      langfuseHost: "https://cloud.langfuse.com",
      applicationKey: { publicKey: "pk-lf-1", secretKey: "sk-lf-1" },
    });
  });

  it("takes a null host with no key: a profile that sends no traces", () => {
    const parsed = LaptopProfileCreateBody.parse(
      without(profileBody({ langfuseHost: null }), "applicationKey"),
    );
    expect(parsed.langfuseHost).toBeNull();
    expect(parsed).not.toHaveProperty("applicationKey");
  });

  it("refuses a host with no key at applicationKey", () => {
    expectIssueAt(
      LaptopProfileCreateBody,
      without(profileBody(), "applicationKey"),
      ["applicationKey"],
      /^is needed with a Langfuse host$/,
    );
  });

  it("refuses a key with a null host at langfuseHost", () => {
    expectIssueAt(
      LaptopProfileCreateBody,
      profileBody({ langfuseHost: null }),
      ["langfuseHost"],
      /^is needed with an Application key$/,
    );
  });

  // #1221's verifier: an empty or bad host with no key is refused for the host alone. The half-Langfuse reason is only
  // for a host that is a URL, so it never says a key is needed with a host that isn't one (#1215).
  it.each([[""], ["not a url"], ["http://cloud.langfuse.com"], ["https://cloud.langfuse.com/x"]])(
    "refuses the host %j with no key at langfuseHost only",
    (langfuseHost) => {
      const result = LaptopProfileCreateBody.safeParse(
        without(profileBody({ langfuseHost }), "applicationKey"),
      );
      expect(result.success).toBe(false);
      const paths = (result.error?.issues ?? []).map(({ path }) => path.join("."));
      expect(paths).toContain("langfuseHost");
      expect(paths).not.toContain("applicationKey");
    },
  );

  // #1221 review: what a create parses to says both or neither too, so the store's caller can't hand it half; `tsc`
  // fails this case if the type takes one.
  it("types a parsed body as a host with a key, or neither", () => {
    const fields = {
      name: "Contractors",
      agents: ["claude-code" as const],
      mode: "flag" as const,
      allowedOrgs: [randomUUID()],
    };
    // @ts-expect-error: a host with no Application key is half a Langfuse target.
    const hostOnly: LaptopProfileCreateBody = {
      ...fields,
      langfuseHost: "https://cloud.langfuse.com",
    };
    // @ts-expect-error: an Application key with a null host is the other half.
    const keyOnly: LaptopProfileCreateBody = {
      ...fields,
      langfuseHost: null,
      applicationKey: { publicKey: "pk-lf-1", secretKey: "sk-lf-1" },
    };
    const neither: LaptopProfileCreateBody = { ...fields, langfuseHost: null };

    expect(
      [hostOnly, keyOnly, neither].map((body) => LaptopProfileCreateBody.safeParse(body).success),
    ).toEqual([false, false, true]);
  });

  it("still refuses a body with no langfuseHost at all: null is how it says none", () => {
    expectIssueAt(
      LaptopProfileCreateBody,
      without(profileBody(), "langfuseHost", "applicationKey"),
      ["langfuseHost"],
    );
  });
});

describe("LaptopProfileEditBody's Langfuse target (#1221)", () => {
  it("takes a null host with no key", () => {
    const body = without(profileBody({ langfuseHost: null }), "applicationKey");
    expect(LaptopProfileEditBody.parse(body).langfuseHost).toBeNull();
  });

  it("takes a host with no key: the stored key may be kept", () => {
    const body = without(profileBody(), "applicationKey");
    expect(LaptopProfileEditBody.parse(body)).toMatchObject({
      langfuseHost: "https://cloud.langfuse.com",
    });
  });

  it("refuses a key with a null host at langfuseHost", () => {
    expectIssueAt(
      LaptopProfileEditBody,
      profileBody({ langfuseHost: null }),
      ["langfuseHost"],
      /^is needed with an Application key$/,
    );
  });
});

const tomorrow = () => new Date(Date.now() + 24 * 3600 * 1000).toISOString();

const setBody = (fields: Record<string, unknown> = {}) => ({
  ruleId: "guard/device-login-outside-org",
  deviceKind: "personal",
  reason: "Contractors sign in to their own org on their own laptops",
  reviewAt: tomorrow(),
  ...fields,
});

/** `years` from now, give or take `ms`. */
const yearsAhead = (years: number, ms = 0) => {
  const at = new Date();
  at.setUTCFullYear(at.getUTCFullYear() + years);
  return new Date(at.getTime() + ms).toISOString();
};

describe("StandingAcceptanceSetBody", () => {
  it.each([
    ["the outside-org Rule on Personal devices", {}],
    [
      "the hash-mismatch Rule on Company devices",
      { ruleId: "guard/device-hash-mismatch", deviceKind: "company" },
    ],
    ["a 2,000-character reason", { reason: "x".repeat(2000) }],
    ["a review date a minute short of a year ahead", { reviewAt: yearsAhead(1, -60_000) }],
  ])("takes %s", (_name, fields) => {
    const body = setBody(fields);
    expect(StandingAcceptanceSetBody.parse(body)).toEqual(body);
  });

  it.each([
    ["a Judge Rule", { ruleId: "guard/agent-sends-secrets" }, "ruleId"],
    ["a Repo Rule", { ruleId: "guard/agent-can-read-env" }, "ruleId"],
    ["a kind of server", { deviceKind: "server" }, "deviceKind"],
    ["a blank reason", { reason: " \n\t" }, "reason"],
    ["an empty reason", { reason: "" }, "reason"],
    ["a reason over 2,000 characters", { reason: "x".repeat(2001) }, "reason"],
    ["a review date of now", { reviewAt: new Date().toISOString() }, "reviewAt"],
    [
      "a review date an hour ago",
      { reviewAt: new Date(Date.now() - 3600_000).toISOString() },
      "reviewAt",
    ],
    ["a review date that isn't a date-time", { reviewAt: "next week" }, "reviewAt"],
    ["a review date a minute over a year ahead", { reviewAt: yearsAhead(1, 60_000) }, "reviewAt"],
    ["a review date two years ahead", { reviewAt: yearsAhead(2) }, "reviewAt"],
    ["an unknown field", { team: "org_other" }, "team"],
    ["a setBy, which is the session's", { setBy: "user_other" }, "setBy"],
  ])("refuses %s", (_name, fields, field) => {
    expectRefused(StandingAcceptanceSetBody, setBody(fields), field);
  });

  it("words a review date over a year ahead as what's wrong with it", () => {
    expectIssueAt(
      StandingAcceptanceSetBody,
      setBody({ reviewAt: yearsAhead(2) }),
      ["reviewAt"],
      /^is over a year from now$/,
    );
  });

  it("words a past review date as what's wrong with it", () => {
    expectIssueAt(
      StandingAcceptanceSetBody,
      setBody({ reviewAt: new Date(Date.now() - 3600_000).toISOString() }),
      ["reviewAt"],
      /^isn't later than now$/,
    );
  });

  it.each([
    ["a body that isn't JSON (parsed as undefined)", undefined],
    ["an array", []],
  ])("refuses %s", (_name, body) => {
    expect(StandingAcceptanceSetBody.safeParse(body).success).toBe(false);
  });
});

describe("StandingAcceptance and LaptopProfilesBody", () => {
  const acceptance = {
    id: randomUUID(),
    laptopProfileId: randomUUID(),
    ruleId: "guard/device-hash-mismatch",
    deviceKind: "company",
    reason: "Our own build of the plugin",
    reviewAt: "2026-12-01T09:00:00Z",
    setBy: "user_admin",
    setAt: "2026-11-01T09:00:00.123Z",
  };

  it("carries a Standing acceptance with a review date already passed: the list shows those too", () => {
    expect(StandingAcceptance.parse(acceptance)).toEqual(acceptance);
  });

  it("lists the Standing acceptances beside the profiles and the assignments", () => {
    const body = { profiles: [], assignments: [], standingAcceptances: [acceptance] };
    expect(LaptopProfilesBody.parse(body)).toEqual(body);
    expectRefused(LaptopProfilesBody, { profiles: [], assignments: [] }, "standingAcceptances");
  });
});

// Setup's give asks for a profile only while the person holds none (#1247): `onlyIfNoneHeld`, true when sent.
describe("LaptopProfileAssignBody", () => {
  const id = randomUUID();

  it.each<[string, unknown]>([
    ["a profile id", { laptopProfileId: id }],
    ["null, a take-away", { laptopProfileId: null }],
    ["a profile id only if none is held", { laptopProfileId: id, onlyIfNoneHeld: true }],
  ])("takes %s", (_name, body) => {
    expect(LaptopProfileAssignBody.parse(body)).toEqual(body);
  });

  it("refuses onlyIfNoneHeld with null: a take-away has nothing to guard", () => {
    expectIssueAt(LaptopProfileAssignBody, { laptopProfileId: null, onlyIfNoneHeld: true }, [
      "onlyIfNoneHeld",
    ]);
  });

  it.each([[false], ["true"], [1], [null]])("refuses onlyIfNoneHeld %j: only true", (value) => {
    expectRefused(
      LaptopProfileAssignBody,
      { laptopProfileId: id, onlyIfNoneHeld: value },
      "onlyIfNoneHeld",
    );
  });

  it("has profile_held among the Laptop profiles routes' refusal codes", () => {
    expect(LaptopProfileRefusalCode.options).toContain("profile_held");
  });
});
