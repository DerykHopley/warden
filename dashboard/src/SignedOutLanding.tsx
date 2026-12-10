// The landing page (#1284): what a signed-out visitor sees at `/`, from the owner's approved prototype (2026-12-08, the
// ticket's first comment). Not the signed-in person's landing page (`landingPage`, landing.ts), which `/` opens once
// signed in. The visitor chooses: Sign in opens the signed-out overview, Sign up and Scan your repos open Clerk's
// sign-in-or-up. Every other signed-out address keeps opening sign-in at once (`showsSignedOutLanding`).
import { MODULE_WORDS, moduleWithTag } from "./finding-words.ts";
import {
  DATA_DOC_PAGE_URL,
  NEW_ISSUE_URL,
  README_DOCS_URL,
  README_KEEPS_URL,
  REPO_URL,
} from "./install-cards.ts";
import { useLandOnAnchor } from "./land-on-anchor.ts";
import { LandingSession } from "./LandingSession.tsx";
import { ShieldMark } from "./marks.tsx";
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
  // Not "live": the numbers are typed in (#1521).
  line: "Totals as of December 2026 · in beta",
} as const;

/** What Scan your repos lets Warden reach and keep, under it in the hero: the owner's words of 2026-12-10 (#1521). */
const ACCESS_LINE =
  "Read-only access to the Repos you pick · keeps no copy of your code · Fix PRs only if you add a separate app.";

/** The closing band's line under "Start with one Scan.": the owner's words of 2026-12-10 (#1522). */
const BAND_LINE =
  "Install Warden's read-only GitHub app, pick the Repos, and press Scan. Your Findings show up here.";

/**
 * The video band under the hero (#1568, the owner's words of 2026-12-10), See how it works' target: "Warden in 20
 * seconds", the owner's product video and its poster (its frame at 3.2s), both the dashboard's own static files, so
 * the CSP's `default-src 'self'` covers them. The video has no speech, so its scenes are listed as its text
 * alternative. Its last scene's totals are the video's own, as rendered: they match `LANDING_TOTALS` today.
 */
export const LANDING_VIDEO = {
  id: "see-how-it-works",
  heading: "Warden in 20 seconds",
  line: "From an agent's risky step to a Fix PR and audit evidence.",
  src: "/warden-in-20-seconds.mp4",
  poster: "/warden-in-20-seconds.webp",
  scenes: [
    "An agent reads secrets, runs commands and adds Dependencies faster than anyone can review them.",
    'Warden: "Secure agents. Secure business."',
    "A Scan raises Findings: risky agent configuration, leaked secrets and vulnerable Dependencies, in every Repo.",
    "Warden opens the Fix PR; a person merges it.",
    'Vouch answers "Are we ready for the audit?" against VDA ISA 2027.1: "Not yet: 1 Gap."',
    '"Built by AI agents. Guarded by Warden." 48 Repos scanned, 74 Findings raised.',
  ],
  licenceUrl: "https://ende.app/standard-license",
} as const;

/**
 * Sign in's address: the signed-out overview at `/`, its Discord button and email link. `sign-in` is one of the
 * sign-in's own query keys (return-path.ts), so either sign-in comes back to `/`, the person's usual first page.
 */
export const SIGN_IN_CHOICE = "/?sign-in=choose";

/**
 * What Warden catches, between the totals and the modules (#1528): the owner's approved words of 2026-12-10, the first
 * five each an example of a real Rule and the last Vouch's Verdicts, trimmed to what Warden backs today (the ticket's
 * decided comment): secrets by pattern, not passwords; `.env` reads; a KEV-listed CVE's priority is Urgent on its card,
 * though lists sort by Severity; a Patch Finding names the fixing version, as Patch opens no Fix PR; Vouch judges the
 * VDA ISA Controls its Rules cover. Each item is its bold lead, then the rest of its line. README.md's "What Warden
 * catches" carries the same list.
 */
const CATCHES = [
  {
    lead: "An AI agent allowed to skip its safety checks",
    rest: ", so it can run any command on a developer's laptop without asking.",
  },
  {
    lead: "An API key or access token committed to your code",
    rest: ", where anyone who can read the code can copy it.",
  },
  {
    lead: "An AI agent that can read your .env files of secrets",
    rest: ", and could send them anywhere.",
  },
  {
    lead: "An AI agent that sent a secret off the machine, or ran a script downloaded from the internet",
    rest: ", spotted in its session afterwards.",
  },
  {
    lead: "A Dependency with a known security hole",
    rest: ", marked Urgent when attackers are already using it, with the version that fixes it when one is known.",
  },
  {
    lead: "Gaps before a TISAX audit",
    rest: ": of the VDA ISA Controls Warden's checks cover, which you can already prove and which still need work.",
  },
] as const;

