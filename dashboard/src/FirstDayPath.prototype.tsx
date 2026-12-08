/* eslint-disable @typescript-eslint/ban-ts-comment -- throwaway prototype */
// @ts-nocheck -- throwaway prototype, never merged
// PROTOTYPE (#1275), throwaway, never merged: Me's first day as one numbered path per Role, one step at a time, and
// the header showing only the pages the path has reached. Fake data, no server, no sign-in. Run:
//   pnpm --filter @warden/dashboard prototype:first-day
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
import "./first-day-path.prototype.css";

type Role = "admin" | "lead" | "member";
type Page = "Me" | "Findings" | "Overview" | "Products" | "People" | "Setup";
const ALL_PAGES: Page[] = ["Findings", "Overview", "Products", "People", "Setup", "Me"];

/** The Team's state, as the switcher sets it. Done-checks read only this, the way the real ones read Team data. */
type Team = {
  github: boolean;
  repos: boolean;
  scanned: boolean;
  invited: boolean;
  laptop: boolean;
};

type Step = {
  id: string;
  title: string;
  why: string;
  get: string;
  button: string;
  page: Page;
  done: (t: Team) => boolean;
  optional?: boolean;
  doneLine?: string;
};

const SCAN_LINE =
  "Last Scan: 3 Repos, 14 Rules in secrets, agent permissions and dependencies. 11 passed, 3 found something.";

const ADMIN_STEPS: Step[] = [
  {
    id: "connect",
    title: "Connect GitHub",
    why: "Install Warden's GitHub app on your Organization. Warden only reads: it never changes your code.",
    get: "Warden can see your Repos.",
    button: "Connect GitHub on Setup",
    page: "Setup",
    done: (t) => t.github,
    doneLine: "GitHub connected.",
    trust: true,
    note: "You need to be an owner of your GitHub Organization. If you're not, GitHub asks an owner to approve it, and this step shows done once they have.",
  },
  {
    id: "repos",
    title: "Choose Repos",
    why: "Pick the Repos Warden should watch. You can change them any time.",
    get: "The list of Repos Warden watches.",
    button: "Choose Repos on Setup",
    page: "Setup",
    done: (t) => t.repos,
    doneLine: "3 Repos chosen.",
    means: "Only these Repos are scanned. Change them any time on Setup.",
  },
  {
    // Q19: the first Scan and reading its Findings are one step (no Team data says the Findings were read).
    id: "scan",
    title: "Run your first Scan",
    why: "Press Scan now under Repos. Warden checks each Repo against its Baseline: secrets, agent permissions, dependencies and more. You can watch each Repo as it's checked.",
    get: "What Warden checked, and what it found, worst first, with why each Finding matters and how to fix it.",
    button: "Scan now on Setup",
    page: "Setup",
    buttonDone: "See your Findings",
    pageDone: "Findings",
    done: (t) => t.scanned,
    doneLine: SCAN_LINE + " 3 Findings open: 1 High, 2 Medium.",
    means:
      "Warden checks with rules, not an AI model. It changes nothing in your Repos. Only your Team sees the Findings.",
  },
  {
    id: "invite",
    title: "Invite your Team",
    why: "Invite the people who build with you, as Members or Leads.",
    get: "Your Team sees its own Findings, and can link their laptops.",
    button: "Invite on People",
    page: "People",
    done: (t) => t.invited,
    doneLine: "2 people invited.",
    means:
      "A Member sees everything in the Team, asks Ask Warden, opens Fix PRs and can propose accepting a Finding. A Lead also decides on Findings: accepts risk, marks False positives, confirms fixes. An Admin also controls what Warden collects and changes: people, Setup and the Privacy tier. Each person's agent sessions show under a pseudonym, never their laptop name.",
  },
];

const MEMBER_STEPS: Step[] = [
  {
    id: "findings",
    title: "See your Team's Findings",
    why: "What a Scan found in your Team's code, worst first, with why it matters and how to fix it.",
    get: "You know what's open in the code you work on.",
    button: "See your Team's Findings",
    page: "Findings",
    done: (t) => t.scanned,
    doneLine: SCAN_LINE,
  },
  {
    id: "laptop",
    title: "Link your laptop",
    why: "Link your laptop user name so Warden can show your own agent sessions. It's never stored: Warden keeps a pseudonym made from it, and others see only that. When the agent hook is on, it sends what your coding agent does at your Team's Privacy tier, redacted. A flag on a session means your agent's setup didn't cover something, not that you did wrong.",
    get: "Your own agent sessions here on Me, under your pseudonym.",
    button: "Link your laptop",
    page: "Me",
    done: (t) => t.laptop,
    optional: true,
    doneLine: "Linked as pseudonym 3f9a1c2e.",
  },
];

