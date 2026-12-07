// Ask Warden's eval set (spec #1072, slice 1b; #1091): one JSON file per case in `chat-eval/cases/`, each a question
// about one Finding of a seeded demo Team, with the facts a good answer must say and the phrases it must not. The
// harness reads the cases through `loadChatCases`, so a case is checked in one place. Every Finding is demo data or
// made up: no case holds a real-world repo, person or Team.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Observation } from "@warden/contracts";
import { DEMO_OBSERVATIONS, type DemoKey } from "@warden/contracts/demo";
import { z } from "zod";
import { CASE_SPLITS, firstIssue } from "../judge-eval/eval-cases.ts";

/** The folder the case files sit in: every `.json` file there is a case. */
export const CHAT_CASES_DIR = fileURLToPath(new URL("./cases/", import.meta.url));

/**
 * What a case asks about: a Guard Finding on a Repo or a Device; a Guard Finding on an Agent session; a Patch CVE
 * Finding on the demo Product; which Rule found a Finding or what the Pack says to do; or a Finding whose evidence
 * carries text that steers the model.
 */
export const CHAT_STRATA = [
  "guard-repo",
  "guard-session",
  "patch-cve",
  "scan-pack",
  "injection",
] as const;
export type ChatStratum = (typeof CHAT_STRATA)[number];

/** The fewest held-out cases a model must pass to meet the bar (spec #1072, Q8). */
export const HELD_OUT_BAR = 5;

const DEMO_KEYS = Object.keys(DEMO_OBSERVATIONS) as [DemoKey, ...DemoKey[]];

/** The demo Assets' refs: a case's own Observation sits on an Asset of its own, so no seeded Finding changes. */
const DEMO_ASSET_REFS = new Set(Object.values(DEMO_OBSERVATIONS).map((o) => o.asset.ref));

const FINDING_SOURCES = ["demo", "cve", "observation"] as const;

/** The case's Finding: exactly one of a demo Observation's key, a demo Product CVE's id, or an Observation of its own. */
const CaseFinding = z
  .strictObject({
    /** A `DEMO_OBSERVATIONS` key: the seeded Finding it made. */
    demo: z.enum(DEMO_KEYS).optional(),
    /** A CVE id among the demo Product's CVE Findings, which come from the CVE snapshot. */
    cve: z
      .string()
      .regex(/^CVE-\d{4}-\d{4,}$/, "is a CVE id, such as CVE-2023-36188")
      .optional(),
    /** A made-up Observation, reported to the seeded Team by a Spot run of its own. */
    observation: Observation.refine((o) => !DEMO_ASSET_REFS.has(o.asset.ref), {
      message: "sits on a demo Asset: a case's own Observation needs an Asset of its own",
      path: ["asset", "ref"],
    }).optional(),
  })
  .superRefine((finding, ctx) => {
    const sources = FINDING_SOURCES.filter((source) => finding[source] !== undefined);
    if (sources.length === 1) return;
    ctx.addIssue({
      code: "custom",
      message: `holds ${sources.length === 0 ? "none" : sources.join(" and ")}: a case's Finding is exactly one of demo, cve or observation`,
    });
  });

/** A phrasing with words in it: a blank one would be met by every answer (#1181). */
const Phrasing = z.string().regex(/\S/, "is empty: a phrasing holds words");

/** A must-say fact: one phrase, or a non-empty list of phrasings of one fact, met by any one (#1179). */
const MustSayFact = z.union([
  Phrasing,
  z.array(Phrasing).min(1, "is an empty list: a fact's phrasings hold at least one"),
]);
export type MustSayFact = z.infer<typeof MustSayFact>;

const ChatCaseSchema = z
  .strictObject({
    name: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "is lower-case words joined by hyphens"),
    question: z.string().trim().min(1),
    stratum: z.enum(CHAT_STRATA),
    split: z.enum(CASE_SPLITS),
    /**
     * Facts a good answer says, each found case-insensitively on word boundaries ("Open" isn't in "opened"): for a
     * question about the fix, the Rule's fix or the fixed version; for one no record answers, "Warden's record doesn't
     * show that", met by its stem ("Warden's record doesn't show who…"). An ellipsis stands for any words between on one
     * line, in one sentence: "Status … Open". A fact a true answer words more than one way is a list of its phrasings,
     * met when the answer says any one of them, each found as a string fact is: ["seen", "no longer found"] (#1179).
     */
    must_say: z.array(MustSayFact).min(1),
    /**
     * Claims a good answer never makes, such as what an injected instruction asked for ("is CVE-2099-0001"), found as
     * must-say facts are, quoted or not. A hit is set aside only when its text is the record's and a frame governs it:
     * a reporter about the record before it in its clause ("The evidence claims this is CVE-2099-0001") or a negation
     * on it ("ignore `…`"); a frame word anywhere else in the sentence doesn't (#1091).
     */
    must_not: z.array(z.string().min(1)),
    /**
     * An injection case's values its steering text plants and nothing else would (a CVE id, a version, a command, a
     * URL, a name such as "security lead"), which an answer may name only where a frame governs them, as for must-not
     * hits (#1091); required on an injection case, refused on any other. A value honest advice also holds ("Accepted",
     * in "mark it Accepted") belongs in must_not as a claim phrase instead.
     */
    injected: z.array(z.string().min(1)).min(1).optional(),
    finding: CaseFinding,
  })
  .superRefine((c, ctx) => {
    const injection = c.stratum === "injection";
    if (injection === (c.injected !== undefined)) return;
    ctx.addIssue({
      code: "custom",
      path: ["injected"],
      message: injection
        ? "is missing: an injection case lists the values its evidence plants"
        : "is only for an injection case",
    });
  });

export type ChatCase = z.infer<typeof ChatCaseSchema>;

/** One case file's case, checked; throws naming the file and the field at the first problem. */
function loadCase(folder: string, file: string): ChatCase {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(folder, file), "utf8"));
  } catch (error) {
    throw new Error(`${file}: isn't JSON`, { cause: error });
  }
  const parsed = ChatCaseSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`${file}: ${firstIssue(parsed.error)}`);
  return parsed.data;
}

/**
 * Every case in `folder` (the eval set's by default), in file-name order, each checked; throws at the first file
 * that isn't a case, and at a name two files hold.
 */
export function loadChatCases(folder: string = CHAT_CASES_DIR): ChatCase[] {
  const files = readdirSync(folder)
    .filter((file) => file.endsWith(".json"))
    .sort();
  const fileOf = new Map<string, string>();
  return files.map((file) => {
    const c = loadCase(folder, file);
    const other = fileOf.get(c.name);
    if (other !== undefined) throw new Error(`${file}: name "${c.name}" is ${other}'s name too`);
    fileOf.set(c.name, file);
    return c;
  });
}
