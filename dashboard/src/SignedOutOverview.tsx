// What a signed-out person sees (spec #845, stories 1 and 2). The signed-out overview: "Sign in with GitHub", "Google"
// and "Discord" (#1721) and a link to the email form, then what each of Warden's installs sees, changes and sends where
// (INSTALL_CARDS), folded in a disclosure (#1536). Not the Overview page (`/overview`), which is a signed-in Team's.
// Also the email form, which an invitation's link opens at once, and the page each provider's sign-in comes back to.
import { HandleSSOCallback, SignIn, useClerk, useSignIn } from "@clerk/react";
import { isClerkAPIResponseError } from "@clerk/react/errors";
import { useEffect, useId, useRef, useState } from "react";
import { AccountDeletedNotice } from "./FinishUp.tsx";
import { DATA_DOC_URL, INSTALL_CARDS, type InstallCard } from "./install-cards.ts";
import { CREATED_LANDING } from "./landing.ts";
import { ShieldMark } from "./marks.tsx";
import { goTo } from "./navigate.ts";
import {
  emailSignInAt,
  forgetReturnPath,
  keepReturnPath,
  keptReturnPath,
  returnLineOf,
  SSO_CALLBACK_PATH,
} from "./return-path.ts";
import { waitsOnTeamTask } from "./session-task.ts";

export { SSO_CALLBACK_PATH };

/** The email form's address at `/`: a real one, so a reload keeps Clerk's form. */
export const EMAIL_SIGN_IN = emailSignInAt("/");

/**
 * The providers Warden's own sign-in buttons start, in the page's order (#1721): the list is fixed here, not read from
 * Clerk, so the buttons stay Warden's. Each must be turned on in the Clerk instance, or its start fails.
 */
export const SSO_PROVIDERS = [
  { name: "GitHub", strategy: "oauth_github" },
  { name: "Google", strategy: "oauth_google" },
  { name: "Discord", strategy: "oauth_discord" },
] as const satisfies readonly { name: string; strategy: SSOStrategy }[];

/** The strategies Clerk's `sso` takes (@clerk/react names no type for them). */
type SSOStrategy = Parameters<ReturnType<typeof useSignIn>["signIn"]["sso"]>[0]["strategy"];

type SSOProvider = (typeof SSO_PROVIDERS)[number];

/** The line under the sign-in buttons when a provider's start fails. */
export const signInFailed = (provider: string) =>
  `${provider} sign-in couldn't start. Try again, or sign in with email.`;

const SESSION_ENDED = "Your session has ended: sign in again";

/** The query key that carries an invitation's ticket, on the link Clerk sends an invitee back with (#636). */
const INVITATION_TICKET = "__clerk_ticket";

/**
 * Whether the address opens the email form: its own query (`sign-in=email`), or an invitation's link, which Clerk
 * sends back with `__clerk_ticket` and `__clerk_status` (#636), so a new person signs up on Warden's origin.
 */
export function opensEmailForm(search: string): boolean {
  const query = new URLSearchParams(search);
  return (
    query.get("sign-in") === "email" || query.has(INVITATION_TICKET) || query.has("__clerk_status")
  );
}

/**
 * Whether the email form, opened at an address with this query, gives its h1 a link to `/` (#1292): not when an
 * invitation's ticket (`__clerk_ticket`) opened it, as following the link would drop the ticket and strand the invitee
 * (#1338). Read once, from the address the form opened at: Clerk strips the ticket once it has used it.
 */
export function emailFormLinksHome(search: string): boolean {
  return !new URLSearchParams(search).has(INVITATION_TICKET);
}

/**
 * `returnPath` is where either sign-in comes back to: the address the signed-out page opened at (`returnPathOf`), so
 * a deep link survives signing in (#892).
 */
export function SignedOutOverview({
  sessionEnded,
  returnPath,
  accountDeleted = false,
}: {
  sessionEnded: boolean;
  returnPath: string;
  /** Signed out of an account just deleted (#1725): a notice says so, with what's left to do on each laptop. */
  accountDeleted?: boolean;
}) {
  const returnLine = returnLineOf(returnPath);
  return (
    <div className="signed-out-frame">
      {/* The landing page's bar with only its mark, a link home (#1339): this page is the sign-in. */}
      <header className="landing-bar">
        <a className="landing-mark signed-out-home" href="/">
          <ShieldMark />
          Warden
        </a>
      </header>
      <main className="page signed-out">
        <h1>Sign in to Warden</h1>
        <p className="signed-out-lede">
          Warden keeps the software your Team builds with AI coding agents safe, and proves it at an
          audit.
        </p>
        {returnLine !== null && <p className="muted signed-out-return">{returnLine}</p>}
        {sessionEnded && <p className="notice">{SESSION_ENDED}</p>}
        {accountDeleted && <AccountDeletedNotice />}
        <SSOSignIn returnPath={returnPath} />
        <p className="email-sign-in">
          <a href={emailSignInAt(returnPath)}>Sign in with email</a>
        </p>
        <details className="install-cards-more">
          <summary>What each install sees, changes and sends</summary>
          <div className="install-cards">
            {INSTALL_CARDS.map((card) => (
              <InstallCardView key={card.name} card={card} />
            ))}
          </div>
        </details>
      </main>
    </div>
  );
}

