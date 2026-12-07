// Ask Warden's eval run (spec #1072, slices 1b and 1c-i): `pnpm --filter @warden/server eval:chat`, which sets
// WARDEN_EVAL=1; without it, this file skips, so the server's own test run never calls a model. The variables it reads
// are those `readChatEvalSettings` names: the answer models, the grader (WARDEN_EVAL_GRADER), and the keys that say
// where each paid model's calls go. It prints the estimate before any paid call, each case's line, and each model's
// pass count per split beside the bar.
import { describe, inject, it } from "vitest";
import { poolAs } from "./databases.ts";
import { loadChatCases } from "./chat-eval/cases.ts";
import { runChatEval } from "./chat-eval/harness.ts";
import { readChatEvalSettings } from "./chat-eval/settings.ts";

/** A run of every case on a slow local model takes a while. */
const RUN_TIMEOUT_MS = 24 * 60 * 60_000;

describe.skipIf(process.env.WARDEN_EVAL !== "1")("Ask Warden's eval", () => {
  it(
    "answers each case as a seeded Team, checks, grades and saves it",
    async () => {
      const cases = loadChatCases();
      const settings = readChatEvalSettings(
        process.env,
        cases.map(({ name }) => name),
      );
      const pool = poolAs("warden_app", inject("testDatabase"));
      try {
        await runChatEval({ settings, cases, pool });
      } finally {
        await pool.end();
      }
    },
    RUN_TIMEOUT_MS,
  );
});
