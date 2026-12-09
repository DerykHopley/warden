// The agent hook's changes (Guard spec, story 7): a 400 is told apart from every other refusal (#1232), as the hook has
// no typed field for it to name, so Setup shows its own line for it, never the server's words. What each refusal shows
// is Setup.test.tsx's.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { issueHookToken, setPrivacyTier } from "../src/hook.ts";
import { fetchMock, json, meIn, serve } from "./fake-api.ts";

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const getToken = async () => "session-token" as string | null;

describe("the agent hook's 400s", () => {
  it.each([
    [
      "a 400 as invalid",
      () => json(400, { error: 'privacy_tier: isn\'t "metadata"' }),
      { kind: "invalid" },
    ],
    [
      "a 500, in the server's words",
      () => json(500, { error: "Internal error" }),
      { kind: "refused", words: "Internal error" },
    ],
  ] as const)("setPrivacyTier reads %s", async (_case, answer, expected) => {
    serve({ me: meIn("org_kauri", "admin"), setPrivacyTier: answer });
    expect(await setPrivacyTier(getToken, "org_kauri", "content")).toEqual(expected);
  });

  it.each([
    [
      "a 400 as invalid",
      () => json(400, { error: "body: isn't a JSON object" }),
      { kind: "invalid" },
    ],
    [
      "a 500, in the server's words",
      () => json(500, { error: "Internal error" }),
      { kind: "refused", words: "Internal error" },
    ],
  ] as const)("issueHookToken reads %s", async (_case, answer, expected) => {
    serve({ me: meIn("org_kauri", "admin"), issueHookToken: answer });
    expect(await issueHookToken(getToken, "org_kauri")).toEqual(expected);
  });
});
