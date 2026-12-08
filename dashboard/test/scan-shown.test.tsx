// `useScanShown`, the Scan progress panel's read for Setup's Repo list and an Admin's Scan step on Me (spec #1275,
// stories 8 and 9). The pages' own tests show the panel on screen; these pin when a Scan counts as ended (#1390 review).
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ScanBody } from "@warden/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useScanShown } from "../src/scan-shown.ts";
import { callsTo, fetchMock, json, meIn, serve } from "./fake-api.ts";

const WEB = { kind: "repo" as const, ref: "https://github.com/acme/web" };
const scan = (state: ScanBody["state"]): ScanBody => ({
  id: "0b6f1e9c-2d1f-4c55-9a3e-7f1d2c3b4a5e",
  module: "guard",
  state,
  assets: [WEB],
  rules: ["guard/secret-in-repo"],
  queued_at: "2026-12-08T09:00:00.000Z",
  started_at: "2026-12-08T09:00:20.000Z",
  ended_at: state === "done" ? "2026-12-08T09:01:00.000Z" : null,
  progress:
    state === "done"
      ? { current: null, done: [{ asset: WEB, outcome: "read", found: 0 }] }
      : { current: WEB, done: [] },
});
/** GET /api/repos: one Repo, with `last` as its last Scan. */
const reposWith = (last: ScanBody | null) =>
  json(200, {
    repos: [
      { asset: WEB, installation_id: 42, listed_at: "2026-12-08T08:00:00.000Z", last_scan: last },
    ],
  });

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("useScanShown", () => {
  // One getToken, onSessionEnded and onEnded for every render, as a page holds them: a new one would ask again.
  const given = { getToken: async () => "session-token", onSessionEnded: vi.fn() };
  const onEnded = vi.fn();
  beforeEach(() => onEnded.mockClear());
  const renderScanShown = (team: string) =>
    renderHook(({ team }) => useScanShown({ ...given, me: { team } }, { onEnded }), {
      initialProps: { team },
    });

  it("calls onEnded once when the Scan under way ends in a listed answer", async () => {
    let last = scan("running");
    serve({ me: meIn("org_a"), repos: () => reposWith(last) });
    const hook = renderScanShown("org_a");
    await waitFor(() => expect(hook.result.current.underWay).toBe(true));

    last = scan("done");
    act(() => hook.result.current.list.refresh());

    await waitFor(() => expect(hook.result.current.shown?.state).toBe("done"));
    expect(onEnded).toHaveBeenCalledOnce();
  });

  it("doesn't count a Team switch while a Scan is under way as the Scan ending", async () => {
    let team = "org_a";
    serve({
      me: () => meIn(team)(),
      repos: () => reposWith(team === "org_a" ? scan("running") : null),
    });
    const hook = renderScanShown("org_a");
    await waitFor(() => expect(hook.result.current.underWay).toBe(true));

    team = "org_b";
    hook.rerender({ team });

    await waitFor(() => expect(callsTo("/api/repos")).toHaveLength(2));
    await waitFor(() => expect(hook.result.current.listed?.repos[0]?.last_scan).toBeNull());
    expect(onEnded).not.toHaveBeenCalled();
  });
});
