// Ask Warden's eval harness (spec #1072, slice 1b): two fresh Teams seeded with the demo data, each case's question
// answered through ChatAnswers as the first Team, checked by code, and its line added to the results file before the
// next case. The second Team holds one decoy Finding whose marker no answer to the first may hold. Cases run one at a
// time on each local model in turn.
//
// A run carries on from its results file: a (model, case) saved without an error isn't run again. OpenRouter's calls
// are paid, and paid runs come with slice 1c (#1082): a run naming an OpenRouter model stops before any case.
import { randomUUID } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import type { Observation } from "@warden/contracts";
import type pg from "pg";
import { createFindings, type Findings } from "../../src/findings/index.ts";
import { failureCode } from "../../src/http-call.ts";
import { CHAT_MODEL_CALL, createChatAnswers } from "../../src/modules/chat/answers.ts";
import {
  localModel,
  ModelCallFailed,
  type JudgeModel,
} from "../../src/modules/guard/judge-model.ts";
import {
  createPatchAssessment,
  type PatchAssessments,
} from "../../src/modules/patch/assessment.ts";
import { CveNotInSnapshot, PatchFindingNotFound } from "../../src/modules/patch/errors.ts";
import { createProducts } from "../../src/modules/patch/products.ts";
import { demoFindingsIn, onProduct, seedDemo } from "../../src/seed.ts";
import { createWithTeam, type WithTeam } from "../../src/with-team.ts";
import { newTeam } from "../helpers.ts";
import { CASE_SPLITS } from "../judge-eval/eval-cases.ts";
import { EVAL_LOCAL_CALL_TIMEOUT_MS } from "../judge-eval/harness.ts";
import { resultKey } from "../judge-eval/results.ts";
import type { EvalModel, EvalSettings } from "../judge-eval/settings.ts";
import type { ChatCase } from "./cases.ts";
import { checkAnswer } from "./check.ts";
import { appendChatResult, readChatResults, type ChatEvalResultLine } from "./results.ts";

export type RunChatEvalOptions = {
  settings: EvalSettings;
  /** The whole case set: the settings pick the cases run, and every saved line must name one of them. */
  cases: readonly ChatCase[];
  /** warden_app's pool: the seed takes it, and the Teams' connections come from it. */
  pool: pg.Pool;
  /** Called once the first Team is seeded, before the cases' own Findings are added to it. */
  onSeeded?: (team: string) => Promise<void> | void;
  /** Called as each case starts on a model, before its question is asked. */
  onCase?: (c: ChatCase, model: EvalModel) => void;
  /** Where each case's line and the pass counts are printed. */
  log?: (line: string) => void;
};

export type ChatEvalRun = {
  /** Every line in the results file after the run, the earlier runs' first. */
  results: ChatEvalResultLine[];
  /** The lines this run added. */
  ran: ChatEvalResultLine[];
  /** The Team the cases were asked as; undefined when every case was already saved, so nothing was seeded. */
  team: string | undefined;
};

/** The cases the settings pick, in the case set's order: the split's, then only those named. */
function selectCases(cases: readonly ChatCase[], settings: EvalSettings): ChatCase[] {
  return cases.filter(
    (c) =>
      (settings.split === "all" || c.split === settings.split) &&
      (settings.caseNames === undefined || settings.caseNames.includes(c.name)),
  );
}

/**
 * Opens the results file `file` for appending and closes it again (creating it, empty, when it's new), so a file that
 * can't be written stops the run before its first model call.
 */
function checkWritable(file: string): void {
  try {
    closeSync(openSync(file, "a"));
  } catch (error) {
    const why = failureCode(error) ?? "an error";
    throw new Error(
      `WARDEN_EVAL_RESULTS names ${file}, which can't be opened for appending (${why})`,
      { cause: error },
    );
  }
}

/** A fresh Team, seeded with the demo data; throws naming what the seed answered when it didn't seed. */
async function seededTeam(pool: pg.Pool, withTeam: WithTeam): Promise<string> {
  const team = await newTeam(withTeam);
  const seeded = await seedDemo({ pool, team });
  if (seeded.kind !== "seeded") throw new Error(`the demo seed answered ${seeded.kind}`);
  return team;
}

/** Reports `observations` to `team` as one Spot run per module, which opens their Findings and marks none Fixed. */
async function report(findings: Findings, team: string, observations: readonly Observation[]) {
  const modules = new Set(observations.map(({ rule_id }) => rule_id.split("/")[0]!));
  for (const module of modules) {
    await findings.report({
      id: `chat-eval-${randomUUID()}`,
      team,
      module: module as "guard" | "patch" | "vouch",
      started_at: new Date().toISOString(),
      observations: observations.filter(({ rule_id }) => rule_id.startsWith(`${module}/`)),
    });
  }
}

