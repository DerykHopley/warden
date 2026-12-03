// Connecting GitHub (Guard spec, story 1) and granting write access (#224, story 5): the calls the Setup pages make,
// GitHub's install and sign-in links for each app, and the sign-in attempt the browser keeps between leaving for GitHub
// and coming back. GitHub's sign-in uses PKCE
// (RFC 7636): a fresh verifier per attempt, sent to GitHub only as its SHA-256 challenge, and to Warden with the code.
import {
  GitHubAppBody,
  LinkedInstallationBody,
  ReadInstallationsBody,
  ReposBody,
  ScanBody,
  WriteGrantBody,
  WriteGrantsBody,
  type Asset,
  type LinkInstallationBody,
  type ListedRepoBody,
  type ReadInstallationBody,
  type StartScanBody,
} from "@warden/contracts";
import {
  callWarden,
  parsed,
  serverError,
  type GetToken,
  type Refused,
  type Schema,
  type TeamRefusal,
} from "./api.ts";
import { askInTeam, confirmTeam, type TeamCheckRefused } from "./products.ts";

/** Where the read app's sign-in attempt is kept: `sessionStorage`, this tab's only, gone when it closes. */
export const ATTEMPT_KEY = "warden.githubSignIn";
/** Where the write app's attempt is kept, apart from the read app's, so neither's sign-in is taken as the other's. */
export const WRITE_ATTEMPT_KEY = "warden.githubWriteSignIn";

/**
 * One of Warden's two GitHub apps, as the dashboard reaches it: the read app links Repo Assets (story 1), and the write
 * app grants the write access Fix PRs go through (#224, story 5). Each has its own settings route, Setup URL (its
 * Connect page, where GitHub sends an install), callback page, kept attempt, and the h1 its Connect and callback pages
 * share.
 */
export type WardenApp = {
  settingsPath: string;
  setupPath: string;
  callbackPath: string;
  attemptKey: string;
  heading: string;
};

export const READ_APP: WardenApp = {
  settingsPath: "/api/github/app",
  setupPath: "/setup/github",
  callbackPath: "/setup/github/callback",
  attemptKey: ATTEMPT_KEY,
  heading: "Connect GitHub",
};

export const WRITE_APP: WardenApp = {
  settingsPath: "/api/github/write-app",
  setupPath: "/setup/github/write",
  callbackPath: "/setup/github/write/callback",
  attemptKey: WRITE_ATTEMPT_KEY,
  heading: "Grant write access",
};

/** The id of Setup's Repos heading, where Scan now is: Findings' "Scan now" link lands on it (#342). */
export const REPOS_ANCHOR = "setup-repos";

export type GitHubAppResult =
  | { kind: "app"; app: GitHubAppBody }
  /** 503: this Warden has no settings for the app. */
  | { kind: "not-set-up" }
  /** 403: the person isn't an Admin (any more), or has no Team. */
  | { kind: "not-admin" }
  | { kind: "team-not-opened" }
  | Refused;

/**
 * `GET /api/github/app`, or the write app's `GET /api/github/write-app`; a 502 (GitHub didn't answer) is not
 * answering, as no answer is.
 */
export async function fetchGitHubApp(getToken: GetToken, app: WardenApp): Promise<GitHubAppResult> {
  const res = await callWarden(getToken, app.settingsPath);
  if (!(res instanceof Response)) return res;
  if (res.status === 503) return { kind: "not-set-up" };
  if (res.status === 403) return { kind: "not-admin" };
  if (res.status === 409) return { kind: "team-not-opened" };
  const body = await parsed(res, GitHubAppBody);
  return body === undefined ? { kind: "not-answering" } : { kind: "app", app: body };
}

/**
 * Reads an app's settings as `fetchGitHubApp` does, but only once /api/me says the session is in `team`, the Team Setup
 * was opened in, and with the token that answer was asked with (`askInTeam`): right after a Team switch Clerk can still
 * hand out a token for the Team just left, and the answer names no Team. While /api/me names another Team, or gives no
 * answer, nothing is read. Each Setup read below has an `InTeam` form the same way (#820).
 */
