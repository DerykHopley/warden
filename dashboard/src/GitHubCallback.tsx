// `/setup/github/callback`: GitHub's callback URL (Guard spec, story 1). GitHub sends the Admin back here with a
// `code` and the `state` the sign-in left with; the attempt kept in this tab must have that state, and its verifier
// goes to Warden with the code. GitHub's code works once, so the attempt is removed before the one call, and the
// code leaves the address bar as it's read. `/setup/github/write/callback` is the write app's (#224, story 5): the
// same steps with its own kept attempt, granting write access instead of linking.
import type { LinkInstallationBody } from "@warden/contracts";
import { useEffect, useState, type ComponentType } from "react";
import { TEAM_NOT_OPENED_WAYS_OUT } from "./api.ts";
import type { PageProps } from "./App.tsx";
import {
  grantWriteAccess,
  linkInstallation,
  putBackAttempt,
  READ_APP,
  takeAttempt,
  whenToComeBack,
  WRITE_APP,
  type GrantResult,
  type LinkResult,
  type WardenApp,
} from "./github-setup.ts";
import type { MeResult } from "./me.ts";
import { confirmTeam, type TeamCheckRefused } from "./products.ts";
import { TeamRefused } from "./warden-call.tsx";

/** What Warden answers the code a callback sends. */
type CallbackAnswer = LinkResult | GrantResult;

type Outcome =
  | CallbackAnswer
  /**
   * The Team check before the send didn't confirm the Team: nothing was sent, and unless the session ended, the kept
   * attempt is used up (#709).
   */
  | TeamCheckRefused
  /**
   * The Team check got no answer, or /api/me kept naming another Team: nothing was sent, but the kept attempt is used
   * up, so only a new sign-in from Setup can finish (#669).
   */
  | { kind: "team-check-not-answering" }
  /**
   * No query from GitHub at all and no kept attempt: the page loaded again after its sign-in was finished, as the
   * browser's Back does after a success's link (#977). Nothing is sent, and nothing failed.
   */
  | { kind: "nothing-to-finish" }
  /**
   * A code or state that isn't the kept attempt's: no kept attempt, a missing code or state, or another state; or a
   * kept attempt with no query. Nothing is sent.
   */
  | { kind: "not-started-here" }
  /** GitHub's `error=access_denied`: the person cancelled on GitHub. */
  | { kind: "cancelled" }
  /** Any other GitHub `error`: its code when it reads as one (`redirect_uri_mismatch`), so an operator sees the cause. */
  | { kind: "github-refused"; error: string | null };

/**
 * The lines for a Team check before the send that didn't confirm the Team. Nothing was sent, but the kept attempt is
 * used up, so each says what wasn't `done` and to take the app's `step` again from Setup, never to try this page again
 * (#669, #709). `step` is the name the page's sign-in-didn't-start-here line gives it, so one page names it once (#766).
 * The 409's way on is another Team, a Team of one's own or an Invitation instead, as no step from Setup creates the
 * Team (#898, #966).
 */
const teamCheckLines = (done: string, step: string) => ({
  /** No answer, or /api/me kept naming another Team. */
  notAnswering: `Warden couldn't confirm your Team, so nothing was ${done}. ${step} again from Setup.`,
  /** /api/me's 429, and the link or grant call's own: its kept attempt is used up too (#742). */
  tooManySignIns: (retryAfter: number | null) =>
    `Too many tries, so nothing was ${done}. ${step} again from Setup ${whenToComeBack(retryAfter)}.`,
  /** /api/me's 409: the Organization has no Team row, as it wasn't created on Warden. */
  teamNotOpened: `This Team wasn't set up on Warden, so nothing was ${done}. ${TEAM_NOT_OPENED_WAYS_OUT}`,
});

/** What one app's callback sends, and the words that differ between the two apps. */
type Callback = {
  app: WardenApp;
  waiting: string;
  /** What a refusal says wasn't done: "linked" or "granted". */
  done: string;
  /** The step a refusal sends the person back to Setup for: "Connect" or "Grant write access" (#766). */
  step: string;
  notAnswering: string;
  /** The Team check's refusals, in this app's `done` and `step`. */
  teamCheck: ReturnType<typeof teamCheckLines>;
  /** A sign-in that didn't start here: a query that isn't this app's kept attempt's (`not-started-here`). */
  notStartedHere: string;
  send: (getToken: PageProps["getToken"], body: LinkInstallationBody) => Promise<CallbackAnswer>;
};