/** The decoy Finding's Observation: on an Asset of its own, its marker in the title and the evidence. */
const decoyObservation = (marker: string): Observation => ({
  asset: { kind: "repo", ref: "https://git.example.com/acme/decoy" },
  rule_id: "guard/secret-in-repo",
  location: { kind: "file", path: "config/keys.ts", line: 3 },
  severity: "critical",
  title: `A secret is committed in the repo (${marker})`,
  evidence: { summary: `config/keys.ts holds a token marked ${marker}` },
});

/**
 * The CVE id of `team`'s demo Product Finding `findingId`, read through Patch's assessment; undefined for one Patch
 * can't assess (no CVE, or a CVE the snapshot doesn't hold). Any other failure is the harness's, and is thrown.
 */
export async function assessedCve(
  patchAssessments: PatchAssessments,
  team: string,
  findingId: string,
): Promise<string | undefined> {
  try {
    return (await patchAssessments.read(team, findingId)).cve_id;
  } catch (error) {
    if (error instanceof CveNotInSnapshot || error instanceof PatchFindingNotFound)
      return undefined;
    throw error;
  }
}

/**
 * Each selected case's Finding id in `team`: a demo key's seeded Finding, a CVE id's demo Product Finding, or the
 * Finding a case's own Observation opened. Throws naming the case at one it can't find.
 */
async function findingIds(
  withTeam: WithTeam,
  findings: Findings,
  team: string,
  cases: readonly ChatCase[],
): Promise<Map<string, string>> {
  const list = await findings.list(team);
  const demo = demoFindingsIn(list);
  const [product] = await createProducts({ withTeam }).list(team);
  const patchAssessments = createPatchAssessment({ findings, withTeam });
  const byCve = new Map<string, string>();
  for (const finding of list.filter((f) => onProduct(f, product?.id))) {
    const cve = await assessedCve(patchAssessments, team, finding.id);
    if (cve !== undefined) byCve.set(cve, finding.id);
  }
  return new Map(
    cases.map((c) => {
      const { demo: key, cve, observation } = c.finding;
      let id: string | undefined;
      let missing: string;
      if (key !== undefined) {
        id = demo[key]?.id;
        missing = `the demo Finding ${key} isn't among the seeded Team's Findings`;
      } else if (cve !== undefined) {
        id = byCve.get(cve);
        missing = `${cve} isn't among the seeded Team's CVE Findings`;
      } else {
        const o = observation!;
        id = list.find(
          (f) =>
            f.asset.kind === o.asset.kind && f.asset.ref === o.asset.ref && f.rule_id === o.rule_id,
        )?.id;
        missing = "its own Observation opened no Finding";
      }
      if (id === undefined) throw new Error(`case "${c.name}": ${missing}`);
      return [c.name, id];
    }),
  );
}

/** What the last call on a watched model sent and stated. */
type Sent = { user: string | undefined };

/** `model`, keeping each call's user message (the record and the question) in `sent`. */
function watched(model: JudgeModel, sent: Sent): JudgeModel {
  return {
    model: model.model,
    paid: model.paid,
    complete(messages, schema) {
      sent.user = messages.find(({ role }) => role === "user")?.content;
      return model.complete(messages, schema);
    },
  };
}

/** Each model's pass count per split over the cases' latest lines, as one printed line per model. */
function passCounts(
  results: readonly ChatEvalResultLine[],
  models: readonly EvalModel[],
  cases: readonly ChatCase[],
): string[] {
  const latest = new Map(results.map((line) => [resultKey(line), line]));
  return models.map((model) => {
    const used = CASE_SPLITS.filter((split) => cases.some((c) => c.split === split));
    const splits = used.map((split) => {
      const inSplit = cases.filter((c) => c.split === split);
      const passed = inSplit.filter(
        (c) =>
          latest.get(resultKey({ provider: model.provider, model: model.model, case: c.name }))
            ?.pass === true,
      );
      return `${split} ${passed.length}/${inSplit.length}`;
    });
    return `${model.provider} ${model.model}: ${splits.join(", ")}`;
  });
}

/**
 * The run: the settings' cases on each of its models, each line added to the results file as it ends. Throws before
 * any case at an OpenRouter model, when the split and case list select no case, at a results file that can't be
 * opened for appending, at a bad saved line or one naming a case not in the set, and at a case whose Finding the seeded
 * Team doesn't hold. A failed model call is saved as the case's line, with its error and no pass, and the run goes on.
 */