export const fetchGitHubAppInTeam = (getToken: GetToken, team: string | null, app: WardenApp) =>
  askInTeam(getToken, team, (confirmed) => fetchGitHubApp(confirmed, app));

/**
 * A Team's `GET path`, read by anyone in it: 403 and 409 as every page reads them, and a 2xx body parsed by `schema`
 * and handed to `answer`; a body that doesn't parse, or any other answer, is not answering.
 */
async function readForTeam<T, R>(
  getToken: GetToken,
  path: string,
  schema: Schema<T>,
  answer: (body: T) => R,
): Promise<R | TeamRefusal | Refused> {
  const res = await callWarden(getToken, path);
  if (!(res instanceof Response)) return res;
  if (res.status === 403) return { kind: "no-team" };
  if (res.status === 409) return { kind: "team-not-opened" };
  const body = await parsed(res, schema);
  return body === undefined ? { kind: "not-answering" } : answer(body);
}

export type ReposResult = { kind: "repos"; repos: ListedRepoBody[] } | TeamRefusal | Refused;

/** `GET /api/repos`: the Team's Repo Assets, each with its last Guard Scan. */
export function fetchRepos(getToken: GetToken): Promise<ReposResult> {
  return readForTeam(getToken, "/api/repos", ReposBody, (body) => ({
    kind: "repos" as const,
    repos: body.repos,
  }));
}

/** Reads the Team's repos as `fetchRepos` does, only once /api/me confirms `team` (as `fetchGitHubAppInTeam`). */
export const fetchReposInTeam = (getToken: GetToken, team: string | null) =>
  askInTeam(getToken, team, fetchRepos);

export type InstallationsResult =
  { kind: "installations"; installations: ReadInstallationBody[] } | TeamRefusal | Refused;

/** `GET /api/github/installations`: the Team's linked read-only installations, read by anyone in it (#413). */
export function fetchInstallations(getToken: GetToken): Promise<InstallationsResult> {
  return readForTeam(getToken, "/api/github/installations", ReadInstallationsBody, (body) => ({
    kind: "installations" as const,
    installations: body.installations,
  }));
}

/** Reads the linked installations as `fetchInstallations` does, only once /api/me confirms `team`. */
export const fetchInstallationsInTeam = (getToken: GetToken, team: string | null) =>
  askInTeam(getToken, team, fetchInstallations);

export type LinkResult =
  | { kind: "linked"; installationId: number; repoCount: number }
  /** 400, 403, 409, 502 or 503: nothing was linked, in the server's words. */
  | { kind: "refused"; words: string }
  | Refused;

/** The refusals whose words the server gives for a person to read. */
const SAID = new Set([400, 403, 409, 502, 503]);

/** `POST /api/github/installations`: links the installation with GitHub's `code` and the attempt's verifier. */
export async function linkInstallation(
  getToken: GetToken,
  body: LinkInstallationBody,
): Promise<LinkResult> {
  const res = await callWarden(getToken, "/api/github/installations", { method: "POST", body });
  if (!(res instanceof Response)) return res;
  if (SAID.has(res.status)) {
    return { kind: "refused", words: (await serverError(res)) ?? "Nothing was linked." };
  }
  const linked = await parsed(res, LinkedInstallationBody);
  return linked === undefined
    ? { kind: "not-answering" }
    : {
        kind: "linked",
        installationId: linked.installation_id,
        repoCount: linked.repos.length,
      };
}

export type WriteGrantsResult =
  { kind: "grants"; grants: WriteGrantBody[] } | TeamRefusal | Refused;

/** `GET /api/github/write-grant`: the Team's write grants, read by anyone in it (#224, story 5). */
export function fetchWriteGrants(getToken: GetToken): Promise<WriteGrantsResult> {
  return readForTeam(getToken, "/api/github/write-grant", WriteGrantsBody, (body) => ({
    kind: "grants" as const,
    grants: body.installations,
  }));
}

