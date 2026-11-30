// GitHub's links and the PKCE sign-in attempt, below the pages: the challenge is RFC 7636's S256, a verifier is 43
// characters, an installation id is a positive whole number, and a kept attempt is read once. Then Scan now's POST
// (#381), sent only with a token /api/me says is in the Team Setup was opened in, as a Catalogue switch is.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ATTEMPT_KEY,
  challengeOf,
  installationIdFrom,
  installUrl,
  putBackAttempt,
  randomToken,
  READ_APP,
  scanReposInTeam,
  startSignIn,
  takeAttempt,
  tooManyTries,
  WRITE_APP,
  WRITE_ATTEMPT_KEY,
} from "../src/github-setup.ts";
import { callsTo, fetchMock, json, serve } from "./fake-api.ts";

afterEach(() => {
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

describe("challengeOf", () => {
  it("answers RFC 7636's own example: the verifier's SHA-256, base64url", async () => {
    expect(await challengeOf("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
  });
});

describe("randomToken", () => {
  it("is 43 base64url characters, fresh each time", () => {
    const a = randomToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(randomToken()).not.toBe(a);
  });
});

describe("installationIdFrom", () => {
  it.each([
    ["42", 42],
    ["1", 1],
    [null, undefined],
    ["", undefined],
    ["abc", undefined],
    ["0", undefined],
    ["-3", undefined],
    ["4.2", undefined],
    ["042", undefined],
    ["99999999999999999999", undefined],
  ])("reads %j as %j", (value, id) => {
    expect(installationIdFrom(value)).toBe(id);
  });
});

it("builds the install link from the slug", () => {
  expect(installUrl("warden-reader")).toBe(
    "https://github.com/apps/warden-reader/installations/new",
  );
});

describe("startSignIn and takeAttempt", () => {
  it("keeps the attempt and answers GitHub's sign-in URL with its state, S256 challenge and this origin's callback", async () => {
    const url = new URL(await startSignIn("Iv23li-client", 42, READ_APP));

    const kept = JSON.parse(sessionStorage.getItem(ATTEMPT_KEY)!) as Record<string, unknown>;
    expect(`${url.origin}${url.pathname}`).toBe("https://github.com/login/oauth/authorize");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: "Iv23li-client",
      state: kept.state,
      code_challenge: await challengeOf(kept.verifier as string),
      code_challenge_method: "S256",
      redirect_uri: `${window.location.origin}/setup/github/callback`,
    });
    expect(kept.installationId).toBe(42);
  });

  it("answers the kept attempt once, then none", async () => {
    await startSignIn("Iv23li-client", 42, READ_APP);

    expect(takeAttempt(READ_APP)).toMatchObject({ installationId: 42 });
    expect(takeAttempt(READ_APP)).toBeUndefined();
    expect(sessionStorage.getItem(ATTEMPT_KEY)).toBeNull();
  });

  it("answers none for a kept value that isn't an attempt", () => {
    sessionStorage.setItem(ATTEMPT_KEY, "not json");
    expect(takeAttempt(READ_APP)).toBeUndefined();
  });
});

describe("the write app's sign-in (#224, story 5)", () => {
  it("keeps its attempt under its own key, leaves ATTEMPT_KEY untouched, and sends this origin's write callback", async () => {
    sessionStorage.setItem(ATTEMPT_KEY, "the read app's attempt");
    const url = new URL(await startSignIn("Iv23li-writer", 42, WRITE_APP));

    expect(WRITE_ATTEMPT_KEY).not.toBe(ATTEMPT_KEY);
    const kept = JSON.parse(sessionStorage.getItem(WRITE_ATTEMPT_KEY)!) as Record<string, unknown>;
    expect(`${url.origin}${url.pathname}`).toBe("https://github.com/login/oauth/authorize");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: "Iv23li-writer",
      state: kept.state,
      code_challenge: await challengeOf(kept.verifier as string),
      code_challenge_method: "S256",
      redirect_uri: `${window.location.origin}/setup/github/write/callback`,
    });
    expect(kept.installationId).toBe(42);
    expect(sessionStorage.getItem(ATTEMPT_KEY)).toBe("the read app's attempt");
  });

  it("takes only its own app's attempt: neither app reads the other's", async () => {
    await startSignIn("Iv23li-writer", 42, WRITE_APP);

    expect(takeAttempt(READ_APP)).toBeUndefined();
    expect(takeAttempt(WRITE_APP)).toMatchObject({ installationId: 42 });

    await startSignIn("Iv23li-client", 7, READ_APP);
    expect(takeAttempt(WRITE_APP)).toBeUndefined();
    expect(takeAttempt(READ_APP)).toMatchObject({ installationId: 7 });
  });

  it("puts a taken attempt back under its own app's key", () => {
    const attempt = { state: "s", verifier: "v".repeat(43), installationId: 42 };
    putBackAttempt(attempt, WRITE_APP);

    expect(sessionStorage.getItem(ATTEMPT_KEY)).toBeNull();
    expect(takeAttempt(WRITE_APP)).toEqual(attempt);
  });
});

it.each([
  [120, "Too many tries: try again in 2 min"],
  [61, "Too many tries: try again in 2 min"],
  [null, "Too many tries: try again later"],
])("words a 429 with Retry-After %j as %j", (retryAfter, words) => {
  expect(tooManyTries(retryAfter)).toBe(words);
});

describe("scanReposInTeam (#381)", () => {
  const ASSETS = [{ kind: "repo" as const, ref: "https://github.com/acme/web" }];
  const SCAN = {
    id: "0b6f1e9c-2d1f-4c55-9a3e-7f1d2c3b4a5e",
    module: "guard",
    state: "queued",
    assets: ASSETS,
    rules: ["guard/secret-in-repo"],
    queued_at: "2026-11-25T09:00:00.000Z",
    started_at: null,
    ended_at: null,
  };
  const getToken = async () => "session-token" as string | null;
  const inTeam =
    (team = "org_a") =>
    () =>
      json(200, { userId: "user_1", team, role: "lead", level: "quick" });

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });

  it("sends the POST with the token /api/me confirmed the Team with", async () => {
    let tokens = 0;
    const freshTokens = async () => `token-${++tokens}` as string | null;
    serve({ me: inTeam(), startScan: () => json(202, SCAN) });

    expect(await scanReposInTeam(freshTokens, "org_a", ASSETS)).toEqual({
      kind: "started",
      scan: SCAN,
    });
    expect(callsTo("/api/scans")).toHaveLength(1);
    const init = callsTo("/api/scans")[0]?.[1];
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer token-1");
  });

  it("while /api/me names another Team, sends no POST and counts as not answering", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      serve({ me: inTeam("org_left"), startScan: () => json(202, SCAN) });
      const answer = scanReposInTeam(getToken, "org_a", ASSETS);
      await vi.runAllTimersAsync();

      expect(await answer).toEqual({ kind: "not-answering" });
      expect(callsTo("/api/scans")).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("hands back the Team check's own refusals: too many sign-ins, a Team not opened", async () => {
    serve({ me: () => json(429, {}, { "Retry-After": "30" }) });
    expect(await scanReposInTeam(getToken, "org_a", ASSETS)).toEqual({
      kind: "too-many-sign-ins",
      retryAfter: 30,
    });
    serve({ me: () => json(409, { error: "not opened" }) });
    expect(await scanReposInTeam(getToken, "org_a", ASSETS)).toEqual({
      kind: "team-not-opened",
    });
    expect(callsTo("/api/scans")).toHaveLength(0);
  });
});