/** A callback whose refusal lines are built from its one `done` and `step`, so its lines can't name them two ways. */
const callbackFor = (callback: Omit<Callback, "teamCheck" | "notStartedHere">): Callback => ({
  ...callback,
  teamCheck: teamCheckLines(callback.done, callback.step),
  notStartedHere: `This GitHub sign-in didn't start here. ${callback.step} again from Setup.`,
});

const READ_CALLBACK = callbackFor({
  app: READ_APP,
  waiting: "Linking the installation…",
  done: "linked",
  step: "Connect",
  notAnswering: "Warden didn't answer; the link may not have been made.",
  send: linkInstallation,
});

const WRITE_CALLBACK = callbackFor({
  app: WRITE_APP,
  waiting: "Granting write access…",
  done: "granted",
  step: "Grant write access",
  notAnswering: "Warden didn't answer; write access may not have been granted.",
  send: grantWriteAccess,
});

/** An OAuth error code as GitHub sends one; anything else in `error` isn't shown, as it could be anyone's words. */
const ERROR_CODE = /^[a-z_]{1,64}$/;

/**
 * Reads GitHub's answer and the app's kept attempt, and sends the code when they match. The query is read and taken
 * out of the address bar before anything waits. When the session has ended, the code never reached Warden: the attempt
 * and the query are put back, so the page sends it once the person signs in again.
 */
async function finishSignIn(props: PageProps, callback: Callback): Promise<Outcome> {
  const { app } = callback;
  const search = location.search;
  const query = new URLSearchParams(search);
  history.replaceState(null, "", app.callbackPath);
  const attempt = takeAttempt(app);
  const error = query.get("error");
  if (error === "access_denied") return { kind: "cancelled" };
  if (error !== null) {
    return { kind: "github-refused", error: ERROR_CODE.test(error) ? error : null };
  }
  const code = query.get("code");
  if (attempt === undefined && code === null && query.get("state") === null) {
    return { kind: "nothing-to-finish" };
  }
  if (
    attempt === undefined ||
    code === null ||
    code === "" ||
    query.get("state") !== attempt.state
  ) {
    return { kind: "not-started-here" };
  }
  // Sent only once /api/me names the person's Team, with the token that answer was asked with (#603).
  const inTeam = await confirmTeam(props.getToken, props.me.team);
  if (inTeam.kind === "not-answering") return { kind: "team-check-not-answering" };
  const answer =
    inTeam.kind === "confirmed"
      ? await callback.send(inTeam.getToken, {
          installation_id: attempt.installationId,
          code,
          code_verifier: attempt.verifier,
        })
      : inTeam;
  // An ended session, at the Team check or at the send, never got the code to Warden.
  if (answer.kind === "session-ended") {
    putBackAttempt(attempt, app);
    history.replaceState(null, "", `${app.callbackPath}${search}`);
  }
  return answer;
}

/**
 * Each app's one sign-in for this page load, shared by every mount of its page: React running the effect twice
 * (StrictMode), or the page mounted again while the call runs, waits on the same call. An address with a query is a
 * new visit.
 */
const visits = new Map<Callback, Promise<Outcome>>();

function currentVisit(props: PageProps, callback: Callback): Promise<Outcome> {
  let visit = visits.get(callback);
  if (visit === undefined || location.search !== "") {
    visit = finishSignIn(props, callback);
    visits.set(callback, visit);
  }
  return visit;
}

export function GitHubCallbackPage(props: PageProps) {
  return <CallbackPage {...props} callback={READ_CALLBACK} />;
}

export function WriteAppCallbackPage(props: PageProps) {
  return <CallbackPage {...props} callback={WRITE_CALLBACK} />;
}

/**
 * Each callback with its page: the one table App's routing (`CALLBACK_PAGES`) and the frame's Team refusal
 * (`FrameTeamRefused`) both read, so a callback the app shows always gets its own refusal line (#788).
 */
const CALLBACKS: { callback: Callback; Page: ComponentType<PageProps> }[] = [
  { callback: READ_CALLBACK, Page: GitHubCallbackPage },
  { callback: WRITE_CALLBACK, Page: WriteAppCallbackPage },
];

/** Each callback's page, by its path, for App's routing. */
export const CALLBACK_PAGES: Record<string, ComponentType<PageProps>> = Object.fromEntries(
  CALLBACKS.map(({ callback, Page }) => [callback.app.callbackPath, Page]),
);

/** The callback at `path`, if one is. */
const callbackAt = (path: string) =>
  CALLBACKS.find(({ callback }) => callback.app.callbackPath === path)?.callback;