/** Reads the write grants as `fetchWriteGrants` does, only once /api/me confirms `team`. */
export const fetchWriteGrantsInTeam = (getToken: GetToken, team: string | null) =>
  askInTeam(getToken, team, fetchWriteGrants);

export type GrantResult =
  /** 201 for a new grant, 200 for one the Team already held. */
  | { kind: "granted"; installationId: number }
  /** 400, 403, 409, 502 or 503: nothing was granted, in the server's words. */
  | { kind: "refused"; words: string }
  | Refused;

/** `POST /api/github/write-installations`: grants write access through the installation, as `linkInstallation` links. */
export async function grantWriteAccess(
  getToken: GetToken,
  body: LinkInstallationBody,
): Promise<GrantResult> {
  const res = await callWarden(getToken, "/api/github/write-installations", {
    method: "POST",
    body,
  });
  if (!(res instanceof Response)) return res;
  if (SAID.has(res.status)) {
    return { kind: "refused", words: (await serverError(res)) ?? "Nothing was granted." };
  }
  const grant = await parsed(res, WriteGrantBody);
  return grant === undefined
    ? { kind: "not-answering" }
    : { kind: "granted", installationId: grant.installation_id };
}

export type ScanStartResult =
  /** 202: the Scan queued, as the server stored it. */
  | { kind: "started"; scan: ScanBody }
  /**
   * 400, 503 or another 5xx: no Scan started, in the server's words. `listChanged` when the list may have: a 400 can
   * answer a list gone stale, and a 502's or an unexpected 5xx's Scan may be stored failed. A 503 stores nothing.
   */
  | { kind: "refused"; words: string; listChanged: boolean }
  /** 403: the person isn't a Lead or an Admin (any more). */
  | { kind: "forbidden" }
  | { kind: "team-not-opened" }
  | Refused;

const NOT_STARTED = "Warden couldn't start the Scan.";

/**
 * `POST /api/scans`: starts one Guard Scan of `assets`. Any other answer below 500, or a 202 whose Scan doesn't parse,
 * is not answering, as no answer is.
 */
export async function scanRepos(getToken: GetToken, assets: Asset[]): Promise<ScanStartResult> {
  const body: StartScanBody = { module: "guard", assets };
  const res = await callWarden(getToken, "/api/scans", { method: "POST", body });
  if (!(res instanceof Response)) return res;
  if (res.status === 202) {
    const scan = await parsed(res, ScanBody);
    return scan === undefined ? { kind: "not-answering" } : { kind: "started", scan };
  }
  if (res.status === 403) return { kind: "forbidden" };
  if (res.status === 409) return { kind: "team-not-opened" };
  if (res.status === 400 || res.status >= 500) {
    const words = (await serverError(res)) ?? NOT_STARTED;
    return { kind: "refused", words, listChanged: res.status !== 503 };
  }
  return { kind: "not-answering" };
}

/**
 * Starts a Scan as `scanRepos` does, but only once /api/me says the session is in `team`, the Team Setup was opened
 * in, and with the token that answer was asked with (`confirmTeam`), as a Catalogue switch is sent: a Scan is never
 * started with a token for the Team just left. While /api/me names another Team, or gives no answer, nothing is sent.
 */
export async function scanReposInTeam(
  getToken: GetToken,
  team: string | null,
  assets: Asset[],
): Promise<ScanStartResult | TeamCheckRefused> {
  const inTeam = await confirmTeam(getToken, team);
  if (inTeam.kind !== "confirmed") return inTeam;
  return scanRepos(inTeam.getToken, assets);
}

/**
 * An app's install page on GitHub; GitHub sends the Admin back to the app's Setup URL, `/setup/github` for the read
 * app and `/setup/github/write` for the write app.
 */
export const installUrl = (slug: string) =>
  `https://github.com/apps/${encodeURIComponent(slug)}/installations/new`;

