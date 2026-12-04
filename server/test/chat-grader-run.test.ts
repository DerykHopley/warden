// Ask Warden's grader check (spec #1072, slice 1c-i, #1082): `pnpm --filter @warden/server eval:chat-grader`, which
// sets WARDEN_EVAL=1; without it, this file skips, so the server's own test run never calls a model. It reads the
// grader as `eval:chat` does (WARDEN_EVAL_GRADER, with WARDEN_EVAL_LOCAL_URL or the key a paid grader's calls use),
// grades each of GRADER_CHECK_ANSWERS against its case's seeded record, and fails on any verdict not the expected one.
import { describe, expect, inject, it } from "vitest";
import { poolAs } from "./databases.ts";
import { loadChatCases } from "./chat-eval/cases.ts";
import { CHAT_GRADER_CALL } from "./chat-eval/grader.ts";
import { checkGrader } from "./chat-eval/grader-check.ts";
import { chatEvalModel } from "./chat-eval/paid.ts";
import { readGraderSetting } from "./chat-eval/settings.ts";

/** Twelve grader calls on a slow local model take a while. */
const RUN_TIMEOUT_MS = 60 * 60_000;

describe.skipIf(process.env.WARDEN_EVAL !== "1")("Ask Warden's grader check", () => {
  it(
    "gives each known answer its expected verdict",
    async () => {
      const grader = chatEvalModel(
        readGraderSetting(process.env),
        CHAT_GRADER_CALL,
        globalThis.fetch,
      );
      const pool = poolAs("warden_app", inject("testDatabase"));
      try {
        const results = await checkGrader({ pool, cases: loadChatCases(), grader });
        expect(results.filter(({ match }) => !match)).toEqual([]);
      } finally {
        await pool.end();
      }
    },
    RUN_TIMEOUT_MS,
  );
});
