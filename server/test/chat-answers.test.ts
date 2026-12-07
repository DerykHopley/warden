// Ask Warden's answer path (spec #1072, slice 1a, stories 1 and 2) on the suite's shared database, which holds the CVE
// snapshot: the focused Finding and its CVE record are read through the asking Team's own connection, and another
// Team's Finding is never found. The model is OpenRouter, faked at its HTTP boundary: no call leaves the machine.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createFindings, FindingNotFound, type Findings } from "../src/findings/index.ts";
import { createChatAnswers } from "../src/modules/chat/answers.ts";
import { openRouterModel } from "../src/modules/guard/judge-model.ts";
import { createPatchAssessment, type PatchAssessments } from "../src/modules/patch/assessment.ts";
import { createProducts } from "../src/modules/patch/products.ts";
import { onProduct, seedDemo } from "../src/seed.ts";
import { createWithTeam, type WithTeam } from "../src/with-team.ts";
import { poolAs } from "./databases.ts";
import { completion, fakeOpenRouter } from "./fake-openrouter.ts";
import { newTeam } from "./helpers.ts";

let pool: pg.Pool;
let withTeam: WithTeam;
let findings: Findings;
let patchAssessments: PatchAssessments;
/** A Team the demo seed filled, and one with no Findings. */
let seeded: string;
let other: string;

beforeAll(async () => {
  // A seed holds one connection for its lock and uses another for its work.
  pool = poolAs("warden_app", inject("testDatabase"));
  withTeam = createWithTeam(pool);
  findings = createFindings({ withTeam, moveRules: {} });
  patchAssessments = createPatchAssessment({ findings, withTeam });
  seeded = await newTeam(withTeam);
  expect((await seedDemo({ pool, team: seeded })).kind).toBe("seeded");
  other = await newTeam(withTeam);
});

afterAll(() => pool.end());

/** The answer path on the test database, its model OpenRouter's (faked), answering every call. */
function chat() {
  const fake = fakeOpenRouter(() => completion("Upgrade to the fixed version."));
  const model = openRouterModel({
    apiKey: "sk-or-v1-test",
    model: "test/chat-model",
    fetch: fake.fetch,
  });
  return { answers: createChatAnswers({ findings, patchAssessments, model }), calls: fake.calls };
}

describe("ChatAnswers.answer on a Patch Finding (stories 1 and 2)", () => {
  it("puts the CVE record from Patch's assessment in the prompt: CVE id, NVD link, EPSS, KEV, verdict and fixed version", async () => {
    // The demo Product's CVE Findings come from the snapshot; the made-up `shop` ones (lodash and others) don't. One
    // with an EPSS score and a fixed version, so the record shows each. KEV lists no LangChain CVE.
    const [demoProduct] = await createProducts({ withTeam }).list(seeded);
    const onDemo = (await findings.list(seeded)).filter((f) => onProduct(f, demoProduct?.id));
    const assessments = await Promise.all(onDemo.map((f) => patchAssessments.read(seeded, f.id)));
    const assessment = assessments.find((a) => a.epss !== null && a.fixed_version !== null);
    expect(assessment).toBeDefined();
    const { cve_id, links, epss, kev, verdict, fixed_version } = assessment!;
    expect(kev).toBeNull();
    const { answers, calls } = chat();

    await answers.answer(seeded, {
      findingId: assessment!.finding_id,
      question: "How do I fix it?",
    });

    expect(calls).toHaveLength(1);
    const user = (calls[0]!.body.messages as { content: string }[])[1]!.content;
    expect(user).toContain(`CVE: ${cve_id}, NVD page ${links.nvd}`);
    expect(user).toContain(
      `EPSS: score ${epss!.score}, percentile ${epss!.percentile}, on ${epss!.date}`,
    );
    expect(user).toContain("KEV: not listed");
    expect(user).toContain(`Verdict for this version: ${verdict}`);
    expect(user).toContain(`Fixed version: ${fixed_version}`);
  });
});

describe("ChatAnswers.answer's Team isolation", () => {
  it.each([
    ["another Team's Finding id", async () => (await findings.list(seeded))[0]!.id],
    ["an id no Team has", () => Promise.resolve(randomUUID())],
  ])("throws FindingNotFound for %s, with no model call", async (_case, idOf) => {
    const findingId = await idOf();
    const { answers, calls } = chat();

    await expect(answers.answer(other, { findingId, question: "What is this?" })).rejects.toThrow(
      new FindingNotFound(findingId),
    );
    expect(calls).toEqual([]);
  });
});