/**
 * GitHub's sign-in for an app, with PKCE (S256). Its `redirect_uri` is this page's own origin plus the app's callback
 * path, so a sign-in started on an owner preview comes back to the preview, where this tab's attempt is kept (#275).
 * GitHub accepts it only when it's one of the app's registered callback URLs; otherwise it refuses with
 * `redirect_uri_mismatch`. GitHub's docs don't say where a GitHub App's refusal lands: on GitHub, or on one of the
 * app's registered callback pages (the live dashboard's or a preview's), which shows the code.
 */
export function signInUrl(
  clientId: string,
  state: string,
  codeChallenge: string,
  app: WardenApp,
): string {
  const url = new URL("https://github.com/login/oauth/authorize");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set(
    "redirect_uri",
    new URL(app.callbackPath, window.location.origin).toString(),
  );
  return url.toString();
}

/** An installation id from GitHub's Setup URL: a positive whole number, or undefined for anything else. */
export function installationIdFrom(value: string | null): number | undefined {
  if (value === null || !/^[1-9][0-9]*$/.test(value)) return undefined;
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : undefined;
}

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

/** 32 random bytes, base64url: 43 characters, as RFC 7636 4.1 recommends for a verifier. A state is made the same way. */
export const randomToken = () => base64url(crypto.getRandomValues(new Uint8Array(32)));

/** A verifier's S256 challenge: its SHA-256, base64url (RFC 7636 4.2). */
export async function challengeOf(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

/** One GitHub sign-in, kept in this tab between leaving for GitHub and coming back. */
export type SignInAttempt = { state: string; verifier: string; installationId: number };

/**
 * Starts an attempt for `installationId` with `app`: keeps a fresh verifier and state under the app's key, and answers
 * GitHub's sign-in URL.
 */
export async function startSignIn(
  clientId: string,
  installationId: number,
  app: WardenApp,
): Promise<string> {
  const attempt: SignInAttempt = { state: randomToken(), verifier: randomToken(), installationId };
  sessionStorage.setItem(app.attemptKey, JSON.stringify(attempt));
  return signInUrl(clientId, attempt.state, await challengeOf(attempt.verifier), app);
}

/**
 * The app's kept attempt, removed as it's read: GitHub's code works once, so an attempt is used once. The other app's
 * attempt is never read.
 */
export function takeAttempt(app: WardenApp): SignInAttempt | undefined {
  let stored: string | null;
  try {
    stored = sessionStorage.getItem(app.attemptKey);
    sessionStorage.removeItem(app.attemptKey);
  } catch {
    return undefined;
  }
  if (stored === null) return undefined;
  try {
    const value = JSON.parse(stored) as Partial<SignInAttempt>;
    if (
      typeof value.state === "string" &&
      typeof value.verifier === "string" &&
      typeof value.installationId === "number"
    ) {
      return { state: value.state, verifier: value.verifier, installationId: value.installationId };
    }
  } catch {
    // Not JSON: no attempt.
  }
  return undefined;
}

/**
 * Keeps a taken attempt again, for an attempt whose code never reached Warden (the session had ended), so the callback
 * can link with it once the person signs in again. Storage that refuses it leaves Connect again from Setup.
 */
export function putBackAttempt(attempt: SignInAttempt, app: WardenApp): void {
  try {
    sessionStorage.setItem(app.attemptKey, JSON.stringify(attempt));
  } catch {
    // Nothing kept: the callback says the sign-in didn't start here.
  }
}

/** When a 429 says to come back: "in 2 min", from its Retry-After in seconds; "later" without one. */
export const whenToComeBack = (retryAfter: number | null) =>
  retryAfter === null ? "later" : `in ${Math.ceil(retryAfter / 60)} min`;

/** "Too many tries: try again in 2 min", or "try again later" without a Retry-After. */
export const tooManyTries = (retryAfter: number | null) =>
  `Too many tries: try again ${whenToComeBack(retryAfter)}`;