const NEXT_ADMIN = [
  [
    "Let Warden open Fix PRs",
    "Give Warden write access, and it opens a pull request for the Findings it can fix.",
    "Setup",
  ],
  ["Turn on the agent hook", "See what your coding agents do, and catch risky sessions.", "Setup"],
  ["Patch: add a Product", "Know when software you ship has a known vulnerability.", "Products"],
  [
    "Vouch: turn on a Catalogue",
    "See how ready you are for an audit, like TISAX or ISO 27001.",
    "Setup",
  ],
] as const;
const NEXT_LEAD = [
  ["Overview", "Where your Team is, and whether you're ready for an audit.", "Overview"],
] as const;

const STATES: Record<"admin" | "other", { label: string; team: Team }[]> = {
  admin: [
    {
      label: "New Team",
      team: { github: false, repos: false, scanned: false, invited: false, laptop: false },
    },
    {
      label: "GitHub connected",
      team: { github: true, repos: false, scanned: false, invited: false, laptop: false },
    },
    {
      label: "Repos chosen",
      team: { github: true, repos: true, scanned: false, invited: false, laptop: false },
    },
    {
      label: "Scan running",
      team: {
        github: true,
        repos: true,
        scanned: false,
        scanning: true,
        invited: false,
        laptop: false,
      },
    },
    {
      label: "Scanned",
      team: { github: true, repos: true, scanned: true, invited: false, laptop: false },
    },
    {
      label: "All done",
      team: { github: true, repos: true, scanned: true, invited: true, laptop: false },
    },
  ],
  other: [
    {
      label: "No Scan yet",
      team: { github: true, repos: true, scanned: false, invited: true, laptop: false },
    },
    {
      label: "Team scanned",
      team: { github: true, repos: true, scanned: true, invited: true, laptop: false },
    },
    {
      label: "Laptop linked",
      team: { github: true, repos: true, scanned: true, invited: true, laptop: true },
    },
  ],
};

const stepsFor = (role: Role) => (role === "admin" ? ADMIN_STEPS : MEMBER_STEPS);
/** The first required step not done, or null when every required step is done (Q21: an optional step never holds it). */
const currentIndex = (steps: Step[], t: Team) => {
  const i = steps.findIndex((s) => !s.optional && !s.done(t));
  return i === -1 ? null : i;
};

/** Pages the path has reached: each step's page once it's current or done; every page once the path is done. */
function headerPages(role: Role, t: Team, everyPage: boolean): Page[] {
  const steps = stepsFor(role);
  const cur = currentIndex(steps, t);
  if (everyPage || cur === null) return ALL_PAGES;
  const reached = new Set<Page>(["Me"]);
  steps.slice(0, cur + 1).forEach((s) => reached.add(s.page));
  return ALL_PAGES.filter((p) => reached.has(p));
}

