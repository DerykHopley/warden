// The header's first-day start (#945, #1358): the one small read it makes while a first day shows. Which pages the
// header shows from it are AppShell.test.tsx's; Your modules' own reads, your-modules.test.ts's.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readHeaderStart } from "../src/first-day.ts";
import { callsTo, fetchMock, json, serve } from "./fake-api.ts";

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const getToken = async () => "session-token" as string | null;

describe("readHeaderStart", () => {
  it("reads only the first day's start: GitHub connected, Repos chosen, invited, a Product, a Scan and a Finding", async () => {
    const start = {
      productAdded: true,
      scanRun: false,
      hasFinding: true,
      githubConnected: true,
      reposChosen: false,
      invited: true,
      findingsSeen: true,
      inviteSkipped: false,
    };
    serve({ firstDayStart: () => json(200, start) });

    expect(await readHeaderStart(getToken)).toEqual(start);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(callsTo("/api/me/first-day/start")).toHaveLength(1);
  });

  // Refused, never nothing started: the header then shows every page (#1360), and Me's path opens at step 1
  // (useFirstDayStart's forPath).
  it.each([
    ["refused", () => json(500, {})],
    ["answered in a shape it doesn't know", () => json(200, { productAdded: "yes" })],
    ["refused as no Team", () => json(403, { error: "No team" })],
    [
      "not answered",
      () => {
        throw new TypeError("Failed to fetch");
      },
    ],
  ])("answers not-answering for a read that's %s", async (_, firstDayStart) => {
    serve({ firstDayStart });

    expect(await readHeaderStart(getToken)).toEqual({ kind: "not-answering" });
  });

  it("answers session-ended when its session ended", async () => {
    serve({ firstDayStart: () => json(401, { error: "signed out" }) });

    expect(await readHeaderStart(getToken)).toEqual({ kind: "session-ended" });
  });
});
