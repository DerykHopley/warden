// `fetchMe` reads /api/me's answers into what the shell shows. What the shell shows for each is AppShell.test.tsx's.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchMe } from "../src/me.ts";
import { fetchMock, json, serve } from "./fake-api.ts";

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const getToken = async () => "session-token" as string | null;

describe("fetchMe", () => {
  it("reads a 503 as Clerk unreachable, not as Warden's server not answering (#612)", async () => {
    serve({ me: () => json(503, { error: "Clerk couldn't be reached; try again" }) });
    expect(await fetchMe(getToken)).toEqual({ kind: "clerk-unreachable" });
  });

  it("reads a 500 as not answering", async () => {
    serve({ me: () => json(500, { error: "boom" }) });
    expect(await fetchMe(getToken)).toEqual({ kind: "not-answering" });
  });
});
