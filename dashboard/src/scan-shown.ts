// The Scan the Scan progress panel shows (spec #1275, stories 8 and 9), for Setup's Repo list and an Admin's Scan step
// on Me: the Team's Repos read (`fetchRepos`), read again every READ_AGAIN_MS while a Scan in it is under way, and the
// Scan last seen under way on this visit, which keeps its result on screen once it ends.
import type { ListedRepoBody, ScanBody } from "@warden/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import type { GetToken } from "./api.ts";
import { fetchRepos, type ReposResult } from "./github-setup.ts";
import { askInTeam } from "./products.ts";
import { useLastAnswer, useWardenCall, type WardenCall } from "./warden-call.tsx";

/** How long after each answer the repo list is read again while a listed Scan is queued or running. */
export const READ_AGAIN_MS = 5_000;

/** The Repos read's answer, or `off` while it isn't read (Me, for anyone but an Admin whose first day shows). */
export type ReposRead = ReposResult | { kind: "off" };

const OFF: ReposRead = { kind: "off" };

/** A Scan that is queued or running: none is not. */
export const scanUnderWay = (
  scan: ScanBody | null,
): scan is ScanBody & { state: "queued" | "running" } =>
  scan?.state === "queued" || scan?.state === "running";

export const isUnderWay = (repo: ListedRepoBody) => scanUnderWay(repo.last_scan);

/**
 * The Scan the progress panel shows (spec #1275, story 8). The one with `seenId` (the last seen under way on this
 * visit), as the list now answers it, once it has ended: it keeps its result on screen until a Scan queued after it is
 * under way, so an older Scan still running never takes its place. Otherwise the listed Repos' newest last Scan (by
 * `queued_at`) that is queued or running; else none.
 */
export function scanToShow(
  repos: readonly ListedRepoBody[],
  seenId: string | null,
): ScanBody | null {
  let newest: ScanBody | null = null;
  for (const { last_scan } of repos) {
    if (!scanUnderWay(last_scan)) continue;
    if (newest === null || Date.parse(last_scan.queued_at) > Date.parse(newest.queued_at)) {
      newest = last_scan;
    }
  }
  if (seenId === null || newest?.id === seenId) return newest;
  const seen = repos.find((repo) => repo.last_scan?.id === seenId)?.last_scan ?? null;
  if (seen === null || scanUnderWay(seen)) return newest;
  if (newest !== null && Date.parse(newest.queued_at) > Date.parse(seen.queued_at)) return newest;
  return seen;
}

export type ScanShown = {
  /** The Repos read, for its loading, its refusals and Retry. */
  list: WardenCall<ReposRead>;
  /** The last list read, kept on screen while a Scan in it is under way and a read again fails (`useLastAnswer`). */
  repos: ReturnType<typeof useLastAnswer<ReposRead, "repos">>;
  /** The list to show, or null while there's none (loading, refused, or `off`). */
  listed: Extract<ReposRead, { kind: "repos" }> | null;
  /** Whether any listed Repo's last Scan is queued or running. */
  underWay: boolean;
  /** The Scan the progress panel shows (`scanToShow`), or null for none. */
  shown: ScanBody | null;
};

/**
 * The Team's Repos, read only while `reading`, in the Team /api/me confirms (`askInTeam`), and the Scan the panel
 * shows. While a listed Scan is queued or running, the list is read again READ_AGAIN_MS after each answer, keeping it
 * on screen; an answer with none under way, an unreadable list with none shown, or leaving the page stops it. When a
 * listed answer shows the Scan under way ended while reading, `onEnded` is called once: it may move an Admin's
 * first-day path on. A Team switch is not an end.
 */
export function useScanShown(
  {
    getToken,
    me: { team },
    onSessionEnded,
  }: { getToken: GetToken; me: { team: string | null }; onSessionEnded: () => void },
  { reading = true, onEnded }: { reading?: boolean; onEnded?: () => void } = {},
): ScanShown {
  const ask = useCallback(
    (): Promise<ReposRead> =>
      reading ? askInTeam(getToken, team, fetchRepos) : Promise.resolve(OFF),
    [reading, getToken, team],
  );
  const list = useWardenCall<ReposRead>(ask, onSessionEnded);
  const { refresh } = list;
  // The last list read. While a Scan in it is under way, a read that fails keeps it on screen and the reading goes on.
  const repos = useLastAnswer(list, "repos");
  const listed =
    repos.last !== null && (!repos.kept || repos.last.repos.some(isUnderWay)) ? repos.last : null;
  const underWay = listed?.repos.some(isUnderWay) ?? false;
  // The Scan last seen under way on this visit: once it ends, the panel keeps showing it until the person leaves the
  // page or another Scan starts. A fresh open after it ended has seen none, so shows no panel. Noted while rendering, as
  // React's "storing information from previous renders" does, so the render that sees the Scan under way already keeps
  // it.
  const [seenId, setSeenId] = useState<string | null>(null);
  const shown = listed === null ? null : scanToShow(listed.repos, seenId);
  const underWayId = scanUnderWay(shown) ? shown.id : null;
  if (underWayId !== null && underWayId !== seenId) setSeenId(underWayId);

  useEffect(() => {
    if (!underWay) return;
    const next = setTimeout(refresh, READ_AGAIN_MS);
    return () => clearTimeout(next);
  }, [underWay, list.result, refresh]);

  // Ended only by a listed answer with none under way: a list read from scratch (a Team switch) loads first, which
  // forgets the Scan seen under way, so the new Team's list never counts as that Scan ending (#1390 review).
  const wasUnderWay = useRef(false);
  const answered = listed !== null;
  useEffect(() => {
    if (wasUnderWay.current && answered && !underWay && reading) onEnded?.();
    wasUnderWay.current = underWay;
  }, [underWay, answered, reading, onEnded]);

  return { list, repos, listed, underWay, shown };
}
