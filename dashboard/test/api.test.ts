// The one call every route's module makes (`callWarden`) and the Team check every Team read and write goes through
// (`askAboutTeam`), tested once here rather than per page: the session token sent, the answers every route shares (the
// session ended, too many sign-in attempts with its wait, no answer), and an answer about another Team asked again,
// then read as not answering.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { askAboutTeam, callWarden } from "../src/api.ts";
import { fetchMock, json } from "./fake-api.ts";

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const getToken = async () => "session-token" as string | null;

describe("callWarden", () => {
  it("asks with the session token and no body, as a GET unless told", async () => {
    fetchMock.mockResolvedValue(json(200, {}));
    await callWarden(getToken, "/api/findings");

    const [path, init] = fetchMock.mock.calls[0]!;
    expect(path).toBe("/api/findings");
    expect(init).toStrictEqual({
      method: "GET",
      headers: { Authorization: "Bearer session-token" },
    });
  });

  it("sends a body as JSON, with its method and signal when given", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    const signal = new AbortController().signal;
    await callWarden(getToken, "/api/me/first-day", {
      method: "PUT",
      body: { hidden: true },
      signal,
    });

    const [, init] = fetchMock.mock.calls[0]!;
    expect(init).toStrictEqual({
      method: "PUT",
      headers: { Authorization: "Bearer session-token", "Content-Type": "application/json" },
      body: JSON.stringify({ hidden: true }),
      signal,
    });
  });

  it("answers the session ended, asking nothing, when Clerk has no token", async () => {
    expect(await callWarden(async () => null, "/api/findings")).toEqual({
      kind: "session-ended",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reads a 401 as the session ended", async () => {
    fetchMock.mockResolvedValue(json(401, { error: "Not signed in" }));
    expect(await callWarden(getToken, "/api/findings")).toEqual({ kind: "session-ended" });
  });

  it("reads a 429 as too many sign-in attempts, with Retry-After's whole seconds, else no wait", async () => {
    fetchMock.mockResolvedValueOnce(json(429, { error: "limit" }, { "Retry-After": "120" }));
    expect(await callWarden(getToken, "/api/findings")).toEqual({
      kind: "too-many-attempts",
      retryAfter: 120,
    });

    const noWait: Record<string, string>[] = [{}, { "Retry-After": "0" }, { "Retry-After": "1.5" }];
    for (const header of noWait) {
      fetchMock.mockResolvedValueOnce(json(429, { error: "limit" }, header));
      expect(await callWarden(getToken, "/api/findings")).toEqual({
        kind: "too-many-attempts",
        retryAfter: null,
      });
    }
  });

  it("hands a 429 back as the Response for a route with a limit of its own", async () => {
    const limited = json(429, { error: "Too many questions" }, { "Retry-After": "30" });
    fetchMock.mockResolvedValue(limited);
    expect(await callWarden(getToken, "/api/chat", { method: "POST", ownLimit: true })).toBe(
      limited,
    );
  });

  it("hands any other answer back as the Response, for the route's module to read", async () => {
    for (const status of [200, 403, 409, 500]) {
      const answer = json(status, {});
      fetchMock.mockResolvedValueOnce(answer);
      expect(await callWarden(getToken, "/api/findings")).toBe(answer);
    }
  });

  it.each<[string, () => void, () => Promise<string | null>]>([
    [
      "a fetch that throws",
      () => fetchMock.mockRejectedValue(new TypeError("Failed to fetch")),
      getToken,
    ],
    [
      "an aborted request",
      () => fetchMock.mockRejectedValue(new DOMException("aborted", "AbortError")),
      getToken,
    ],
    [
      "Clerk failing to give a token, as offline",
      () => fetchMock.mockResolvedValue(json(200, {})),
      () => Promise.reject(new Error("offline")),
    ],
  ])("reads %s as not answering", async (_, answer, token) => {
    answer();
    expect(await callWarden(token, "/api/findings")).toEqual({ kind: "not-answering" });
  });
});

describe("askAboutTeam", () => {
  type Answer = { kind: "read"; team: string | null } | { kind: "refused" };
  const aboutTeam = (answer: Answer) => (answer.kind === "read" ? answer.team : undefined);
  const asking = () => new AbortController();

  /** An `ask` that answers each of `answers` in turn, then the last again. */
  function asks(...answers: Answer[]) {
    return vi.fn(async () => (answers.length > 1 ? answers.shift()! : answers[0]!));
  }

  it("answers an answer about the Team at once, asking once", async () => {
    const ask = asks({ kind: "read", team: "org_a" });
    expect(await askAboutTeam(ask, aboutTeam, "org_a", asking().signal)).toEqual({
      kind: "read",
      team: "org_a",
    });
    expect(ask).toHaveBeenCalledOnce();
  });

  it("answers an answer that's about no Team (a refusal) as it is, asking once", async () => {
    const ask = asks({ kind: "refused" });
    expect(await askAboutTeam(ask, aboutTeam, "org_a", asking().signal)).toEqual({
      kind: "refused",
    });
    expect(ask).toHaveBeenCalledOnce();
  });

  it("asks again, a moment later, when the answer is about another Team, and answers the one about this Team", async () => {
    vi.useFakeTimers();
    const ask = asks({ kind: "read", team: "org_left" }, { kind: "read", team: "org_a" });
    const answer = askAboutTeam(ask, aboutTeam, "org_a", asking().signal);

    await vi.advanceTimersByTimeAsync(249);
    expect(ask).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(await answer).toEqual({ kind: "read", team: "org_a" });
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it("after three more answers about another Team, answers not answering, never the other Team's", async () => {
    vi.useFakeTimers();
    const ask = asks({ kind: "read", team: "org_left" });
    const answer = askAboutTeam(ask, aboutTeam, "org_a", asking().signal);

    await vi.runAllTimersAsync();
    expect(await answer).toEqual({ kind: "not-answering" });
    expect(ask).toHaveBeenCalledTimes(4);
  });

  it("after an abort during the wait, answers not answering at once, asking no more; aborted before, asks once", async () => {
    vi.useFakeTimers();
    const ask = asks({ kind: "read", team: "org_left" });
    const stopped = asking();
    stopped.abort();
    expect(await askAboutTeam(ask, aboutTeam, "org_a", stopped.signal)).toEqual({
      kind: "not-answering",
    });
    expect(ask).toHaveBeenCalledOnce();

    // Aborted while it waits, after its second ask: the wait stops there, so it answers before its 250 ms run out
    // (advancing 0 ms only lets the answer settle), and no ask goes out after the abort, even once the timers run out
    // (#1410).
    ask.mockClear();
    const stop = asking();
    const answer = askAboutTeam(ask, aboutTeam, "org_a", stop.signal);
    let answered: unknown = "still waiting";
    void answer.then((settled) => (answered = settled));
    await vi.advanceTimersByTimeAsync(250);
    expect(ask).toHaveBeenCalledTimes(2);
    stop.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(answered).toEqual({ kind: "not-answering" });
    await vi.runAllTimersAsync();
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it("takes an answer about no Team for a session with none", async () => {
    const ask = asks({ kind: "read", team: null });
    expect(await askAboutTeam(ask, aboutTeam, null, asking().signal)).toEqual({
      kind: "read",
      team: null,
    });
  });
});
