// Saving an Admin's place in their first day (#945): only the newest place waiting is sent, the Team is confirmed once,
// and each save outlives the page, so Take me there or a link never leaves it answers behind. How Me uses it is
// Me.test.tsx's.
import type { FirstDayPlace } from "@warden/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPlaceSaver } from "../src/first-day-saves.ts";
import { authorizations, callsTo, deferred, fetchMock, json, meIn, serve } from "./fake-api.ts";

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const place = (module: "guard" | "patch" | "vouch"): FirstDayPlace => ({
  at: { at: "ask", module },
  asked: [],
  started: [],
});
const PLACE = "/api/me/first-day/place";
const sent = () => callsTo(PLACE).map(([, init]) => JSON.parse(String(init?.body)).place);

/** A fresh token each time it's asked, so a test can tell which token each request carried. */
function tokens() {
  let n = 0;
  return vi.fn(async () => `token-${++n}` as string | null);
}

describe("createPlaceSaver", () => {
  it("sends only the newest place waiting behind one still sending, and answers null for each it skipped", async () => {
    const first = deferred<Response>();
    const answers = [() => first.promise];
    serve({
      me: meIn("org_a"),
      saveFirstDayPlace: (body) => (answers.shift() ?? (() => json(200, body)))(),
    });
    const saver = createPlaceSaver(tokens(), "org_a");

    const sending = saver.save(place("guard"));
    await vi.waitFor(() => expect(callsTo(PLACE)).toHaveLength(1));
    const saves = [sending, saver.save(place("patch")), saver.save(place("vouch"))];
    first.resolve(json(200, { place: place("guard") }));

    expect((await Promise.all(saves)).map((result) => result?.kind ?? null)).toEqual([
      "saved",
      null,
      "saved",
    ]);
    expect(sent()).toEqual([place("guard"), place("vouch")]);
  });

  it("confirms the Team once and sends each place with the token it confirmed, kept alive past the page", async () => {
    serve({ me: meIn("org_a"), saveFirstDayPlace: (body) => json(200, body) });
    const saver = createPlaceSaver(tokens(), "org_a");

    await saver.save(place("guard"));
    await saver.save(place("patch"));

    expect(callsTo("/api/me")).toHaveLength(1);
    expect(authorizations(PLACE)).toEqual(["Bearer token-1", "Bearer token-1"]);
    expect(callsTo(PLACE).map(([, init]) => init?.keepalive)).toEqual([true, true]);
  });

  it("confirms again and sends once more when the kept token's session ended, as Clerk's tokens expire", async () => {
    const answers = [json(200, { place: place("guard") }), json(401, { error: "expired" })];
    serve({
      me: meIn("org_a"),
      saveFirstDayPlace: (body) => answers.shift() ?? json(200, body),
    });
    const saver = createPlaceSaver(tokens(), "org_a");

    await saver.save(place("guard"));

    expect(await saver.save(place("patch"))).toEqual({ kind: "saved", place: place("patch") });
    expect(callsTo("/api/me")).toHaveLength(2);
    expect(authorizations(PLACE)).toEqual(["Bearer token-1", "Bearer token-1", "Bearer token-2"]);
  });

  it("answers session-ended when a freshly confirmed token's session ended too, and sends it only once", async () => {
    serve({ me: meIn("org_a"), saveFirstDayPlace: () => json(401, { error: "signed out" }) });
    const saver = createPlaceSaver(tokens(), "org_a");

    expect(await saver.save(place("guard"))).toEqual({ kind: "session-ended" });
    // The token confirmed at open, then the one confirmed again, each sent once (#990).
    expect(authorizations(PLACE)).toEqual(["Bearer token-1", "Bearer token-2"]);
  });

  // A reload just after an answer leaves only if the save's request has already gone: it can't still be waiting on the
  // Team check (#990).
  it("confirms the Team as soon as it's made, before any save", async () => {
    serve({ me: meIn("org_a"), saveFirstDayPlace: (body) => json(200, body) });

    createPlaceSaver(tokens(), "org_a");

    await vi.waitFor(() => expect(callsTo("/api/me")).toHaveLength(1));
    expect(callsTo(PLACE)).toHaveLength(0);
  });

  it("sends a save made once the check has answered straight away, with no further check", async () => {
    serve({ me: meIn("org_a"), saveFirstDayPlace: (body) => json(200, body) });
    const saver = createPlaceSaver(tokens(), "org_a");
    await saver.flush();
    expect(callsTo("/api/me")).toHaveLength(1);

    void saver.save(place("guard"));

    await vi.waitFor(() => expect(callsTo(PLACE)).toHaveLength(1));
    expect(fetchMock.mock.calls.map(([input]) => String(input))).toEqual(["/api/me", PLACE]);
    expect(authorizations(PLACE)).toEqual(["Bearer token-1"]);
    expect(callsTo(PLACE)[0]?.[1]?.keepalive).toBe(true);
  });

  it("asks again on the next save when the check at open was refused", async () => {
    const answers = [json(429, { error: "Too many sign-ins" })];
    serve({
      me: () => answers.shift() ?? meIn("org_a")(),
      saveFirstDayPlace: (body) => json(200, body),
    });
    const saver = createPlaceSaver(tokens(), "org_a");
    await saver.flush();
    expect(callsTo("/api/me")).toHaveLength(1);

    expect(await saver.save(place("guard"))).toEqual({ kind: "saved", place: place("guard") });
    expect(callsTo("/api/me")).toHaveLength(2);
    expect(authorizations(PLACE)).toEqual(["Bearer token-2"]);
  });

  it("finishes leaving only once every save waiting has answered", async () => {
    const answer = deferred<Response>();
    serve({ me: meIn("org_a"), saveFirstDayPlace: () => answer.promise });
    const saver = createPlaceSaver(tokens(), "org_a");
    void saver.save(place("guard"));
    let left = false;

    const leaving = saver.flush().then(() => {
      left = true;
    });
    await vi.waitFor(() => expect(callsTo(PLACE)).toHaveLength(1));
    expect(left).toBe(false);
    answer.resolve(json(200, { place: place("guard") }));
    await leaving;

    expect(left).toBe(true);
  });
});
