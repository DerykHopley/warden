// `useLastAnswer`, the one place a page keeps the last good answer of a `useWardenCall` through a failed refresh (#698),
// and `useTeamRead`, the one way Setup's sections read their Team (#820). Their pages' own tests (Setup's sections,
// People's members list) show them on screen; these pin the rules themselves.
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GetToken } from "../src/api.ts";
import { useLastAnswer, useTeamRead, useWardenCall, type WardenCall } from "../src/warden-call.tsx";
import { fetchMock, meIn, serve } from "./fake-api.ts";

type Answer = { kind: "items"; items: string[] } | { kind: "not-answering" };

const ITEMS: Answer = { kind: "items", items: ["a"] };
const REFUSED: Answer = { kind: "not-answering" };

/** A call whose result the test sets, as `useWardenCall`'s would change. */
function renderLastAnswer(first: Answer | "loading") {
  let result = first;
  const call: Pick<WardenCall<Answer>, "result" | "setResult"> = {
    get result() {
      return result;
    },
    setResult: (update) => {
      result = update(result);
    },
  };
  const hook = renderHook(() => useLastAnswer({ ...call }, "items"));
  const answer = (next: Answer | "loading") => {
    result = next;
    hook.rerender();
  };
  return { hook, answer, read: () => result };
}

describe("useLastAnswer", () => {
  it("is the call's answer of its kind, and nothing while the call loads", () => {
    const { hook, answer } = renderLastAnswer("loading");
    expect(hook.result.current.last).toBeNull();
    answer(ITEMS);
    expect(hook.result.current.last).toBe(ITEMS);
  });

  it("keeps the last answer of its kind through a refresh that's refused", () => {
    const { hook, answer } = renderLastAnswer(ITEMS);
    answer(REFUSED);
    expect(hook.result.current.last).toBe(ITEMS);
  });

  it("says it's kept only while the call's own result is something else", () => {
    const { hook, answer } = renderLastAnswer("loading");
    expect(hook.result.current.kept).toBe(false);
    answer(ITEMS);
    expect(hook.result.current.kept).toBe(false);
    answer(REFUSED);
    expect(hook.result.current.kept).toBe(true);
    answer(ITEMS);
    expect(hook.result.current.kept).toBe(false);
  });

  it("drops the kept answer once the call loads again (a Retry from scratch, a new ask)", () => {
    const { hook, answer } = renderLastAnswer(ITEMS);
    answer("loading");
    answer(REFUSED);
    expect(hook.result.current.last).toBeNull();
  });

  it("gives a change made with its setResult to the kept answer too, so it shows under a refusal", () => {
    const { hook, answer, read } = renderLastAnswer(ITEMS);
    answer(REFUSED);
    act(() =>
      hook.result.current.setResult((old) =>
        old !== "loading" && old.kind === "items" ? { ...old, items: ["b"] } : old,
      ),
    );
    hook.rerender();
    expect(read()).toBe(REFUSED);
    expect(hook.result.current.last).toEqual({ kind: "items", items: ["b"] });
  });
});

describe("useWardenCall's answers (#1395)", () => {
  it("counts each answer, the same one twice in a row too", async () => {
    // One `call` and one `onSessionEnded` for every render, as a page holds them: new ones would ask again.
    const call = vi.fn(async () => REFUSED);
    const onSessionEnded = vi.fn();
    const hook = renderHook(() => useWardenCall(call, onSessionEnded));
    expect(hook.result.current.answers).toBe(0);
    await waitFor(() => expect(hook.result.current.answers).toBe(1));

    act(() => hook.result.current.refresh());

    await waitFor(() => expect(hook.result.current.answers).toBe(2));
    expect(hook.result.current.result).toBe(REFUSED);
  });
});

describe("useTeamRead (#820)", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** A read that answers with the token it was handed, so a test sees which one that was. */
  const read = vi.fn(async (getToken: GetToken) => ({ kind: "read", token: await getToken() }));
  beforeEach(() => {
    read.mockClear();
  });
  // One `onSessionEnded` for every render, as a page holds it: a new one would ask again.
  const renderTeamRead = (getToken: GetToken) => {
    const given = { getToken, me: { team: "org_a" }, onSessionEnded: vi.fn() };
    return renderHook(() => useTeamRead(read, given));
  };

  it("reads with the token /api/me confirmed the Team with, not a later one", async () => {
    let tokens = 0;
    serve({ me: meIn("org_a") });

    const hook = renderTeamRead(async () => `token-${++tokens}`);

    await waitFor(() =>
      expect(hook.result.current.result).toEqual({ kind: "read", token: "token-1" }),
    );
    expect(read).toHaveBeenCalledOnce();
  });

  it("reads nothing while /api/me names another Team, and counts as not answering", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    serve({ me: meIn("org_left") });

    const hook = renderTeamRead(async () => "session-token");
    await act(() => vi.runAllTimersAsync());

    expect(hook.result.current.result).toEqual({ kind: "not-answering" });
    expect(read).not.toHaveBeenCalled();
  });
});
