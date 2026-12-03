// The Team creation route's shared Discord check (#906, #908, #946): a retry waiting on a check the route stopped gets
// a fresh one when the stopped one throws. The checker is a fake whose first check throws only when the case says, and
// whose later ones answer at once. The route's own tests cover the stopped check's other endings.
import { describe, expect, it } from "vitest";
import { createSharedCheck, type DiscordCheck, type DiscordChecker } from "./team-creation.ts";

const USER = "user_2b_shafi";
const SERVER_ID = "1180000000000000001";
const FRESH: DiscordCheck = { kind: "in_discord_server" };

describe("sharedCheck: a retry waiting on a stopped check", () => {
  it("gets a fresh check's answer when the stopped one throws, not the throw (#946)", async () => {
    const signals: (AbortSignal | undefined)[] = [];
    let fail: (error: unknown) => void = () => {};
    const checker: DiscordChecker = {
      check: (_userId, _serverId, signal) => {
        signals.push(signal);
        if (signals.length > 1) return Promise.resolve(FRESH);
        return new Promise((_resolve, reject) => (fail = reject));
      },
    };
    const sharedCheck = createSharedCheck();

    const stopped = sharedCheck(checker, USER, SERVER_ID);
    stopped.stop.abort();
    const retry = sharedCheck(checker, USER, SERVER_ID);
    // It waits on the stopped check rather than start another beside it (#906).
    expect(signals).toHaveLength(1);
    fail(new Error("the check broke"));

    expect(await retry.answer).toEqual(FRESH);
    expect(signals.map((signal) => signal?.aborted)).toEqual([true, false]);
    await expect(stopped.answer).rejects.toThrow("the check broke");
  });
});
