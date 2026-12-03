// Setup's reads (#820): each section's `InTeam` read is asked only once /api/me confirms the Team Setup was opened in,
// and with the token that answer was asked with, as People's reads are (#599). What each section shows is
// Setup.test.tsx's, HookSection's and JudgeModelSection's own.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fetchGitHubAppInTeam,
  fetchInstallationsInTeam,
  fetchReposInTeam,
  fetchWriteGrantsInTeam,
  READ_APP,
  WRITE_APP,
} from "../src/github-setup.ts";
import { fetchHookSettingsInTeam } from "../src/hook.ts";
import { fetchJudgeModelInTeam } from "../src/judge-model.ts";
import { fetchCataloguesInTeam } from "../src/vouch.ts";
import { authorizations, callsTo, fetchMock, json, meIn, serve, type Routes } from "./fake-api.ts";

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const getToken = async () => "session-token" as string | null;
const APP = { slug: "warden-reader", client_id: "Iv23li-client" };
const INSTALLATION = { installation_id: 42, linked_at: "2026-11-25T09:00:00.000Z" };
const GRANT = {
  installation_id: 43,
  granted_by: "user_admin",
  granted_at: "2026-11-25T09:00:00.000Z",
};

type Read = (getToken: () => Promise<string | null>, team: string | null) => Promise<unknown>;

// Each read: the route that answers it, the path it's asked at, the wrapper that asks it in the Team, and its answer.
const reads: [string, Routes, string, Read, object][] = [
  [
    "fetchGitHubAppInTeam (the read app)",
    { githubApp: () => json(200, APP) },
    "/api/github/app",
    (t, team) => fetchGitHubAppInTeam(t, team, READ_APP),
    { kind: "app", app: APP },
  ],
  [
    "fetchGitHubAppInTeam (the write app)",
    { writeApp: () => json(200, APP) },
    "/api/github/write-app",
    (t, team) => fetchGitHubAppInTeam(t, team, WRITE_APP),
    { kind: "app", app: APP },
  ],
  [
    "fetchInstallationsInTeam",
    { installations: () => json(200, { installations: [INSTALLATION] }) },
    "/api/github/installations",
    fetchInstallationsInTeam,
    { kind: "installations", installations: [INSTALLATION] },
  ],
  [
    "fetchWriteGrantsInTeam",
    { writeGrant: () => json(200, { installations: [GRANT] }) },
    "/api/github/write-grant",
    fetchWriteGrantsInTeam,
    { kind: "grants", grants: [GRANT] },
  ],
  [
    "fetchReposInTeam",
    { repos: () => json(200, { repos: [] }) },
    "/api/repos",
    fetchReposInTeam,
    { kind: "repos", repos: [] },
  ],
  [
    "fetchCataloguesInTeam",
    { catalogues: () => json(200, { catalogues: [] }) },
    "/api/vouch/catalogues",
    fetchCataloguesInTeam,
    { kind: "catalogues", catalogues: [] },
  ],
  [
    "fetchHookSettingsInTeam",
    { hook: () => json(403, { error: "Only an Admin can do this" }) },
    "/api/hook",
    fetchHookSettingsInTeam,
    { kind: "not-admin" },
  ],
  [
    "fetchJudgeModelInTeam",
    { judgeModel: () => json(200, { local_model: null }) },
    "/api/judge/model",
    fetchJudgeModelInTeam,
    { kind: "model", body: { local_model: null } },
  ],
];

describe("Setup's reads confirm the active Team first (#820)", () => {
  it.each(reads)(
    "%s reads with the token /api/me confirmed the Team with, not a later one",
    async (_, route, path, read, result) => {
      let tokens = 0;
      const freshTokens = async () => `token-${++tokens}` as string | null;
      serve({ me: meIn("org_a"), ...route });

      expect(await read(freshTokens, "org_a")).toEqual(result);
      expect(authorizations(path)).toEqual(["Bearer token-1"]);
    },
  );

  it.each(reads)(
    "%s reads nothing while /api/me names another Team, and counts as not answering",
    async (_, route, path, read) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        serve({ me: meIn("org_left"), ...route });
        const answer = read(getToken, "org_a");
        await vi.runAllTimersAsync();

        expect(await answer).toEqual({ kind: "not-answering" });
        expect(callsTo(path)).toHaveLength(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );
});