function App() {
  const [role, setRole] = useState<Role>("admin");
  const [stateIx, setStateIx] = useState(0);
  const [everyPage, setEveryPage] = useState(false);
  const [viewing, setViewing] = useState<number | null>(null);
  const [page, setPage] = useState<Page>("Me");
  const [layout, setLayout] = useState(new URLSearchParams(location.search).get("steps") ?? "left");
  const states = STATES[role === "admin" ? "admin" : "other"];
  const team = states[Math.min(stateIx, states.length - 1)].team;
  const steps = stepsFor(role);
  const cur = currentIndex(steps, team);
  const pages = headerPages(role, team, everyPage);
  const shownPage = pages.includes(page) ? page : "Me";

  const go = (p: Page) => {
    setPage(p);
    window.scrollTo(0, 0);
  };

  return (
    <div className="app-frame">
      <div className="app-column">
        <header className="app-header">
          <div className="app-header-inner">
            <span className="brand">Warden</span>
            <span className="team">
              <span className="team-name">Acme Robotics</span>
              <span className="role">{role[0].toUpperCase() + role.slice(1)}</span>
            </span>
            <div className="header-end">
              <nav className="page-links" aria-label="Pages">
                {pages.map((p) => (
                  <a
                    key={p}
                    href="#"
                    aria-current={shownPage === p ? "page" : undefined}
                    onClick={(e) => {
                      e.preventDefault();
                      go(p);
                    }}
                  >
                    {p}
                  </a>
                ))}
              </nav>
              <button type="button" className="secondary">
                Sign out
              </button>
            </div>
          </div>
        </header>
        <main className="page">
          {shownPage === "Me" ? (
            everyPage ? (
              <section className="card">
                <h2>Me</h2>
                <p className="muted">
                  Your sessions, Your modules… (today's Me once the first day is hidden).
                </p>
                <button type="button" className="secondary" onClick={() => setEveryPage(false)}>
                  Show your first day again
                </button>
              </section>
            ) : (
              <FirstDay
                layout={layout}
                role={role}
                steps={steps}
                team={team}
                cur={cur}
                viewing={viewing}
                setViewing={setViewing}
                go={go}
                onEveryPage={() => {
                  setEveryPage(true);
                  setViewing(null);
                }}
              />
            )
          ) : shownPage === "Setup" ? (
            <SetupPage team={team} back={everyPage ? null : () => go("Me")} />
          ) : shownPage === "Findings" ? (
            <FindingsPage role={role} team={team} back={everyPage ? null : () => go("Me")} />
          ) : (
            <OtherPage page={shownPage} back={everyPage ? null : () => go("Me")} />
          )}
        </main>
      </div>
      <Switcher
        role={role}
        setRole={(r) => {
          setRole(r);
          setStateIx(0);
          setViewing(null);
          setEveryPage(false);
          setPage("Me");
        }}
        states={states.map((s) => s.label)}
        stateIx={stateIx}
        setStateIx={(i) => {
          setStateIx(i);
          setViewing(null);
        }}
        layout={layout}
        setLayout={setLayout}
        info={`Header: ${pages.join(", ")} · current step: ${cur === null ? "done" : steps[cur].title} · every page: ${everyPage ? "on" : "off"}`}
      />
    </div>
  );
}

function FirstDay(props: {
  layout: string;
  role: Role;
  steps: Step[];
  team: Team;
  cur: number | null;
  viewing: number | null;
  setViewing: (i: number | null) => void;
  go: (p: Page) => void;
  onEveryPage: () => void;
}) {
  const { steps, team, cur } = props;
  // Once every required step is done, an optional step not done yet (Link your laptop) still shows, as optional.
  const optionalLeft = steps.findIndex((s) => s.optional && !s.done(team));
  const shown = props.viewing ?? cur ?? (optionalLeft === -1 ? null : optionalLeft);
  const step = shown === null ? null : steps[shown];
  const scanRunning = step?.id === "scan" && team.scanning;
  return (
    <div className={`fdp fdp-${props.layout}`}>
      <h1>
        {cur === null
          ? "You're set up"
          : props.role === "admin"
            ? "Let's get your Team started"
            : "Welcome to Acme Robotics"}
      </h1>
      <div className="fdp-body">
        <ol className="fdp-progress" aria-label="Your steps">
          {steps.map((s, i) => {
            const done = s.done(team);
            return (
              <li key={s.id}>
                <button
                  type="button"
                  className={`fdp-dot${done ? " done" : ""}${i === shown ? " here" : ""}`}
                  aria-current={i === shown ? "step" : undefined}
                  onClick={() => props.setViewing(i === cur ? null : i)}
                >
                  <span className="fdp-num">{done ? "✓" : i + 1}</span>
                  <span className="fdp-label">{s.title}</span>
                </button>
              </li>
            );
          })}
          <li className="fdp-keeps">
            Read-only · keeps no copy of your code · uninstall any time.{" "}
            <a href="#">What Warden reads and keeps</a>
          </li>
        </ol>
        <div className="fdp-main">
          {shown !== null && (
            <section className="card fdp-step" aria-labelledby="fdp-step-title">
              <p className="fdp-kicker">
                Step {shown + 1} of {steps.length}
                {steps[shown].optional && " · optional"}
                {steps[shown].done(team) && " · done"}
              </p>
              <h2 id="fdp-step-title">{steps[shown].title}</h2>
              <p>{steps[shown].why}</p>
              {step.trust && !step.done(team) && <TrustBox />}
              {step.note && !step.done(team) && <p className="muted fdp-note">{step.note}</p>}
              {step.means && (
                <details className="fdp-means">
                  <summary>What does this mean?</summary>
                  <p>{step.means}</p>
                </details>
              )}
              {scanRunning ? (
                <ScanProgress />
              ) : steps[shown].done(team) ? (
                <p className="fdp-result">
                  <span className="fdp-ok">Done.</span> {steps[shown].doneLine}
                </p>
              ) : (
                <p className="fdp-get">
                  <strong>What you'll get:</strong> {steps[shown].get}
                </p>
              )}
              {props.role !== "admin" && steps[shown].id === "findings" && !team.scanned && (
                <p className="notice">
                  Your Admin hasn't run a Scan yet. Your Team's Findings show here once they do.
                </p>
              )}
              {steps[shown].id === "laptop" && !team.laptop ? (
                <form className="fdp-laptop" onSubmit={(e) => e.preventDefault()}>
                  <label>
                    Your laptop user name
                    <input type="text" placeholder="for example, alex" />
                  </label>
                  <button type="submit" className="primary">
                    Link your laptop
                  </button>
                </form>
              ) : scanRunning ? null : (
                <div className="fdp-actions">
                  <button
                    type="button"
                    className="primary"
                    onClick={() =>
                      props.go(step.done(team) && step.pageDone ? step.pageDone : step.page)
                    }
                  >
                    {step.done(team) && step.buttonDone ? step.buttonDone : step.button}
                  </button>
                  {props.viewing !== null && cur !== null && (
                    <button
                      type="button"
                      className="secondary"
                      onClick={() => props.setViewing(null)}
                    >
                      Back to step {cur + 1}
                    </button>
                  )}
                </div>
              )}
              {/* Q20: Previous and Next only look; nothing is stored and the current step doesn't move. */}
              <p className="fdp-prevnext">
                {shown > 0 ? (
                  <a
                    href="#"
                    onClick={(e) => {
                      e.preventDefault();
                      props.setViewing(shown - 1 === cur ? null : shown - 1);
                    }}
                  >
                    ← Previous step
                  </a>
                ) : (
                  <span />
                )}
                {shown < steps.length - 1 && (
                  <a
                    href="#"
                    onClick={(e) => {
                      e.preventDefault();
                      props.setViewing(shown + 1 === cur ? null : shown + 1);
                    }}
                  >
                    Next step →
                  </a>
                )}
              </p>
            </section>
          )}

          {cur === null && (
            <section className="card fdp-step fdp-nextcard">
              <h2>{props.role === "member" ? "That's it" : "Next, you could…"}</h2>
              {props.role === "member" ? (
                <p>Your Team's Findings and your sessions are here whenever you need them.</p>
              ) : (
                <ul className="fdp-next">
                  {(props.role === "admin" ? NEXT_ADMIN : NEXT_LEAD).map(([title, words, page]) => (
                    <li key={title}>
                      <a
                        href="#"
                        onClick={(e) => {
                          e.preventDefault();
                          props.go(page);
                        }}
                      >
                        {title}
                      </a>
                      <span className="muted"> {words}</span>
                      {title === "Let Warden open Fix PRs" && (
                        <details className="fdp-means">
                          <summary>What does this mean?</summary>
                          <p>
                            A separate app with write access. It only opens a branch and a pull
                            request for a Finding it can fix. Nothing reaches your default branch
                            until you merge it.
                          </p>
                        </details>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              {props.role === "admin" && (
                <p className="muted fdp-modules">
                  Your modules shows here from now on: Guard, 4 of 4 done.
                </p>
              )}
            </section>
          )}
        </div>
      </div>

      <p className="fdp-out">
        <a
          href="#"
          onClick={(e) => {
            e.preventDefault();
            props.onEveryPage();
          }}
        >
          I know my way around: show every page
        </a>
      </p>
    </div>
  );
}

const REPOS = [
  { name: "acme/robot-arm", found: 1 },
  { name: "acme/planner", found: 2 },
  { name: "acme/docs-site", found: 0 },
];
const TOPICS = ["secrets", "agent permissions", "dependencies", "AI tool config"];

/**
 * Q23–Q25: the Scan's progress, per Repo, as the Scan Job records each one. Simulated here: "Starting" while the Cloud
 * Run Job starts, then one Repo every ~2.5s, then the result. `onDone` lets Setup's own press finish.
 */
function ScanProgress({ onDone }: { onDone?: () => void }) {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 1250);
    return () => clearInterval(t);
  }, []);
  const starting = tick < 2;
  const done = Math.min(REPOS.length, Math.max(0, Math.floor((tick - 2) / 2)));
  const finished = done === REPOS.length;
  useEffect(() => {
    if (finished) onDone?.();
  }, [finished, onDone]);
  const pct = starting ? 4 : Math.round(((done + (finished ? 0 : 0.5)) / REPOS.length) * 100);
  return (
    <div className="fdp-scan" role="status" aria-live="polite">
      <p className="fdp-scan-head">
        <strong>
          {starting
            ? "Starting the Scan…"
            : finished
              ? "Scan done."
              : `Checking ${REPOS[done].name} · ${done + 1} of ${REPOS.length} Repos`}
        </strong>
        <span className="muted"> {Math.round(tick * 1.25)}s</span>
      </p>
      <div
        className="fdp-bar"
        role="progressbar"
        aria-valuenow={pct}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <span style={{ width: `${pct}%` }} />
      </div>
      <ul className="fdp-scan-repos">
        {REPOS.map((r, i) => (
          <li key={r.name} className={i < done ? "done" : i === done && !starting ? "now" : ""}>
            <span className="fdp-scan-mark">
              {i < done ? "✓" : i === done && !starting ? "…" : "·"}
            </span>
            {r.name}
            {i < done && (
              <span className="muted">
                {" "}
                {r.found === 0 ? "clean" : `${r.found} Finding${r.found === 1 ? "" : "s"}`}
              </span>
            )}
          </li>
        ))}
      </ul>
      <p className="muted fdp-scan-topics">Checking for: {TOPICS.join(", ")}.</p>
    </div>
  );
}

function SetupPage({ team, back }: { team: Team; back: (() => void) | null }) {
  const [pressed, setPressed] = useState(false);
  const [finished, setFinished] = useState(false);
  const running = (team.scanning || pressed) && !finished;
  return (
    <div className="fdp">
      <BackLink back={back} />
      <h1>Setup</h1>
      <section className="card">
        <h2>GitHub</h2>
        <p className="muted">
          {team.github
            ? "Connected to acme-robotics."
            : "Install the GitHub app… (today's section)"}
        </p>
      </section>
      <section className="card">
        <h2>Repos</h2>
        {!team.repos ? (
          <p className="muted">Choose Repos… (today's section)</p>
        ) : (
          <>
            <ul className="fdp-scan-repos">
              {REPOS.map((r) => (
                <li key={r.name}>{r.name}</li>
              ))}
            </ul>
            {running ? (
              <ScanProgress onDone={() => setFinished(true)} />
            ) : finished || team.scanned ? (
              <p className="fdp-result">
                <span className="fdp-ok">Scan done.</span> {SCAN_LINE}{" "}
                <a href="#">See your Findings</a>
              </p>
            ) : null}
            <div className="fdp-actions">
              <button
                type="button"
                className="primary"
                aria-disabled={running || undefined}
                onClick={() => {
                  if (running) return;
                  setFinished(false);
                  setPressed(true);
                }}
              >
                Scan now
              </button>
            </div>
          </>
        )}
      </section>
      <section className="card">
        <h2>Catalogues · Agent hook</h2>
        <p className="muted">Today's sections, unchanged.</p>
      </section>
    </div>
  );
}

/** Q26–Q27: step 1's "can and can't", visible, where the person grants access. */
function TrustBox() {
  return (
    <dl className="fdp-trust">
      <dt>Warden can</dt>
      <dd>read your Repos' code to check it.</dd>
      <dt>Warden can't</dt>
      <dd>
        change your code, or see issues, pull requests, settings or your Organization's members.
      </dd>
      <dt>It keeps</dt>
      <dd>
        no copy of your code. A Finding keeps only the file, the line and a masked snippet, never a
        secret's value.
      </dd>
      <dt>You choose</dt>
      <dd>
        which Repos it sees: on GitHub, pick "Only select repositories". Uninstall it any time on
        GitHub, and access ends at once.
      </dd>
    </dl>
  );
}

function BackLink({ back }: { back: (() => void) | null }) {
  if (back === null) return null;
  return (
    <p className="fdp-back">
      <a
        href="#"
        onClick={(e) => {
          e.preventDefault();
          back();
        }}
      >
        ← Back to your steps
      </a>
    </p>
  );
}

function FindingsPage({ role, team, back }: { role: Role; team: Team; back: (() => void) | null }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="fdp">
      <BackLink back={back} />
      <h1>Findings</h1>
      {!team.scanned ? (
        <p className="notice">
          {role === "admin"
            ? "No Scan yet. Run one with Scan now on Setup."
            : "Your Admin hasn't run a Scan yet."}
        </p>
      ) : (
        <>
          <section className="card fdp-checked">
            <h2>What Warden checked</h2>
            <p>{SCAN_LINE}</p>
            <button
              type="button"
              className="secondary"
              aria-expanded={open}
              onClick={() => setOpen(!open)}
            >
              {open ? "Hide the Rules" : "Show the Rules by topic"}
            </button>
            {open && (
              <dl className="fdp-rules">
                <dt>Secrets</dt>
                <dd>Committed secrets, .env files in the repo: passed on 3 Repos</dd>
                <dt>Agent permissions</dt>
                <dd>
                  Agent can read .env: found on 1 Repo · Blanket Bash allow: found on 1 Repo · No
                  runtime guard: passed
                </dd>
                <dt>Dependencies</dt>
                <dd>Unpinned MCP server: found on 1 Repo · Lockfile present: passed</dd>
              </dl>
            )}
          </section>
          <section className="card fdp-finding">
            <p className="fdp-kicker">High · acme/robot-arm</p>
            <h2>A secret is committed in config/deploy.yml</h2>
            <p>
              <strong>Why it matters:</strong> anyone who can read the Repo can use this key.
            </p>
            <p>
              <strong>To fix:</strong> rotate the key, then remove it from the file and its history.
            </p>
            <h3>Fix PR</h3>
            <p className="muted">
              Warden can't open a Fix PR for this Rule yet. The To fix steps above say how.
            </p>
          </section>
          <section className="card fdp-finding">
            <p className="fdp-kicker">Medium · acme/planner · Accepted</p>
            <h2>Your coding agent can read .env files</h2>
            <h3>Fix PR</h3>
            <p className="muted">Reopen it to open a Fix PR.</p>
          </section>
          <section className="card fdp-finding">
            <p className="fdp-kicker">Medium · acme/planner</p>
            <h2>Blanket Bash allow in .claude/settings.json</h2>
            <h3>Fix PR</h3>
            <p className="muted">
              {role === "admin" ? (
                <>
                  <a href="#">Let Warden open Fix PRs</a> on Setup.
                </>
              ) : (
                "An Admin can let Warden open Fix PRs."
              )}
            </p>
          </section>
        </>
      )}
    </div>
  );
}

function OtherPage({ page, back }: { page: Page; back: (() => void) | null }) {
  return (
    <div className="fdp">
      <BackLink back={back} />
      <h1>{page}</h1>
      <p className="muted">
        Today's {page} page, unchanged (the button opens it at the step's section).
      </p>
    </div>
  );
}

function Switcher(props: {
  role: Role;
  setRole: (r: Role) => void;
  states: string[];
  stateIx: number;
  setStateIx: (i: number) => void;
  layout: string;
  setLayout: (l: string) => void;
  info: string;
}) {
  return (
    <aside className="fdp-switcher" aria-label="Prototype controls">
      <strong>PROTOTYPE #1275</strong>
      <label>
        Role{" "}
        <select value={props.role} onChange={(e) => props.setRole(e.target.value as Role)}>
          <option value="admin">Admin</option>
          <option value="lead">Lead</option>
          <option value="member">Member</option>
        </select>
      </label>
      <label>
        Team{" "}
        <select value={props.stateIx} onChange={(e) => props.setStateIx(Number(e.target.value))}>
          {props.states.map((s, i) => (
            <option key={s} value={i}>
              {s}
            </option>
          ))}
        </select>
      </label>
      <label>
        Steps{" "}
        <select value={props.layout} onChange={(e) => props.setLayout(e.target.value)}>
          <option value="left">Left column</option>
          <option value="top">Across the top</option>
        </select>
      </label>
      <span className="fdp-info">{props.info}</span>
    </aside>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
