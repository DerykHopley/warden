// The Laptop profile form's refusals by field (Guard Local spec #562, story 1; #1215): what the form holds as typed, the
// save body it makes, and one plain sentence per field for what's wrong, from the form's own check against the
// contract's schemas before it sends, or from the server's 400 after. A sentence never names a field by its code name.
import {
  APPLICATION_KEY_MAX,
  LAPTOP_PROFILE_NAME_MAX,
  LAPTOP_PROFILE_ORGS_MAX,
  LaptopProfileCreateBody,
  LaptopProfileEditBody,
  type LaptopProfileAgent,
  type LaptopProfileMode,
} from "@warden/contracts";
import type { LaptopProfileSave } from "./laptop-profiles.ts";

/** A schema issue, as the contract's schemas report one. */
type Issue = NonNullable<
  ReturnType<typeof LaptopProfileEditBody.safeParse>["error"]
>["issues"][number];

/** The agents a save covers: every `LaptopProfileAgent`, as Claude Code is the only one for now. */
export const AGENTS: LaptopProfileAgent[] = ["claude-code"];

/** What the form holds as typed: the orgs one per line, and the Application key's two halves. */
export type LaptopProfileDraft = {
  name: string;
  mode: LaptopProfileMode;
  orgs: string;
  host: string;
  publicKey: string;
  secretKey: string;
};

/** A field of the form a sentence can sit by, in the form's order. */
export type LaptopProfileField = "name" | "orgs" | "host" | "publicKey" | "secretKey";
export const FIELDS: readonly LaptopProfileField[] = [
  "name",
  "orgs",
  "host",
  "publicKey",
  "secretKey",
];

/** One sentence for each field with something wrong. */
export type FieldSentences = Partial<Record<LaptopProfileField, string>>;

export const NAME_TOO_LONG = `A Laptop profile's name can be at most ${LAPTOP_PROFILE_NAME_MAX} characters.`;
const NO_ORGS = "Add at least one Claude org UUID.";
const TOO_MANY_ORGS = `A Laptop profile allows at most ${LAPTOP_PROFILE_ORGS_MAX} orgs.`;
const ORG_TWICE = "List each org once.";
const notAnOrg = (line: number) => `Line ${line} isn't a Claude org UUID.`;
const BAD_HOST =
  "The Langfuse host is an https:// address with nothing after the domain, such as https://cloud.langfuse.com.";
/** The line under Save for a 400 part that names no field on screen: the server's own words never show. */
export const REFUSED_FIELDS = "Warden refused this Laptop profile. Check each field and try again.";

type KeyField = "publicKey" | "secretKey";
const KEY_WORDS: Record<KeyField, { half: string; prefix: string }> = {
  publicKey: { half: "public", prefix: "pk-lf-" },
  secretKey: { half: "secret", prefix: "sk-lf-" },
};
const addKey = (field: KeyField) =>
  `Add the ${KEY_WORDS[field].half} key (it starts ${KEY_WORDS[field].prefix}).`;
const keyForm = (field: KeyField) =>
  `The ${KEY_WORDS[field].half} key starts ${KEY_WORDS[field].prefix}, with no spaces.`;
const keyTooLong = (field: KeyField) =>
  `The ${KEY_WORDS[field].half} key can be at most ${APPLICATION_KEY_MAX} characters.`;
const isKeyField = (field: unknown): field is KeyField =>
  field === "publicKey" || field === "secretKey";

/** Whether the draft names a Langfuse host: text other than spaces. The Application key group shows only then. */
export const hasHost = (draft: LaptopProfileDraft) => draft.host.trim() !== "";

/**
 * The save's body: every field trimmed, one org per line with blank lines dropped. A blank host sends
 * `langfuseHost: null` and no Application key, whatever was typed in its fields (#1221). With a host, the key is sent
 * unless `keyStored` (an edit of a profile with a stored key) and both halves are empty, which keeps the stored key.
 * Otherwise an empty or half-filled pair is the body, which `checkLaptopProfile` then names by its empty half.
 */
export function bodyOf(draft: LaptopProfileDraft, keyStored: boolean): LaptopProfileSave {
  const body: LaptopProfileSave = {
    name: draft.name.trim(),
    agents: AGENTS,
    mode: draft.mode,
    allowedOrgs: draft.orgs
      .split(/\r?\n/)
      .map((org) => org.trim())
      .filter((org) => org !== ""),
    langfuseHost: hasHost(draft) ? draft.host.trim() : null,
  };
  if (body.langfuseHost === null) return body;
  const applicationKey = { publicKey: draft.publicKey.trim(), secretKey: draft.secretKey.trim() };
  return !keyStored || applicationKey.publicKey !== "" || applicationKey.secretKey !== ""
    ? { ...body, applicationKey }
    : body;
}

/** Each sent org's line on screen, from 1, by its place in the body: a blank line on screen isn't sent. */
const orgLines = (orgs: string) =>
  orgs.split(/\r?\n/).flatMap((line, at) => (line.trim() === "" ? [] : [at + 1]));

/** The sentences `found` adds, each field keeping the first it was given. */
function firstPerField(found: [LaptopProfileField, string][][]): FieldSentences {
  const sentences: FieldSentences = {};
  for (const [field, sentence] of found.flat()) sentences[field] ??= sentence;
  return sentences;
}

