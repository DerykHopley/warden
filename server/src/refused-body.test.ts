import {
  AcceptBody,
  InviteBody,
  JudgeModelChange,
  LaptopProfileCreateBody,
  LinkInstallationBody,
  ProductInput,
  ProposeBody,
  ReasonBody,
  StandingAcceptanceSetBody,
} from "@warden/contracts";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { refusedBody } from "./refused-body.ts";

function refusal(schema: z.ZodType, input: unknown): z.ZodError {
  const parsed = schema.safeParse(input);
  if (parsed.success) throw new Error("expected the schema to refuse the input");
  return parsed.error;
}

const hoursFromNow = (hours: number) => new Date(Date.now() + hours * 3600_000).toISOString();

/** A body each schema takes, with `fields` in place of its own: so the one field under test is the only fault. */
const laptopProfile = (fields: Record<string, unknown>) => ({
  name: "Contractors",
  agents: ["claude-code"],
  mode: "flag",
  allowedOrgs: ["7f0c2d3e-4b5a-4c6d-8e9f-0a1b2c3d4e5f"],
  langfuseHost: "https://cloud.langfuse.com",
  applicationKey: { publicKey: "pk-lf-1", secretKey: "sk-lf-1" },
  ...fields,
});
const product = (fields: Record<string, unknown>) => ({
  name: "Support bot",
  repo_urls: ["https://github.com/example/support-bot"],
  dependencies: [],
  ...fields,
});
const standingAcceptance = (fields: Record<string, unknown>) => ({
  ruleId: "guard/device-login-outside-org",
  deviceKind: "personal",
  reason: "Contractors sign in to their own org on their own laptops",
  reviewAt: hoursFromNow(24),
  ...fields,
});

