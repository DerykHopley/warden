// The landing page (#1284): what a signed-out visitor sees at `/`, from the owner's approved prototype (2026-12-08, the
// ticket's first comment). Not the signed-in person's landing page (`landingPage`, landing.ts), which `/` opens once
// signed in. The visitor chooses: Sign in opens the signed-out overview, Sign up and Scan your repos open Clerk's
// sign-in-or-up. Every other signed-out address keeps opening sign-in at once (`showsSignedOutLanding`).
import { EMAIL_SIGN_IN } from "./SignedOutOverview.tsx";

/**
 * Warden's totals so far, typed in by hand: the next update is a change here alone. Automating them is #1285.
 */
export const LANDING_TOTALS = {
  stats: [
    { name: "Teams", value: 8 },
    { name: "Repos scanned", value: 48 },
    { name: "Scans run", value: 26 },
    { name: "Findings raised", value: 74 },
  ],
  line: "Live totals, December 2026 · in beta",
} as const;

/**
 * Sign in's address: the signed-out overview at `/`, its Discord button and email link. `sign-in` is one of the
 * sign-in's own query keys (return-path.ts), so either sign-in comes back to `/`, the person's usual first page.
 */
export const SIGN_IN_CHOICE = "/?sign-in=choose";

/** The README on GitHub (the repo is public): the docs until there are others, and each module's part of it. */
const README = "https://github.com/DerykHopley/warden#readme";
const MODULE_LINKS = [
  { name: "Guard", href: "https://github.com/DerykHopley/warden#connecting-github" },
  { name: "Patch", href: "https://github.com/DerykHopley/warden#cve-data" },
  { name: "Vouch", href: "https://github.com/DerykHopley/warden#vouch" },
  { name: "Docs", href: README },
];

/** The product card's example Findings, one per severity pill, each naming the Default Pack Rule that raises it. */
const EXAMPLE_FINDINGS = [
  {
    severity: "critical",
    word: "Critical",
    title: "Secret in agent config",
    rule: "guard/secret-in-agent-settings",
  },
  {
    severity: "high",
    word: "High",
    title: "Permission skip in CLAUDE.md",
    rule: "guard/permission-skip",
  },
  {
    severity: "medium",
    word: "Medium",
    title: "lodash 4.17.20 · CVE-2021-23337",
    rule: "patch/known-vulnerability",
  },
] as const;

/**
 * Whether a signed-out visit to this address shows the landing page: only `/` itself, and not the sign-in's own
 * addresses there (`sign-in` in the query) nor any address carrying Clerk's `__clerk_` keys (an invitation's link, a
 * handshake), which go to sign-in as before.
 */
export function showsSignedOutLanding(pathname: string, search: string): boolean {
  if (pathname !== "/") return false;
  const keys = [...new URLSearchParams(search).keys()];
  return !keys.some((key) => key === "sign-in" || key.startsWith("__clerk_"));
}

export function SignedOutLanding() {
  return (
    <div className="landing">
      <header className="landing-bar">
        <span className="landing-mark">
          <svg
            width="22"
            height="22"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            aria-hidden="true"
          >
            <path d="M12 2 4 5v6c0 5 3.5 9.5 8 11 4.5-1.5 8-6 8-11V5z" />
            <path d="m9 12 2 2 4-4" />
          </svg>
          Warden
        </span>
        <nav className="landing-modules" aria-label="Warden">
          {MODULE_LINKS.map(({ name, href }) => (
            <a key={name} href={href}>
              {name}
            </a>
          ))}
        </nav>
        <div className="landing-account">
          <a className="landing-button" href={SIGN_IN_CHOICE}>
            Sign in
          </a>
          <a className="landing-button" href={EMAIL_SIGN_IN}>
            Sign up
          </a>
        </div>
      </header>
      <main>
        <section className="landing-hero">
          <div>
            <p className="landing-pill">
              <b>New</b> Patch now opens Fix PRs
            </p>
            <h1 className="landing-headline">
              Secure agents. <span className="landing-headline-second">Secure business.</span>
            </h1>
            <p className="landing-lede">
              Warden scans your Repos and Agent sessions for risky configuration, leaked secrets and
              vulnerable Dependencies, then turns Findings into audit-ready evidence.
            </p>
            <p className="landing-actions">
              <a className="landing-button primary" href={EMAIL_SIGN_IN}>
                Scan your repos
              </a>
              <a className="landing-button" href={README}>
                See how it works
              </a>
            </p>
          </div>
          <section className="landing-example" aria-label="Example Findings">
            <h2>Findings</h2>
            <p className="landing-example-sub">3 open · Level: Standard</p>
            <ul>
              {EXAMPLE_FINDINGS.map(({ severity, word, title, rule }) => (
                <li key={rule}>
                  <span className={`sev-pill sev-${severity}`}>{word}</span>
                  <span className="landing-example-title">{title}</span>
                  <code>{rule}</code>
                </li>
              ))}
            </ul>
            <p className="landing-example-fixed">✓ Fix PR merged for 12 Findings this week</p>
          </section>
        </section>
        <section className="landing-totals" aria-label="Warden so far">
          <dl>
            {LANDING_TOTALS.stats.map(({ name, value }) => (
              <div key={name}>
                <dt>{name}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          <p className="landing-totals-line">{LANDING_TOTALS.line}</p>
        </section>
      </main>
    </div>
  );
}