/**
 * Each module's section under the totals, with the owner's approved copy (#1304, 2026-12-08), word for word, bar the
 * headings: each is the module's name and its tag, from its id (`moduleWithTag`, #1527). The nav links to each by its
 * id, with the name alone (`MODULE_WORDS`), as the bar has no room for the tags.
 */
const MODULES = [
  {
    id: "guard",
    summary: "Guard watches the AI coding agents your team works with.",
    bullets: [
      "Scans each Repo for risky agent configuration, such as permission skips and secrets in agent settings.",
      "Records Claude Code sessions through an agent hook, with developers pseudonymised.",
      "Spot-checks sessions with the Judge and raises what it finds as Findings.",
    ],
  },
  {
    id: "patch",
    summary: "Patch matches your Products' Dependencies against known vulnerabilities.",
    bullets: [
      "Uses public CVE data (NVD, CISA KEV, EPSS, OSV), with no outside call while it runs.",
      "Ranks each Finding by severity, and flags vulnerabilities known to be exploited.",
      "Names the version that fixes it, when the CVE data lists one.",
    ],
  },
  {
    id: "vouch",
    summary: "Vouch turns Findings into evidence, Control by Control.",
    bullets: [
      "Checks VDA ISA (TISAX) Controls against your Scan coverage and open Findings.",
      "Gives each Control a Verdict with its reason, for a Lead to confirm or override.",
      "Answers one question on the Overview: are we ready for the audit?",
    ],
  },
] as const;

/** The footer's nav, "About Warden" (#1522): what Warden reads and stores, its docs, its source, and a way to report a problem. */
const ABOUT_LINKS = [
  { name: "What Warden reads and keeps", href: README_KEEPS_URL },
  { name: "What Warden stores", href: DATA_DOC_PAGE_URL },
  { name: "Docs", href: README_DOCS_URL },
  { name: "Source on GitHub", href: REPO_URL },
  { name: "Report a problem", href: NEW_ISSUE_URL },
] as const;

/**
 * The section an address's anchor names, a module's (`/#patch`) or the video band's (`/#see-how-it-works`), or null for
 * any other anchor. The headings' own ids (`guard-heading`) are there for the sections' names, not as addresses:
 * nothing links to them, so they don't land (Firefox's own late jump may still reach one; #1309).
 */
function findLandingSection(anchor: string): HTMLElement | null {
  return anchor === LANDING_VIDEO.id || MODULES.some(({ id }) => id === anchor)
    ? document.getElementById(anchor)
    : null;
}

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

/**
 * Clerk's client cookie, which clerk-js writes on the app's own domain: `0` once signed out, and the client's last
 * update (Unix seconds) while it holds a signed-in session, an active or a pending one. Clerk's backend reads it the
 * same way (@clerk/backend 3.32.0's `Cookies.ClientUat`). clerk-js also writes it under a suffixed name,
 * `__client_uat_<suffix>`, which the backend reads beside the unsuffixed one.
 */
export const CLERK_CLIENT_COOKIE = "__client_uat";

/**
 * Whether the landing page shows before Clerk loads (#1520): at an address that shows it (`showsSignedOutLanding`),
 * while `cookies` (`document.cookie`) hold no sign of a Clerk session: Clerk's client cookie, suffixed or not, absent
 * or `0`. A non-zero value under either name waits for Clerk. Only a hint for what to paint first: Clerk still decides
 * who is signed in once it loads.
 */
export function showsLandingBeforeClerk(
  pathname: string,
  search: string,
  cookies: string,
): boolean {
  if (!showsSignedOutLanding(pathname, search)) return false;
  return !cookies
    .split(";")
    .map((cookie) => cookie.trim().split("="))
    .some(
      ([name = "", value]) =>
        (name === CLERK_CLIENT_COOKIE || name.startsWith(`${CLERK_CLIENT_COOKIE}_`)) &&
        value !== "0",
    );
}

/**
 * Sign in and Sign up, in the bar. The bar holds them twice, one copy shown at a time (styles.css), so Tab meets them in
 * their place on screen (#1291): before the module links under 640px, where those take a line of their own under them,
 * and after them from 640px, where they sit at the bar's end. CSS `order` would move them on screen but not in Tab.
 */
function AccountLinks({ shown }: { shown: "landing-account-narrow" | "landing-account-wide" }) {
  return (
    <div className={`landing-account ${shown}`}>
      <a className="landing-button" href={SIGN_IN_CHOICE}>
        Sign in
      </a>
      <a className="landing-button" href={EMAIL_SIGN_IN}>
        Sign up
      </a>
    </div>
  );
}