describe("refusedBody", () => {
  it("joins a nested field's path with dots", () => {
    const schema = z.object({ a: z.object({ b: z.string() }) });

    expect(refusedBody(refusal(schema, { a: { b: 1 } }))).toMatch(/^a\.b: /);
  });

  it("answers every issue, in the schema's order, joined by a semicolon", () => {
    const schema = z.object({ first: z.string(), second: z.number() });

    expect(refusedBody(refusal(schema, { first: 1, second: "two" }))).toBe(
      "first: isn't text; second: isn't a number",
    );
  });

  // #885: zod's own English ("Too small: expected string to have >=1 characters") reads as plain words a person can act
  // on, field first, as the Judge's model's refusals already do (#464). The rows are the bodies the forms send.
  it.each<[string, z.ZodType, unknown, string]>([
    [
      "a name of spaces alone, trimmed",
      z.object({ name: z.string().trim().min(1) }),
      { name: "   " },
      "name: is empty",
    ],
    [
      "an Invitation to an address that isn't one",
      InviteBody,
      { emailAddress: "ruth@example", role: "member" },
      "emailAddress: isn't an email address",
    ],
    [
      "an Invitation with a Role Warden doesn't have",
      InviteBody,
      { emailAddress: "ruth@example.com", role: "owner" },
      'role: isn\'t "member", "lead" or "admin"',
    ],
    ["an Invitation with no address", InviteBody, { role: "member" }, "emailAddress: is missing"],
    [
      "a reason over 2,000 characters",
      ReasonBody,
      { reason: "r".repeat(2001) },
      "reason: is over 2000 characters",
    ],
    [
      "a time that isn't a date",
      z.object({ until: z.iso.datetime({ offset: true }) }),
      { until: "next week" },
      "until: isn't a date and time",
    ],
    [
      "a Proposal of a decision that isn't one",
      ProposeBody,
      { decision: "delete", reason: "a reason" },
      'decision: isn\'t "accept" or "mark_false_positive"',
    ],
    [
      "a body naming a field Warden doesn't take",
      ReasonBody,
      { reason: "a reason", team: "org_other" },
      "body: holds a field Warden doesn't take: team",
    ],
    [
      "a body naming two fields Warden doesn't take",
      ReasonBody,
      { reason: "a reason", team: "org_other", actor: "user_other" },
      "body: holds fields Warden doesn't take: team, actor",
    ],
    [
      "a GitHub link's short code_verifier",
      LinkInstallationBody,
      { installation_id: 1, code: "c", code_verifier: "v" },
      "code_verifier: is under 43 characters",
    ],
    [
      "a GitHub link's installation id of 0",
      LinkInstallationBody,
      { installation_id: 0, code: "c", code_verifier: "v".repeat(43) },
      "installation_id: is 0 or under",
    ],
    [
      "a GitHub link's installation id that isn't whole",
      LinkInstallationBody,
      { installation_id: 1.5, code: "c", code_verifier: "v".repeat(43) },
      "installation_id: isn't a whole number",
    ],
    [
      "a body that isn't JSON (read as undefined)",
      ReasonBody,
      undefined,
      "body: isn't a JSON object",
    ],
    [
      "a field that doesn't match a pattern",
      z.object({ ref: z.string().regex(/^[a-z]+$/) }),
      { ref: "A1" },
      "ref: isn't in a form Warden takes",
    ],
    [
      "a refinement with no words of its own",
      z.object({ ref: z.string().refine(() => false) }),
      { ref: "a" },
      "ref: isn't one Warden takes",
    ],
  ])("words %s plainly", (_case, schema, input, words) => {
    expect(refusedBody(refusal(schema, input))).toBe(words);
  });

  // A schema's own words are already plain (the Judge's model's, #464, and a NUL's): they stay as they are.
  it.each<[string, z.ZodType, unknown, string]>([
    [
      "a Model name of spaces alone",
      JudgeModelChange,
      { local_model: { url: "https://models.example.com/v1", model: "   " } },
      "local_model.model: is only spaces",
    ],
    [
      "a reason holding a NUL",
      ReasonBody,
      { reason: "a\0reason" },
      "reason: holds a NUL character, which Warden can't store",
    ],
    [
      "a wrong type the schema words itself",
      z.object({ name: z.string({ error: "is a name, in words" }) }),
      { name: 1 },
      "name: is a name, in words",
    ],
    // #933: the contracts' words say what's wrong with the value, after the field's name, and a field's checks stop at
    // its first failure, so one fault answers once.
    ["a reason of spaces alone", ReasonBody, { reason: "   " }, "reason: is only whitespace"],
    ["a reason of a tab alone", ReasonBody, { reason: "\t" }, "reason: is only whitespace"],
    [
      "a reason of a no-break space alone",
      ReasonBody,
      { reason: " " },
      "reason: is only whitespace",
    ],
    ["an empty reason", ReasonBody, { reason: "" }, "reason: is empty"],
    [
      "a Laptop profile's name of spaces alone",
      LaptopProfileCreateBody,
      laptopProfile({ name: "   " }),
      "name: is empty",
    ],
    ["a Product's name of spaces alone", ProductInput, product({ name: "   " }), "name: is empty"],
    [
      "a Product dependency's version of spaces alone",
      ProductInput,
      product({
        dependencies: [
          { framework: "langchain", version: "   ", usage: "library", internet_facing: true },
        ],
      }),
      "dependencies.0.version: is only whitespace",
    ],
    [
      "an acceptance's until that isn't a date",
      AcceptBody,
      { reason: "a reason", until: "next week" },
      "until: isn't a date and time",
    ],
    [
      "a Proposal to accept with an until that isn't a date",
      ProposeBody,
      { decision: "accept", reason: "a reason", until: "next week" },
      "until: isn't a date and time",
    ],
    [
      "an acceptance's until in the past",
      AcceptBody,
      { reason: "a reason", until: hoursFromNow(-1) },
      "until: isn't later than now",
    ],
    [
      "a Standing acceptance's review date in the past",
      StandingAcceptanceSetBody,
      standingAcceptance({ reviewAt: hoursFromNow(-1) }),
      "reviewAt: isn't later than now",
    ],
    [
      "a Standing acceptance's review date two years away",
      StandingAcceptanceSetBody,
      standingAcceptance({ reviewAt: hoursFromNow(2 * 366 * 24) }),
      "reviewAt: is over a year from now",
    ],
    [
      "a Standing acceptance's review date that isn't a date",
      StandingAcceptanceSetBody,
      standingAcceptance({ reviewAt: "soon" }),
      "reviewAt: isn't a date and time",
    ],
  ])("keeps the schema's own words for %s", (_case, schema, input, words) => {
    expect(refusedBody(refusal(schema, input))).toBe(words);
  });
});