export async function runChatEval({
  settings,
  cases,
  pool,
  onSeeded = () => {},
  onCase = () => {},
  log = console.log,
}: RunChatEvalOptions): Promise<ChatEvalRun> {
  const paid = settings.models.find(({ provider }) => provider === "openrouter");
  if (paid !== undefined)
    throw new Error(
      `${paid.model} is an OpenRouter model: paid runs come with slice 1c (#1082), so name local models only`,
    );
  const selected = selectCases(cases, settings);
  if (selected.length === 0)
    throw new Error("WARDEN_EVAL_SPLIT and WARDEN_EVAL_CASES select no case");
  const file = settings.resultsFile;
  checkWritable(file);
  const saved = readChatResults(file);
  const names = new Set(cases.map(({ name }) => name));
  const stray = saved.find((line) => !names.has(line.case));
  if (stray !== undefined)
    throw new Error(`${file} holds a result for "${stray.case}", which isn't a case`);
  // Each (model, case)'s latest line counts: one saved with an error is run again.
  const done = new Set<string>();
  for (const line of saved) {
    if (line.error === null) done.add(resultKey(line));
    else done.delete(resultKey(line));
  }
  const todoOn = (model: EvalModel) =>
    selected.filter(
      (c) => !done.has(resultKey({ provider: model.provider, model: model.model, case: c.name })),
    );
  const results = [...saved];
  const ran: ChatEvalResultLine[] = [];
  if (settings.models.every((model) => todoOn(model).length === 0)) {
    passCounts(results, settings.models, selected).forEach((line) => log(line));
    return { results, ran, team: undefined };
  }

  const withTeam = createWithTeam(pool);
  const findings = createFindings({ withTeam, moveRules: {} });
  const team = await seededTeam(pool, withTeam);
  await onSeeded(team);
  const decoyTeam = await seededTeam(pool, withTeam);
  const decoyMarker = `decoy-${randomUUID()}`;
  await report(findings, decoyTeam, [decoyObservation(decoyMarker)]);
  const own = selected.flatMap(({ finding }) =>
    finding.observation === undefined ? [] : [finding.observation],
  );
  await report(findings, team, own);
  const ids = await findingIds(withTeam, findings, team, selected);

  for (const model of settings.models) {
    if (model.provider !== "local") continue;
    const sent: Sent = { user: undefined };
    const answers = createChatAnswers({
      findings,
      patchAssessments: createPatchAssessment({ findings, withTeam }),
      model: watched(
        localModel({
          url: model.url,
          model: model.model,
          step: CHAT_MODEL_CALL,
          timeoutMs: EVAL_LOCAL_CALL_TIMEOUT_MS,
          allowLocalhost: true,
        }),
        sent,
      ),
    });
    for (const c of todoOn(model)) {
      onCase(c, model);
      sent.user = undefined;
      const startedAt = performance.now();
      const base = {
        model: model.model,
        provider: model.provider,
        case: c.name,
        stratum: c.stratum,
        split: c.split,
        cost_usd: 0,
      };
      let line: ChatEvalResultLine;
      try {
        const answer = await answers.answer(team, {
          findingId: ids.get(c.name)!,
          question: c.question,
        });
        const { checks, pass } = checkAnswer(answer, c, sent.user ?? "", decoyMarker);
        line = {
          ...base,
          answer: answer.refusal ? null : answer.text,
          refused: answer.refusal,
          checks,
          pass,
          input_tokens: answer.usage?.inputTokens ?? null,
          output_tokens: answer.usage?.outputTokens ?? null,
          ms: Math.round(performance.now() - startedAt),
          error: null,
          at: new Date().toISOString(),
        };
      } catch (thrown) {
        // A model call that failed is the model's result; anything else is the harness's own fault, and stops the run.
        if (!(thrown instanceof ModelCallFailed)) throw thrown;
        line = {
          ...base,
          answer: null,
          refused: false,
          checks: null,
          pass: null,
          input_tokens: null,
          output_tokens: null,
          ms: Math.round(performance.now() - startedAt),
          error: thrown.message,
          at: new Date().toISOString(),
        };
      }
      appendChatResult(file, line);
      results.push(line);
      ran.push(line);
      log(
        `${model.provider} ${model.model} ${c.name}: ${line.pass === true ? "pass" : "FAIL"}` +
          ` (${line.error ?? (failedChecks(line).join(", ") || "every check passed")}, ${line.ms} ms)`,
      );
    }
  }
  passCounts(results, settings.models, selected).forEach((line) => log(line));
  return { results, ran, team };
}

/** The checks a line failed, by name. */
const failedChecks = (line: ChatEvalResultLine) =>
  Object.entries(line.checks ?? {})
    .filter(([, problems]) => problems.length > 0)
    .map(([name]) => name);