/**
 * The video band (#1568): the heading and its line, the video, which plays only when pressed, with its sound (no
 * autoplay, no loop, not muted) and downloads nothing until then (`preload="none"`), then its scenes in a disclosure
 * and the music credit.
 */
function LandingVideo() {
  const headingId = `${LANDING_VIDEO.id}-heading`;
  return (
    <section id={LANDING_VIDEO.id} className="landing-video" aria-labelledby={headingId}>
      <h2 id={headingId}>{LANDING_VIDEO.heading}</h2>
      <p className="landing-video-line">{LANDING_VIDEO.line}</p>
      <video
        aria-labelledby={headingId}
        controls
        preload="none"
        playsInline
        poster={LANDING_VIDEO.poster}
        width={1920}
        height={1080}
      >
        <source src={LANDING_VIDEO.src} type="video/mp4" />
      </video>
      <details className="landing-video-shows">
        <summary>What the video shows</summary>
        <ol>
          {LANDING_VIDEO.scenes.map((scene) => (
            <li key={scene}>{scene}</li>
          ))}
        </ol>
      </details>
      <p className="landing-video-credit">
        Music: Happy Beats &amp; Business Moves Vol. 10 by Sascha Ende, ende.app (
        <a href={LANDING_VIDEO.licenceUrl}>CC BY 4.0</a>).
      </p>
    </section>
  );
}

export function SignedOutLanding() {
  // The page shows once the dashboard's script has run, so the browser's own jump to `/#patch` (a shared link, a reload)
  // found nothing.
  useLandOnAnchor(true, findLandingSection);
  return (
    <div className="landing">
      <header className="landing-bar">
        <span className="landing-mark">
          <ShieldMark />
          Warden
        </span>
        <AccountLinks shown="landing-account-narrow" />
        <nav className="landing-modules" aria-label="Warden">
          {MODULES.map(({ id }) => (
            <a key={id} href={`#${id}`}>
              {MODULE_WORDS[id]}
            </a>
          ))}
        </nav>
        <AccountLinks shown="landing-account-wide" />
      </header>
      <main>
        <section className="landing-hero">
          <div>
            <p className="landing-pill">
              <b>New</b> Patch now names the version that fixes each CVE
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
              <a className="landing-button" href={`#${LANDING_VIDEO.id}`}>
                See how it works
              </a>
            </p>
            <p className="landing-access">
              <span>{ACCESS_LINE}</span> <a href={README_KEEPS_URL}>What Warden reads and keeps</a>
            </p>
          </div>
          <LandingSession />
        </section>
        <LandingVideo />
        <section className="landing-totals" aria-label="Warden so far">
          <dl className="ruled-cells">
            {LANDING_TOTALS.stats.map(({ name, value }) => (
              <div key={name}>
                <dt>{name}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          <p className="landing-totals-line">{LANDING_TOTALS.line}</p>
        </section>
        <section className="landing-catches" aria-labelledby="landing-catches-heading">
          <h2 id="landing-catches-heading">What Warden catches</h2>
          <ul>
            {CATCHES.map(({ lead, rest }) => (
              <li key={lead}>
                <strong>{lead}</strong>
                {rest}
              </li>
            ))}
          </ul>
        </section>
        {MODULES.map(({ id, summary, bullets }) => (
          <section key={id} id={id} className="landing-module" aria-labelledby={`${id}-heading`}>
            <div>
              <h2 id={`${id}-heading`}>{moduleWithTag(id)}</h2>
              <p className="landing-module-summary">{summary}</p>
            </div>
            <ul>
              {bullets.map((bullet) => (
                <li key={bullet}>{bullet}</li>
              ))}
            </ul>
          </section>
        ))}
        {/* The closing band (#1522, the owner's option B and words of 2026-12-10): the hero's main action again at the
            page's end, which docs/design.md's one-main-action rule allows as the same action. */}
        <section className="landing-band" aria-labelledby="landing-band-heading">
          <h2 id="landing-band-heading">Start with one Scan.</h2>
          <p className="landing-band-line">{BAND_LINE}</p>
          <p className="landing-band-actions">
            <a className="landing-button landing-band-scan" href={EMAIL_SIGN_IN}>
              Scan your repos
            </a>
            <a className="landing-button landing-band-sign-in" href={SIGN_IN_CHOICE}>
              Sign in
            </a>
          </p>
        </section>
      </main>
      <footer className="landing-footer">
        <p className="landing-footer-mark">
          <ShieldMark />
          <span>Warden</span> <span className="landing-footer-beta">· in beta</span>
        </p>
        <nav aria-label="About Warden">
          {ABOUT_LINKS.map(({ name, href }) => (
            <a key={name} href={href}>
              {name}
            </a>
          ))}
        </nav>
      </footer>
    </div>
  );
}
