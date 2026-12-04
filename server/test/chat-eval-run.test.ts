// Ask Warden's eval run (spec #1072, slice 1b): `pnpm --filter @warden/server eval:chat`, which sets WARDEN_EVAL=1;
// without it, this file skips, so the server's own test run never calls a model. The variables it reads are those
// `readEvalSettings` names, local models only until slice 1c (#1082); it prints each model's pass count per split.
import { describe, inject, it } from "vitest";
import { poolAs } from "./databases.ts";
import { loadChatCases } from "./chat-eval/cases.ts";
import { runChatEval } from "./chat-eval/harness.ts";
import { readEvalSettings } from "./judge-eval/settings.ts";

/** A run of every case on a slow local model takes a while. */
const RUN_TIMEOUT_MS = 24 * 60 * 60_000;

describe.skipIf(process.env.WARDEN_EVAL !== "1")("Ask Warden's eval", () => {
  it(
    "answers each case as a seeded Team, checks and saves it",
    async () => {
      const cases = loadChatCases();
      const settings = readEvalSettings(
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