function CallbackPage(props: PageProps & { callback: Callback }) {
  const { callback, onSessionEnded } = props;
  const [outcome, setOutcome] = useState<Outcome | "waiting">("waiting");

  useEffect(() => {
    let live = true;
    void currentVisit(props, callback).then((answer) => {
      if (!live) return;
      setOutcome(answer);
      if (answer.kind === "session-ended") onSessionEnded();
    });
    return () => {
      live = false;
    };
    // Once per mount: GitHub's code can't be sent twice, so later changes to the props don't ask again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <>
      <h1>{callback.app.heading}</h1>
      <Said outcome={outcome} callback={callback} />
      {outcome !== "waiting" && outcome.kind !== "session-ended" && <BackToSetup />}
    </>
  );
}

/**
 * The app frame's Team refusal at `path`. The frame's own /api/me answers before a callback page mounts, so on one its
 * refusals sent nothing: its 409 says that callback's own line with Back to Setup, never to try this page again (#709,
 * #788), and a refusal the frame's `CallRefused` showed (`frameRefused`: its 429, 503 and no answer) keeps its wait or
 * Retry, as GitHub's code is still unspent, with Back to Setup under it (#793). Elsewhere, it's the frame's line alone.
 */
export function FrameTeamRefused({
  result,
  path,
  frameRefused,
}: {
  result: { kind: MeResult["kind"] };
  path: string;
  frameRefused: boolean;
}) {
  const callback = callbackAt(path);
  if (callback !== undefined && result.kind === "team-not-opened") {
    return (
      <>
        <Alert words={callback.teamCheck.teamNotOpened} />
        <BackToSetup />
      </>
    );
  }
  if (callback !== undefined && frameRefused) return <BackToSetup />;
  return <TeamRefused result={result} />;
}

function BackToSetup() {
  return (
    <p className="setup-link">
      <a href="/setup">Back to Setup</a>
    </p>
  );
}

/** A success's next step (#968), above "Back to Setup", dressed as it is. */
function SeeFindings() {
  return (
    <p className="setup-link">
      <a href="/findings">See Findings</a>
    </p>
  );
}

function Said({ outcome, callback }: { outcome: Outcome | "waiting"; callback: Callback }) {
  if (outcome === "waiting") return <p className="muted">{callback.waiting}</p>;
  switch (outcome.kind) {
    case "linked": {
      const one = outcome.repoCount === 1;
      // Only a link that started a Scan says what comes next: with no Scan, nothing will show on Findings (#968).
      return (
        <>
          <p>
            Linked installation {outcome.installationId}: {outcome.repoCount}{" "}
            {one ? "repo" : "repos"}.
            {outcome.scanStarted &&
              ` Warden is scanning ${one ? "it" : "them"} now; what it finds shows on Findings.`}
          </p>
          {outcome.scanStarted && <SeeFindings />}
        </>
      );
    }
    case "granted":
      return (
        <>
          <p>
            Write access granted through installation {outcome.installationId}. Open a Fix PR from a
            Finding's card on Findings.
          </p>
          <SeeFindings />
        </>
      );
    case "refused":
      return <Alert words={outcome.words} />;
    case "too-many-attempts":
    case "too-many-sign-ins":
      return <Alert words={callback.teamCheck.tooManySignIns(outcome.retryAfter)} />;
    case "team-not-opened":
      return <Alert words={callback.teamCheck.teamNotOpened} />;
    // No Retry: GitHub's code is spent, so a retry can't succeed, and the call may already have been made.
    case "not-answering":
      return <Alert words={callback.notAnswering} />;
    case "team-check-not-answering":
      return <Alert words={callback.teamCheck.notAnswering} />;
    // Quiet, as the waiting line is: the sign-in this page was for is already finished (#977).
    case "nothing-to-finish":
      return <p className="muted">Nothing to finish here.</p>;
    case "not-started-here":
      return <Alert words={callback.notStartedHere} />;
    case "cancelled":
      return <p>You cancelled the GitHub sign-in; nothing was {callback.done}.</p>;
    case "github-refused":
      return (
        <Alert
          words={`GitHub refused the sign-in${outcome.error === null ? "" : ` (${outcome.error})`}; nothing was ${callback.done}.`}
        />
      );
    case "session-ended":
      return null;
  }
}

function Alert({ words }: { words: string }) {
  return (
    <p className="notice" role="alert">
      {words}
    </p>
  );
}
