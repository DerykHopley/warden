// The Laptop profile form's refusals by field (#1215): the form's own check against the contract's schemas, and its
// reading of the server's 400, each answering one plain sentence per field and never a field's code name. What the
// form shows for them is LaptopProfilesSection.test.tsx's.
import { describe, expect, it } from "vitest";
import {
  checkLaptopProfile,
  refusalByField,
  type FieldSentences,
  type LaptopProfileDraft,
} from "../src/laptop-profile-checks.ts";

const ORG_1 = "0b9e6a52-2c1d-4c8e-9f4a-1a2b3c4d5e6f";
const ORG_2 = "7f3e2d1c-0b9a-4876-a543-210fedcba987";

const NAME_TOO_LONG = "A Laptop profile's name can be at most 80 characters.";
const NO_ORGS = "Add at least one Claude org UUID.";
const TOO_MANY_ORGS = "A Laptop profile allows at most 20 orgs.";
const ORG_TWICE = "List each org once.";
const BAD_HOST =
  "The Langfuse host is an https:// address with nothing after the domain, such as https://cloud.langfuse.com.";
const ADD_PUBLIC = "Add the public key (it starts pk-lf-).";
const ADD_SECRET = "Add the secret key (it starts sk-lf-).";
const PUBLIC_FORM = "The public key starts pk-lf-, with no spaces.";
const SECRET_FORM = "The secret key starts sk-lf-, with no spaces.";
const PUBLIC_TOO_LONG = "The public key can be at most 256 characters.";
const SECRET_TOO_LONG = "The secret key can be at most 256 characters.";
const REFUSED = "Warden refused this Laptop profile. Check each field and try again.";

/** A good Add's form, as typed, with `fields` changed. */
const typed = (fields: Partial<LaptopProfileDraft> = {}): LaptopProfileDraft => ({
  name: "Interns",
  mode: "flag",
  orgs: ORG_1,
  host: "https://cloud.langfuse.com",
  publicKey: "pk-lf-public",
  secretKey: "sk-lf-secret",
  ...fields,
});

/** Org UUIDs, `count` of them, each its own. */
const orgs = (count: number) =>
  Array.from(
    { length: count },
    (_, n) => `${String(n).padStart(8, "0")}-2d4e-4f6a-9b1c-3e5d7f9a1b2c`,
  );

describe("checkLaptopProfile", () => {
  // One row per row of the ticket's table, on Add (no stored key).
  it.each<[string, Partial<LaptopProfileDraft>, FieldSentences]>([
    [
      "a name over 80 characters once trimmed",
      { name: ` ${"N".repeat(81)} ` },
      { name: NAME_TOO_LONG },
    ],
    ["no org lines", { orgs: " \n \n" }, { orgs: NO_ORGS }],
    [
      "an org line that isn't a UUID",
      { orgs: `${ORG_1}\nnot-a-uuid` },
      { orgs: "Line 2 isn't a Claude org UUID." },
    ],
    ["more than 20 orgs", { orgs: orgs(21).join("\n") }, { orgs: TOO_MANY_ORGS }],
    [
      "the same org twice, in another case",
      { orgs: `${ORG_1}\n${ORG_1.toUpperCase()}` },
      { orgs: ORG_TWICE },
    ],
    ["a host that isn't a URL", { host: "not a url" }, { host: BAD_HOST }],
    ["a host that isn't https", { host: "http://cloud.langfuse.com" }, { host: BAD_HOST }],
    ["a host with a path", { host: "https://cloud.langfuse.com/traces" }, { host: BAD_HOST }],
    ["a host with a query", { host: "https://cloud.langfuse.com?region=eu" }, { host: BAD_HOST }],
    ["a host with a fragment", { host: "https://cloud.langfuse.com#eu" }, { host: BAD_HOST }],
    ["a host with a user name", { host: "https://me@cloud.langfuse.com" }, { host: BAD_HOST }],
    ["a host too long", { host: `https://${"a".repeat(2000)}.com` }, { host: BAD_HOST }],
    ["an empty public key", { publicKey: "  " }, { publicKey: ADD_PUBLIC }],
    ["an empty secret key", { secretKey: "" }, { secretKey: ADD_SECRET }],
    ["a public key not starting pk-lf-", { publicKey: "lf-public" }, { publicKey: PUBLIC_FORM }],
    ["a public key with a space", { publicKey: "pk-lf-pub lic" }, { publicKey: PUBLIC_FORM }],
    ["a secret key not starting sk-lf-", { secretKey: "pk-lf-secret" }, { secretKey: SECRET_FORM }],
    ["a secret key with a space", { secretKey: "sk-lf-sec ret" }, { secretKey: SECRET_FORM }],
    [
      "a public key over 256 characters",
      { publicKey: `pk-lf-${"a".repeat(251)}` },
      { publicKey: PUBLIC_TOO_LONG },
    ],
    [
      "a secret key over 256 characters",
      { secretKey: `sk-lf-${"a".repeat(251)}` },
      { secretKey: SECRET_TOO_LONG },
    ],
  ])("answers %s by its field", (_case, fields, sentences) => {
    expect(checkLaptopProfile(typed(fields), false)).toEqual(sentences);
  });

  it("answers one sentence per field, the first, when several are wrong at once", () => {
    expect(
      checkLaptopProfile(
        typed({ orgs: "", host: "not a url", publicKey: "", secretKey: "" }),
        false,
      ),
    ).toEqual({ orgs: NO_ORGS, host: BAD_HOST, publicKey: ADD_PUBLIC, secretKey: ADD_SECRET });
  });

  it("names an org line by its line on screen, blank lines counted", () => {
    expect(checkLaptopProfile(typed({ orgs: `${ORG_1}\n\nnot-a-uuid` }), false)).toEqual({
      orgs: "Line 3 isn't a Claude org UUID.",
    });
  });

  it.each<[string, Partial<LaptopProfileDraft>, boolean]>([
    ["a valid Add with a host and a key", {}, false],
    [
      "a valid Add with a blank host, whatever is in the key fields",
      { host: "  ", publicKey: "x", secretKey: "" },
      false,
    ],
    ["a valid Edit with a new key", { orgs: `${ORG_1}\n\n${ORG_2}` }, true],
  ])("answers nothing for %s", (_case, fields, keyStored) => {
    expect(checkLaptopProfile(typed(fields), keyStored)).toEqual({});
  });

  it.each<[string, Partial<LaptopProfileDraft>, boolean, FieldSentences]>([
    [
      "an Edit with a stored key and both key fields empty",
      { publicKey: "", secretKey: "" },
      true,
      {},
    ],
    [
      "an Edit with a stored key and only the secret key typed",
      { publicKey: "", secretKey: "sk-lf-new" },
      true,
      { publicKey: ADD_PUBLIC },
    ],
    [
      "an Edit with no stored key, a host and both key fields empty",
      { publicKey: "", secretKey: "" },
      false,
      { publicKey: ADD_PUBLIC, secretKey: ADD_SECRET },
    ],
  ])("answers %s", (_case, fields, keyStored, sentences) => {
    expect(checkLaptopProfile(typed(fields), keyStored)).toEqual(sentences);
  });
});

