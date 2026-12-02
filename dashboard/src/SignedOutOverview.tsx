// What a signed-out person sees (spec #845, stories 1 and 2). The signed-out overview: what each of Warden's installs
// sees, changes and sends where (INSTALL_CARDS), then "Sign in with Discord" and a link to the email form. Not the
// Overview page (`/overview`), which is a signed-in Team's. Also the email form, which an invitation's link opens at
// once, and the page Clerk's Discord sign-in comes back to.
import { HandleSSOCallback, SignIn, useSignIn } from "@clerk/react";
import { useEffect, useId, useRef, useState } from "react";
import { DATA_DOC_URL, INSTALL_CARDS, type InstallCard } from "./install-cards.ts";
import { goTo } from "./navigate.ts";

/** Where Clerk's Discord sign-in comes back to when a session wasn't made at once (Clerk's `redirectCallbackUrl`). */
export const SSO_CALLBACK_PATH = "/sso-callback";

/** The email form's address: a real one, so a reload keeps Clerk's form. */
export const EMAIL_SIGN_IN = "/?sign-in=email";

export const DISCORD_FAILED = "Discord sign-in couldn't start. Try again, or sign in with email.";

const SESSION_ENDED = "Your session has ended: sign in again";

/**
 * Whether the address opens the email form: its own query (`sign-in=email`), or an invitation's link, which Clerk
 * sends back with `__clerk_ticket` and `__clerk_status` (#636), so a new person signs up on Warden's origin.
 */
export function opensEmailForm(search: string): boolean {
  const query = new URLSearchParams(search);
  return (
    query.get("sign-in") === "email" || query.has("__clerk_ticket") || query.has("__clerk_status")
  );
}

export function SignedOutOverview({ sessionEnded }: { sessionEnded: boolean }) {
  return (
    <main className="page signed-out">
      <h1>Warden</h1>
      <p className="signed-out-lede">
        Warden keeps the software your Team builds with AI coding agents safe, and proves it at an
        audit.
      </p>
      {sessionEnded && <p className="notice">{SESSION_ENDED}</p>}
      <div className="install-cards">
        {INSTALL_CARDS.map((card) => (
          <InstallCardView key={card.name} card={card} />
        ))}
      </div>
      <DiscordSignIn />
      <p className="email-sign-in">
        <a href={EMAIL_SIGN_IN}>Sign in with email</a>
      </p>
    </main>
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
        <dd>{card.leavesLine}</dd>
      </dl>
      <p className="install-card-link">
        <a href={DATA_DOC_URL}>What leaves the machine</a>
      </p>
    </section>
  );
}

/**
 * Starts Clerk's Discord sign-in, which leaves for Discord once it answers without an error: the button stays busy
 * until the page goes, or comes back from the back/forward cache. An error, or a throw (Clerk's Discord connection off, a lost connection), is one line under it.
 */
function DiscordSignIn() {
  const { signIn } = useSignIn();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  // State lags a render behind a quick second press; the ref doesn't, so that press starts nothing.
  const starting = useRef(false);

  // Back from Discord, the browser may restore this page from its back/forward cache just as it left: busy, so the
  // button would start nothing. A restored page is one that never left, so the button is ready again.
  useEffect(() => {
    function onPageShow(event: PageTransitionEvent) {
      if (!event.persisted) return;
      starting.current = false;
      setBusy(false);
      setFailed(false);
    }
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  async function start() {
    if (starting.current) return;
    starting.current = true;
    setBusy(true);
    setFailed(false);
    let started = false;
    try {
      // Paths, as Clerk's own custom-flow guide passes them: Clerk resolves them on Warden's origin.
      const { error } = await signIn.sso({
        strategy: "oauth_discord",
        redirectUrl: "/",
        redirectCallbackUrl: SSO_CALLBACK_PATH,
      });
      started = error == null;
    } catch {
      // A throw is a sign-in that didn't start, as an error answer is.
    }
    if (started) return;
    starting.current = false;
    setBusy(false);
    setFailed(true);
  }

  return (
    <div className="discord-sign-in">
      {/* Busy, not disabled: a disabled button drops focus, and a screen reader loses its place. */}
      <button
        type="button"
        className="primary"
        aria-busy={busy || undefined}
        aria-disabled={busy || undefined}
        onClick={() => void start()}
      >
        Sign in with Discord
      </button>
      {/* In the page from the start, empty until sso fails, so a screen reader reads its words when they come. */}
      <p className="row-message discord-sign-in-line" role="alert">
        {failed ? DISCORD_FAILED : null}
      </p>
    </div>
  );
}

/**
 * The email form: Clerk's sign-in, in its sign-in-or-up flow (`withSignUp`). A new person who opens an invitation's
 * link comes here with `__clerk_status=sign_up` and signs up on Warden's origin, not on the Account Portal (#636). Who
 * may sign up is still the Clerk instance's sign-up mode.
 */
export function EmailSignInPage({ sessionEnded }: { sessionEnded: boolean }) {
  return (
    <main className="page">
      <h1>Warden</h1>
      {sessionEnded && <p className="notice">{SESSION_ENDED}</p>}
      <SignIn withSignUp />
    </main>
  );
}

/**
 * Where Clerk's Discord sign-in comes back to, signed out: Clerk's own `<HandleSSOCallback>` finishes it. A session
 * made loads the app at `/`; a sign-in or sign-up that needs more goes to the email form, where Clerk's sign-in-or-up
 * shows what is still needed. That form opens at its start step: `<SignIn>` in @clerk/react routes by hash, and Clerk's
 * docs name no route of it that continues an attempt (the custom-flow guide's `/sign-in/continue` is the app's own
 * page). Whether a Discord person with a missing requirement gets through is spec #845 slice 6's live check.
 */
export function SSOCallbackPage() {
  return (
    <main className="page">
      <HandleSSOCallback
        navigateToApp={({ decorateUrl }) => goTo(decorateUrl("/"))}
        navigateToSignIn={() => goTo(EMAIL_SIGN_IN)}
        navigateToSignUp={() => goTo(EMAIL_SIGN_IN)}
      />
    </main>
  );
}