function InstallCardView({ card }: { card: InstallCard }) {
  const heading = useId();
  return (
    <section className="install-card" aria-labelledby={heading}>
      <h2 id={heading}>{card.name}</h2>
      <dl>
        <dt>Sees</dt>
        <dd>{card.sees}</dd>
        <dt>Changes</dt>
        <dd>{card.changes}</dd>
        <dt>Leaves for</dt>
        <dd>
          {card.leavesLines.length === 1 ? (
            card.leavesLines[0]
          ) : (
            <ul className="install-card-leaves">
              {card.leavesLines.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          )}
        </dd>
      </dl>
      <p className="install-card-link">
        <a href={DATA_DOC_URL}>What leaves the machine</a>
      </p>
    </section>
  );
}

/**
 * Warden's own sign-in buttons, one per provider in `SSO_PROVIDERS` (#1721), each starting Clerk's sign-in for it,
 * which leaves for the provider once it answers without an error: the pressed button stays busy until the page goes,
 * or comes back from the back/forward cache, and the others start nothing meanwhile (`aria-disabled`), so one sign-in
 * starts at a time. An error, or a throw (that provider's connection off in Clerk, a lost connection), is one line
 * under the buttons naming the provider, and every button is ready again. A session made comes back to `returnPath`;
 * one that needs more comes back to `/sso-callback`, which reads the return path this keeps in the tab. A refusal
 * because Clerk already holds a session (`session_exists`) takes the person on with that session instead
 * (`continueHeldSession`).
 */
function SSOSignIn({ returnPath }: { returnPath: string }) {
  const { signIn } = useSignIn();
  const clerk = useClerk();
  const [busy, setBusy] = useState<SSOProvider | null>(null);
  const [failed, setFailed] = useState<SSOProvider | null>(null);
  // State lags a render behind a quick second press; the ref doesn't, so that press starts nothing.
  const starting = useRef(false);

  // Back from the provider, the browser may restore this page from its back/forward cache just as it left: busy, so
  // no button would start anything. A restored page is one that never left, so the buttons are ready again.
  useEffect(() => {
    function onPageShow(event: PageTransitionEvent) {
      if (!event.persisted) return;
      starting.current = false;
      setBusy(null);
      setFailed(null);
    }
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  async function start(provider: SSOProvider) {
    if (starting.current) return;
    starting.current = true;
    setBusy(provider);
    setFailed(null);
    let failure: unknown;
    keepReturnPath(returnPath);
    try {
      // Paths, as Clerk's own custom-flow guide passes them: Clerk resolves them on Warden's origin.
      const { error } = await signIn.sso({
        strategy: provider.strategy,
        redirectUrl: returnPath,
        redirectCallbackUrl: SSO_CALLBACK_PATH,
      });
      if (error == null) return;
      failure = error;
    } catch (error) {
      // A throw is a sign-in that didn't start, as an error answer is.
      failure = error;
    }
    if (sessionExists(failure) && (await continueHeldSession(clerk, returnPath))) return;
    starting.current = false;
    setBusy(null);
    setFailed(provider);
  }

  return (
    <div className="sso-sign-in">
      <div className="sso-sign-in-buttons">
        {SSO_PROVIDERS.map((provider) => (
          // Busy, not disabled: a disabled button drops focus, and a screen reader loses its place. The others are
          // aria-disabled, not busy, while one starts.
          <button
            key={provider.strategy}
            type="button"
            className="primary"
            aria-busy={busy === provider || undefined}
            aria-disabled={busy !== null || undefined}
            onClick={() => void start(provider)}
          >
            {`Sign in with ${provider.name}`}
          </button>
        ))}
      </div>
      {/* In the page from the start, empty until sso fails, so a screen reader reads its words when they come. */}
      <p className="row-message sso-sign-in-line" role="alert">
        {failed === null ? null : signInFailed(failed.name)}
      </p>
    </div>
  );
}

/**
 * Whether Clerk refused the sign-in because its client already holds a session: a 400 from its sign-in create, with
 * `session_exists` (@clerk/shared 4.48.3's `ERROR_CODES.SESSION_EXISTS`). `sso` answers with it, as clerk-js 6.49.0's
 * `SignInFuture.sso` catches the throw; a throw is read the same way. `isClerkAPIResponseError` matches by the class's
 * `kind`, so it holds for clerk-js's own copy of the class, loaded from Clerk's CDN.
 */
function sessionExists(error: unknown): boolean {
  return (
    error != null &&
    isClerkAPIResponseError(error) &&
    error.errors.some((apiError) => apiError.code === "session_exists")
  );
}

/**
 * Takes a person on with the session Clerk's client already holds (#937): a first Discord sign-up can leave one pending
 * on a task while Warden still counts the person signed out. It sets that session active. Clerk then loads the task
 * address itself for a task in `taskUrls` (clerk-js 6.49.0's `setActive`): choose-organization's is Me, where the
 * shell shows Name your Team. Otherwise Clerk calls `navigate`: an active session goes to `returnPath`, a
 * choose-organization one to that same Me, and a session on any other task to the email form, whose Clerk sign-in
 * shows that task. With no session in the client to set,
 * the page loads `returnPath` again, so Clerk reads its client afresh. False when setting it active fails.
 */
async function continueHeldSession(
  clerk: ReturnType<typeof useClerk>,
  returnPath: string,
): Promise<boolean> {
  forgetReturnPath();
  // Clerk answers `session_exists` in single-session mode, where its client holds at most one signed-in session.
  const held = clerk.client?.signedInSessions[0];
  if (held === undefined) {
    goTo(returnPath);
    return true;
  }
  try {
    await clerk.setActive({
      session: held.id,
      navigate: ({ session, decorateUrl }) => {
        // Choose-organization's is the same address Clerk's `taskUrls` would load, undecorated as Clerk loads it.
        if (waitsOnTeamTask(session)) goTo(CREATED_LANDING);
        else goTo(session.currentTask ? emailSignInAt(returnPath) : decorateUrl(returnPath));
      },
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * The email form: Clerk's sign-in, in its sign-in-or-up flow (`withSignUp`). A new person who opens an invitation's
 * link comes here with `__clerk_status=sign_up` and signs up on Warden's origin, not on the Account Portal (#636). Who
 * may sign up is still the Clerk instance's sign-up mode.
 *
 * Signed in or up, Clerk goes to `returnPath` (#892). Its "force" props win over a `redirect_url` in the query, but a
 * `sign_in_force_redirect_url` or `sign_up_force_redirect_url` in the query wins over them (@clerk/shared 4.48.3's
 * `RedirectUrls`). So `returnPathOf` drops Clerk's redirect keys, and the ClerkProvider's `allowedRedirectOrigins`
 * (main.tsx) keeps any Clerk reads from an address on Warden's own origin. At `/` it's given no props, as before: an
 * invitation's link always comes to `/`.
 *
 * Its h1, "Warden", links to `/` (#1292), so a visitor whom the landing page's Sign up brought here has a way
 * back to it without the browser's Back. Without `linksHome` (an invitation's link opened it, `emailFormLinksHome`),
 * the h1 is plain text, so an invitee can't leave their ticket behind (#1338).
 */
export function EmailSignInPage({
  sessionEnded,
  returnPath,
  linksHome,
}: {
  sessionEnded: boolean;
  returnPath: string;
  linksHome: boolean;
}) {
  const comesBack =
    returnPath === "/" ? {} : { forceRedirectUrl: returnPath, signUpForceRedirectUrl: returnPath };
  return (
    <main className="page">
      {linksHome ? (
        <h1 className="email-form-home">
          <a href="/">Warden</a>
        </h1>
      ) : (
        <h1>Warden</h1>
      )}
      {sessionEnded && <p className="notice">{SESSION_ENDED}</p>}
      <SignIn withSignUp {...comesBack} />
    </main>
  );
}

/**
 * Where Clerk's GitHub, Google or Discord sign-in comes back to, signed out: Clerk's own `<HandleSSOCallback>` finishes
 * it, for any provider. A session made loads the app at the return path the start kept (#892), `/` without one; a
 * sign-in or sign-up that needs more goes to the email form at that path, where Clerk's sign-in-or-up shows what is
 * still needed. That form opens at its start step: `<SignIn>` in @clerk/react routes by hash, and Clerk's docs name no
 * route of it that continues an attempt (the custom-flow guide's `/sign-in/continue` is the app's own page). Whether a
 * Discord person with a missing requirement gets through is spec #845 slice 6's live check.
 */
export function SSOCallbackPage() {
  // Read as the page opens, and forgotten once used: the shell may read it too, if Clerk signs the person in first.
  const [returnPath] = useState(keptReturnPath);
  return (
    <main className="page">
      <HandleSSOCallback
        navigateToApp={({ decorateUrl }) => {
          forgetReturnPath();
          goTo(decorateUrl(returnPath));
        }}
        navigateToSignIn={() => {
          forgetReturnPath();
          goTo(emailSignInAt(returnPath));
        }}
        navigateToSignUp={() => {
          forgetReturnPath();
          goTo(emailSignInAt(returnPath));
        }}
      />
    </main>
  );
}
