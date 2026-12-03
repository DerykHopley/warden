// The Team creation route's shared Discord check (#906, #908, #946): a retry waiting on a check the route stopped gets
// a fresh one when the stopped one throws, and the throw is logged. The checker is a fake whose first check throws only
// when the case says, and whose later ones answer at once; the logger is the real one, writing to a list. The route's
// own tests cover the stopped check's other endings.
import { beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "./log.ts";
import { createSharedCheck, type DiscordCheck, type DiscordChecker } from "./team-creation.ts";

const USER = "user_2b_shafi";
const SERVER_ID = "1180000000000000001";
const FRESH: DiscordCheck = { kind: "in_discord_server" };

let lines: string[] = [];
const logger = createLogger((line) => lines.push(line));
const entries = () => lines.map((line) => JSON.parse(line) as Record<string, unknown>);

beforeEach(() => {
  lines = [];
});

/** A checker whose first check waits until `fail` throws into it, and whose later ones answer `FRESH` at once. */
function failingThenFresh() {
  const signals: (AbortSignal | undefined)[] = [];
  let fail: (error: unknown) => void = () => {};
  const checker: DiscordChecker = {
    check: (_userId, _serverId, signal) => {
      signals.push(signal);
      if (signals.length > 1) return Promise.resolve(FRESH);
      return new Promise((_resolve, reject) => (fail = reject));
    },
  };
  return { checker, signals, fail: (error: unknown) => fail(error) };
}

describe("sharedCheck: a retry waiting on a stopped check", () => {
  it("gets a fresh check's answer when the stopped one throws, not the throw (#946)", async () => {
    const { checker, signals, fail } = failingThenFresh();
    const sharedCheck = createSharedCheck(logger);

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

  it("logs the stopped check's throw as an error with the user id before it starts fresh (#946, #1004)", async () => {
    const { checker, signals, fail } = failingThenFresh();
    const sharedCheck = createSharedCheck(logger);

    const stopped = sharedCheck(checker, USER, SERVER_ID);
    stopped.stop.abort();
    const retry = sharedCheck(checker, USER, SERVER_ID);
    fail(new Error("the check broke"));

    expect(await retry.answer).toEqual(FRESH);
    await expect(stopped.answer).rejects.toThrow("the check broke");
    // The retry still waits, so the fresh check the line names does start.
    expect(signals).toHaveLength(2);
    expect(entries()).toEqual([
      {
        userId: USER,
        error: expect.objectContaining({ name: "Error", message: "the check broke" }),
        severity: "ERROR",
        message: "a stopped Discord check threw; starting a fresh one",
        time: expect.any(String),
      },
    ]);
  });

  it("logs the throw once without claiming a fresh check when the retry gave up too (#1004)", async () => {
    const { checker, signals, fail } = failingThenFresh();
    const sharedCheck = createSharedCheck(logger);

    const stopped = sharedCheck(checker, USER, SERVER_ID);
    stopped.stop.abort();
    const retry = sharedCheck(checker, USER, SERVER_ID);
    retry.stop.abort();
    fail(new Error("the check broke"));

    expect(await retry.answer).toEqual({ kind: "discord_unreachable" });
    await expect(stopped.answer).rejects.toThrow("the check broke");
    expect(signals).toHaveLength(1);
    expect(entries()).toEqual([
      {
        userId: USER,
        error: expect.objectContaining({ name: "Error", message: "the check broke" }),
        severity: "ERROR",
        message: "a stopped Discord check threw; no press waits, so none starts",
        time: expect.any(String),
      },
    ]);
  });
});