/**
 * What's wrong with the form as typed, by field: the body `bodyOf` makes, checked against the contract's schema the
 * server checks it with (`LaptopProfileEditBody` for an Edit that keeps a stored key, `LaptopProfileCreateBody`
 * otherwise: without a stored key, a host is always sent with its key, so the two answer alike). Empty when it passes.
 * A problem the form has no sentence for is left to the server, whose 400 `refusalByField` reads.
 */
export function checkLaptopProfile(draft: LaptopProfileDraft, keyStored: boolean): FieldSentences {
  const schema = keyStored ? LaptopProfileEditBody : LaptopProfileCreateBody;
  const parsed = schema.safeParse(bodyOf(draft, keyStored));
  if (parsed.success) return {};
  const lines = orgLines(draft.orgs);
  return firstPerField(parsed.error.issues.map((issue) => sentencesOf(issue, draft, lines)));
}

/** A schema issue's sentences, by the field it's at, and by what's wrong there. */
function sentencesOf(
  issue: Issue,
  draft: LaptopProfileDraft,
  lines: number[],
): [LaptopProfileField, string][] {
  const [at, next] = issue.path;
  switch (at) {
    case "name":
      return issue.code === "too_big" ? [["name", NAME_TOO_LONG]] : [];
    case "allowedOrgs": {
      if (typeof next === "number") {
        const line = lines[next];
        return line === undefined ? [] : [["orgs", notAnOrg(line)]];
      }
      if (issue.code === "too_small") return [["orgs", NO_ORGS]];
      if (issue.code === "too_big") return [["orgs", TOO_MANY_ORGS]];
      return issue.code === "custom" ? [["orgs", ORG_TWICE]] : [];
    }
    case "langfuseHost":
      return [["host", BAD_HOST]];
    case "applicationKey": {
      if (!isKeyField(next)) return [addKeyBoth("publicKey"), addKeyBoth("secretKey")];
      if (draft[next].trim() === "") return [[next, addKey(next)]];
      return [[next, issue.code === "too_big" ? keyTooLong(next) : keyForm(next)]];
    }
    default:
      return [];
  }
}

const addKeyBoth = (field: KeyField): [LaptopProfileField, string] => [field, addKey(field)];

/** A refusal's words for a field with nothing in it: `refusedBody`'s for an empty list or text, or one left out. */
const EMPTY = /^(is empty|is missing|is under 1 \w+)$/;

/**
 * The server's 400 (`refusedBody`'s `<path>: <words>` parts, joined by `; `), read into a sentence by each field it
 * names on screen, given the form as typed: `allowedOrgs.N` is the Nth org sent, named by its line on screen, and a
 * bare `applicationKey` (a host with no key, #1221) is both key fields. A field on screen takes its sentence whatever
 * the words. A part that names no field on screen (the agents, the mode, the body, a key field while the key group is
 * hidden, an org index past the lines sent) is `general`'s line under Save instead.
 */
export function refusalByField(
  words: string,
  draft: LaptopProfileDraft,
): { fields: FieldSentences; general: string | null } {
  const lines = orgLines(draft.orgs);
  let general: string | null = null;
  const found = words.split("; ").map((part) => {
    const colon = part.indexOf(":");
    const read =
      colon === -1
        ? []
        : partSentences(part.slice(0, colon), part.slice(colon + 1).trim(), draft, lines);
    if (read.length === 0) general = REFUSED_FIELDS;
    return read;
  });
  return { fields: firstPerField(found), general };
}

/**
 * Whether the server's 400 asks for a whole Application key (a bare `applicationKey` part, #1221): an Edit that kept a
 * stored key then has none to keep, as it went while the form was open.
 */
export const asksForKey = (words: string) =>
  words.split("; ").some((part) => part.startsWith("applicationKey:"));

/** A 400 part's sentences, by its path and its words. */
function partSentences(
  path: string,
  said: string,
  draft: LaptopProfileDraft,
  lines: number[],
): [LaptopProfileField, string][] {
  const [at, next, ...rest] = path.split(".");
  if (rest.length > 0) return [];
  switch (at) {
    // A field on screen in words the form has no sentence for still takes that field's other sentence, never only the
    // line under Save: the name has one, and the orgs with no index take the one a list's own check gives.
    case "name":
      return next === undefined ? [["name", NAME_TOO_LONG]] : [];
    case "allowedOrgs": {
      if (next !== undefined) {
        const line = /^\d+$/.test(next) ? lines[Number(next)] : undefined;
        return line === undefined ? [] : [["orgs", notAnOrg(line)]];
      }
      if (EMPTY.test(said)) return [["orgs", NO_ORGS]];
      if (said.startsWith("is over ")) return [["orgs", TOO_MANY_ORGS]];
      return [["orgs", ORG_TWICE]];
    }
    case "langfuseHost":
      return next === undefined ? [["host", BAD_HOST]] : [];
    case "applicationKey": {
      // The key group shows only with a host: a key field that isn't on screen takes no sentence.
      if (!hasHost(draft)) return [];
      if (next === undefined) return [addKeyBoth("publicKey"), addKeyBoth("secretKey")];
      if (!isKeyField(next)) return [];
      if (EMPTY.test(said)) return [[next, addKey(next)]];
      return [[next, said.startsWith("is over ") ? keyTooLong(next) : keyForm(next)]];
    }
    default:
      return [];
  }
}