describe("refusalByField", () => {
  it.each<[string, string, Partial<LaptopProfileDraft>, FieldSentences, string | null]>([
    [
      "the owner's 400",
      "allowedOrgs: is empty; langfuseHost: isn't a URL; langfuseHost: must be an https:// origin, with no path, query or user name",
      { orgs: "", host: "not a url" },
      { orgs: NO_ORGS, host: BAD_HOST },
      null,
    ],
    [
      "an org by its index, a blank line on screen before it",
      "allowedOrgs.1: isn't in a form Warden takes",
      { orgs: `${ORG_1}\n\n${ORG_2}` },
      { orgs: "Line 3 isn't a Claude org UUID." },
      null,
    ],
    [
      "the secret key's form",
      "applicationKey.secretKey: must start sk-lf- with no spaces",
      {},
      { secretKey: SECRET_FORM },
      null,
    ],
    [
      "a key needed with a host (#1221), at both key fields",
      "applicationKey: is needed with a Langfuse host",
      { publicKey: "", secretKey: "" },
      { publicKey: ADD_PUBLIC, secretKey: ADD_SECRET },
      null,
    ],
    [
      "the name, in words the form has no sentence for (a NUL)",
      "name: holds a NUL character, which Warden can't store",
      { name: "Inte\u0000rns" },
      { name: NAME_TOO_LONG },
      null,
    ],
    [
      "the orgs with no index, in words the form has no sentence for",
      "allowedOrgs: isn't a list",
      {},
      { orgs: ORG_TWICE },
      null,
    ],
    ["the mode, no field on screen", 'mode: isn\'t "flag" or "block"', {}, {}, REFUSED],
    ["the agents, no field on screen", "agents: is empty", {}, {}, REFUSED],
    [
      "a key field while the key group is hidden",
      "applicationKey.publicKey: must start pk-lf- with no spaces",
      { host: "" },
      {},
      REFUSED,
    ],
    ["no words at all", "", {}, {}, REFUSED],
    [
      "a field's part beside a part with no field",
      "allowedOrgs: is over 20 items; body: isn't a JSON object",
      {},
      { orgs: TOO_MANY_ORGS },
      REFUSED,
    ],
  ])("reads %s", (_case, words, fields, sentences, general) => {
    expect(refusalByField(words, typed(fields))).toEqual({ fields: sentences, general });
  });
});
