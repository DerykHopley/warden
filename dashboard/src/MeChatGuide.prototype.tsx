// PROTOTYPE (#945), throwaway, never merged. Branch prototype/945-chat-guide only.
// Question: "how should a scripted chat guide in the middle of Me look and flow for a new Admin?"
// Three structurally different variants on the existing /me route, switched with ?variant=A|B|C (default A) and the
// floating pill at the bottom. Scripted: no model calls. Answers live in memory only (a reload or a "Take me there"
// starts the guide again). Step done-ness and links come from firstDaySteps, read-only.
// Round 2 (owner): lead with what the person wants to do in plain words, one question at a time (yes / not now), and
// name the module only after a yes: Guard, then Patch, then Vouch, then "Invite your Team?".
//   A: one centred chat column, bubbles and answer chips; Me's other sections collapsed below it.
//   B: a bounded chat panel; once a module is chosen, a live checklist of its steps appears beside it.
//   C: one question at a time, a full-width card with big choices; earlier answers as a thin trail above.
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { firstDaySteps, type ModuleCard, type Step, type TeamStart } from "./first-day.ts";
import { TIER_WORDS } from "./privacy-tier.ts";
import type { FirstDayBody } from "@warden/contracts";
import "./me-chat-guide.prototype.css";

type ModuleName = ModuleCard["name"];
const ORDER: ModuleName[] = ["Guard", "Patch", "Vouch"];

export const VARIANTS = ["A", "B", "C"] as const;
export type Variant = (typeof VARIANTS)[number];
const VARIANT_NAMES: Record<Variant, string> = {
  A: "Chat column",
  B: "Chat + checklist",
  C: "One question at a time",
};

export function readVariant(): Variant {
  const v = new URLSearchParams(location.search).get("variant")?.toUpperCase();
  return (VARIANTS as readonly string[]).includes(v ?? "") ? (v as Variant) : "A";
}

/** Where the guide is in its script. */
type Pos =
  | { at: "ask"; module: ModuleName }
  | { at: "offer"; module: ModuleName }
  | { at: "step"; module: ModuleName; index: number }
  | { at: "tour" }
  | { at: "invite" }
  | { at: "end" };

const FIRST: Pos = { at: "ask", module: "Guard" };

/** `minor` choices are the side ways out (go straight to a module, show me around), shown apart from the answers. */
type Choice =
  | { kind: "go"; label: string; trail?: string; to: Pos; primary?: boolean; minor?: boolean }
  | { kind: "link"; label: string; href: string; primary?: boolean }
  | { kind: "hide"; label: string };

/**
 * What Warden says at a point, and the answers on offer. The chat variants say intro, headline and detail as bubbles;
 * the one-question variant (C) leads with the intro, asks the headline big, and puts the detail under it.
 */
type Turn = {
  intro: ReactNode[];
  eyebrow?: string;
  headline: ReactNode;
  detail?: ReactNode;
  step?: Step;
  choices: Choice[];
};

/** A turn as chat bubbles, in order; the headline is the one Done marks. */
function chatLines(turn: Turn): { line: ReactNode; headline: boolean }[] {
  const headline = turn.eyebrow ? (
    <strong>
      {turn.eyebrow}: {turn.headline}
    </strong>
  ) : (
    turn.headline
  );
  return [
    ...turn.intro.map((line) => ({ line, headline: false })),
    { line: headline, headline: true },
    ...(turn.detail ? [{ line: turn.detail, headline: false }] : []),
  ];
}

/** One past turn and the answer given to it; `trail` is the answer as C's trail shows it. */
type Said = { pos: Pos; answer: string; trail: string };

/**
 * The plain-need script per module: the question asked first (no module name), and once answered yes, what the
 * module does and the offer. Prototype wording, decided for the owner on #945.
 */
const NEEDS: Record<
  ModuleName,
  { ask: string; topic: string; then: ReactNode; offer: string; yes: string }
> = {
  Guard: {
    ask: "Do you build with AI coding agents?",
    topic: "Coding agents",
    then: (
      <>
        Then <strong>Guard</strong> can secure how you build: it watches your Repos and your coding
        agents for what they're exposed to.
      </>
    ),
    offer: "Shall we install it?",
    yes: "Yes, install Guard",
  },
  Patch: {
    ask: "Do you ship software others use, and want to know when it has a known vulnerability?",
    topic: "Software you ship",
    then: (
      <>
        Then <strong>Patch</strong> can watch your Products, the software you ship, for known
        vulnerabilities in their Dependencies.
      </>
    ),
    offer: "Shall we set it up?",
    yes: "Yes, set up Patch",
  },
  Vouch: {
    ask: "Do you need to show an auditor you meet a standard, like TISAX or ISO 27001?",
    topic: "Audits",
    then: (
      <>
        Then <strong>Vouch</strong> can show how ready your Team is for an audit, against the
        Catalogue you choose, such as ISA 2027.1 for TISAX.
      </>
    ),
    offer: "Shall we set it up?",
    yes: "Yes, set up Vouch",
  },
};

/** Prototype wording: what you'll do where a step's link lands. */
const HINTS: Record<string, string> = {
  "Connect GitHub":
    "On Setup, install Warden's GitHub App on your Organization. Warden only reads.",
  "Choose Repos": "Pick the Repos Warden should watch. You can change them any time.",
  "See the first Scan's Findings": "Once the first Scan runs, its Findings show here, worst first.",
  "Turn on the agent hook":
    "Add the hook to your coding agents' settings, so Warden sees what they do. You can skip it.",
  "Add a Product": "Name a Product you ship and the Repos it's built from.",
  "See its vulnerability Findings":
    "Warden checks the Product's Dependencies against known vulnerabilities.",
  "Turn on a Catalogue": "Choose the Catalogue you'll be audited against.",
  'See "Are we ready for the audit?" and its Gaps': "Overview answers it, with each Gap to close.",
};

const TOUR: [string, string][] = [
  ["Overview", "where your Team is, and whether you're ready for an audit."],
  ["Findings", "what's open in your Repos, coding agents and Products, worst first."],
  ["Products", "the software you ship, for Patch."],
  ["People", "who's in your Team, and inviting more."],
  ["Setup", "GitHub, Repos, the agent hook and Catalogues."],
  ["Me", "your own first day and sessions. You're here."],
];

const doneCount = (card: ModuleCard) => card.steps.filter((s) => s.done).length;
const progress = (card: ModuleCard) => `${doneCount(card)} of ${card.steps.length} done`;

/** Modules already asked about, offered or started, in this conversation. */
function seenModules(history: Said[], pos: Pos): ModuleName[] {
  return [...history.map((h) => h.pos), pos].flatMap((p) => ("module" in p ? [p.module] : []));
}

/** The next plain-need question not yet asked, or "Invite your Team?" after the three. */
function nextAfter(history: Said[], pos: Pos): Pos {
  const seen = seenModules(history, pos);
  const next = ORDER.find((m) => !seen.includes(m));
  return next ? { at: "ask", module: next } : { at: "invite" };
}

/** The side ways out: straight to each other module's offer, and the page tour. */
function sideWays(except: ModuleName[], tour = true): Choice[] {
  return [
    ...ORDER.filter((m) => !except.includes(m)).map((m) => ({
      kind: "go" as const,
      label: `Go straight to ${m}`,
      trail: m,
      to: { at: "offer" as const, module: m },
      minor: true,
    })),
    ...(tour
      ? [
          {
            kind: "go" as const,
            label: "Just show me around",
            trail: "Show me around",
            to: { at: "tour" } as Pos,
            minor: true,
          },
        ]
      : []),
  ];
}

/** The script: what Warden says at `pos`, from the Team's start and what was said before. */
function turnAt(pos: Pos, start: TeamStart, history: Said[]): Turn {
  const { cards, invite } = firstDaySteps(start);
  const card = (name: ModuleName) => cards.find((c) => c.name === name)!;
  const notNow = (topic: string): Choice => ({
    kind: "go",
    label: "Not now",
    trail: `${topic}: not now`,
    to: nextAfter(history, pos),
  });
  switch (pos.at) {
    case "ask": {
      const need = NEEDS[pos.module];
      return {
        intro:
          history.length === 0
            ? ["Hi, I'm Warden. I'll help you get your Team started, with a few quick questions."]
            : [],
        headline: need.ask,
        choices: [
          {
            kind: "go",
            label: "Yes",
            trail: `${need.topic}: yes`,
            to: { at: "offer", module: pos.module },
            primary: true,
          },
          notNow(need.topic),
          ...sideWays([pos.module]),
        ],
      };
    }
    case "offer": {
      const need = NEEDS[pos.module];
      const c = card(pos.module);
      const done = doneCount(c);
      return {
        intro: [need.then],
        headline: need.offer,
        detail:
          done > 0
            ? `Your Team has done ${done} of its ${c.steps.length} steps already.`
            : `It's ${c.steps.length} short steps, and none waits on another.`,
        choices: [
          {
            kind: "go",
            label: need.yes,
            trail: pos.module,
            to: { at: "step", module: pos.module, index: 0 },
            primary: true,
          },
          notNow(pos.module),
          ...sideWays([pos.module]),
        ],
      };
    }
    case "tour":
      return {
        intro: [
          "Here's what each page is for:",
          <ul className="proto-tour" key="tour">
            {TOUR.map(([page, what]) => (
              <li key={page}>
                <strong>{page}</strong>: {what}
              </li>
            ))}
          </ul>,
        ],
        headline: "Shall we carry on with the questions?",
        choices: [
          {
            kind: "go",
            label: "Carry on",
            // Back to the question you left for the tour.
            to: history.at(-1)?.pos ?? FIRST,
            primary: true,
          },
          ...sideWays([], false),
        ],
      };
    case "step": {
      const c = card(pos.module);
      const step = c.steps[pos.index]!;
      const last = pos.index === c.steps.length - 1;
      return {
        intro: [],
        eyebrow: `${c.name}, step ${pos.index + 1} of ${c.steps.length}`,
        headline: `${step.words}${step.optional ? " (optional)" : ""}`,
        detail: step.done ? "Your Team has done this already." : HINTS[step.words],
        step,
        choices: [
          {
            kind: "link",
            label: step.done ? "Open it again" : "Take me there",
            href: step.href,
            primary: !step.done,
          },
          {
            kind: "go",
            label: last
              ? `I'm done with ${c.name}`
              : step.done
                ? "Next step"
                : "Skip to the next step",
            trail: last ? `${c.name} done` : `Step ${pos.index + 2}`,
            to: last ? nextAfter(history, pos) : { ...pos, index: pos.index + 1 },
            primary: step.done,
          },
          ...sideWays([pos.module]),
        ],
      };
    }
    case "invite": {
      const started = ORDER.filter((m) =>
        history.some((h) => h.pos.at === "step" && h.pos.module === m),
      );
      return {
        intro: [
          started.length > 0
            ? `That's ${started.join(" and ")} started.`
            : "That's the questions. You can start any of them later, from here or from Setup.",
        ],
        headline: "Invite your Team?",
        detail: invite.done
          ? "Your Team already has others in it. You can invite more on People."
          : "Warden works best with your Team in it.",
        step: invite,
        choices: [
          {
            kind: "link",
            label: invite.done ? "Open People" : "Invite on People",
            href: invite.href,
            primary: !invite.done,
          },
          { kind: "go", label: "Not now", trail: "Invite: not now", to: { at: "end" } },
        ],
      };
    }
    case "end": {
      const started = ORDER.filter((m) =>
        history.some((h) => h.pos.at === "step" && h.pos.module === m),
      );
      return {
        intro: [],
        headline: "What next?",
        choices: [
          ...sideWays(started).map((c) =>
            c.kind === "go" && c.to.at === "offer"
              ? { ...c, label: `Start ${c.to.module}`, minor: false }
              : c,
          ),
          { kind: "hide", label: "I know my way around: hide this" },
        ],
      };
    }
  }
}

/** The guide's memory: what was said, and where it is now. */
function useGuide() {
  const [history, setHistory] = useState<Said[]>([]);
  const [pos, setPos] = useState<Pos>(FIRST);
  return {
    history,
    pos,
    answer(choice: Extract<Choice, { kind: "go" }>) {
      setHistory((h) => [...h, { pos, answer: choice.label, trail: choice.trail ?? choice.label }]);
      setPos(choice.to);
    },
    jump(to: Pos, label: string) {
      setHistory((h) => [...h, { pos, answer: label, trail: label }]);
      setPos(to);
    },
    /** Back to the turn at `index` in the history, dropping what came after. */
    backTo(index: number) {
      setPos(history[index]!.pos);
      setHistory((h) => h.slice(0, index));
    },
    restart() {
      setHistory([]);
      setPos(FIRST);
    },
  };
}

type GuideProps = {
  start: TeamStart;
  firstDay: FirstDayBody;
  busy: boolean;
  line: string | null;
  onHide: () => void;
};

export function MeChatGuidePrototype(props: GuideProps & { variant: Variant }) {
  const guide = useGuide();
  if (props.variant === "B") return <VariantB {...props} guide={guide} />;
  if (props.variant === "C") return <VariantC {...props} guide={guide} />;
  return <VariantA {...props} guide={guide} />;
}

type Guide = ReturnType<typeof useGuide>;

const isMinor = (c: Choice) => c.kind === "go" && c.minor === true;

/** A choice as a button, a link, or Hide this. */
function ChoiceButton({
  choice,
  guide,
  onHide,
  className,
}: {
  choice: Choice;
  guide: Guide;
  onHide: () => void;
  className: string;
}) {
  const cls = `${className}${"primary" in choice && choice.primary ? " is-primary" : ""}`;
  if (choice.kind === "link") {
    return (
      <a className={cls} href={choice.href}>
        <span className="proto-choice-label">
          {choice.label} <span aria-hidden="true">→</span>
        </span>
      </a>
    );
  }
  if (choice.kind === "hide") {
    return (
      <button type="button" className={cls} onClick={onHide}>
        {choice.label}
      </button>
    );
  }
  return (
    <button type="button" className={cls} onClick={() => guide.answer(choice)}>
      <span className="proto-choice-label">{choice.label}</span>
    </button>
  );
}

/** The side ways out, as a quiet row of text buttons under the answers. */
function MinorWays({ choices, guide }: { choices: Choice[]; guide: Guide }) {
  const minor = choices.filter(isMinor);
  if (minor.length === 0) return null;
  return (
    <p className="proto-minor">
      <span className="muted">Or: </span>
      {minor.map((c) => (
        <button
          key={c.label}
          type="button"
          className="proto-text-button"
          onClick={() => c.kind === "go" && guide.answer(c)}
        >
          {c.label}
        </button>
      ))}
    </p>
  );
}

function DoneMark({ step }: { step?: Step }) {
  return step?.done ? <span className="step-done">Done</span> : null;
}

function HideThis({ busy, onHide, line }: Pick<GuideProps, "busy" | "onHide" | "line">) {
  return (
    <>
      <button
        type="button"
        className="secondary proto-hide"
        aria-busy={busy || undefined}
        onClick={onHide}
      >
        Hide this
      </button>
      {line !== null && (
        <p className="notice me-line" role="alert">
          {line}
        </p>
      )}
    </>
  );
}

/** What Warden collects about you, folded away: the owner dropped Link your laptop for Admins. */
function Collects({ firstDay }: { firstDay: FirstDayBody }) {
  return (
    <details className="proto-collapsed">
      <summary>What Warden collects about you</summary>
      <ul className="first-day-lines">
        <li>
          When the agent hook is on, it sends what your coding agent does, at your Team's Privacy
          tier: {TIER_WORDS[firstDay.privacyTier]}
        </li>
        <li>Warden redacts what arrives, whatever the tier.</li>
        <li>
          A flag on a session means your agent's setup didn't cover something, not that you did
          wrong.
        </li>
      </ul>
    </details>
  );
}

/** Keeps the newest turn in view as the chat grows (not on first render). */
function useFollow(dep: unknown) {
  const ref = useRef<HTMLDivElement>(null);
  const first = useRef(true);
  useLayoutEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    ref.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [dep]);
  return ref;
}

// ---------------------------------------------------------------- A: one centred chat column

function VariantA({ guide, ...props }: GuideProps & { guide: Guide }) {
  const id = useId();
  const turn = turnAt(guide.pos, props.start, guide.history);
  const follow = useFollow(guide.history.length);
  return (
    <>
      <section className="proto-a" aria-labelledby={`${id}-h`}>
        <div className="proto-a-head">
          <h2 id={`${id}-h`}>Your first day</h2>
          <HideThis {...props} />
        </div>
        <ol className="proto-a-log" aria-label="Conversation">
          {guide.history.map((said, i) => (
            <li key={i}>
              <WardenBubbles turn={turnAt(said.pos, props.start, guide.history.slice(0, i))} />
              <p className="proto-bubble is-you">{said.answer}</p>
            </li>
          ))}
          <li>
            <WardenBubbles turn={turn} />
          </li>
        </ol>
        <div className="proto-a-answer" ref={follow}>
          <div className="proto-a-chips" role="group" aria-label="Your answer">
            {turn.choices
              .filter((c) => !isMinor(c))
              .map((c) => (
                <ChoiceButton
                  key={c.label}
                  choice={c}
                  guide={guide}
                  onHide={props.onHide}
                  className="proto-chip"
                />
              ))}
          </div>
          <MinorWays choices={turn.choices} guide={guide} />
        </div>
        {guide.history.length > 0 && (
          <button type="button" className="proto-text-button" onClick={guide.restart}>
            Start again
          </button>
        )}
      </section>
      <div className="proto-a-below">
        <Collects firstDay={props.firstDay} />
      </div>
    </>
  );
}

function WardenBubbles({ turn }: { turn: Turn }) {
  return (
    <div className="proto-warden">
      <span className="proto-avatar" aria-hidden="true">
        W
      </span>
      <div className="proto-bubbles">
        {chatLines(turn).map(({ line, headline }, i) => (
          <div key={i} className="proto-bubble">
            {line}
            {headline && turn.step?.done && (
              <>
                {" "}
                <DoneMark step={turn.step} />
              </>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

/** Variant A wraps Me's own Your sessions in a fold, so the chat is the page. */
export function ProtoSessionsFold({
  variant,
  children,
}: {
  variant: Variant;
  children: ReactNode;
}) {
  if (variant !== "A") return <>{children}</>;
  return (
    <details className="proto-collapsed proto-a-below">
      <summary>Your sessions</summary>
      {children}
    </details>
  );
}

// ---------------------------------------------------------------- B: chat panel + live checklist

function VariantB({ guide, ...props }: GuideProps & { guide: Guide }) {
  const id = useId();
  const turn = turnAt(guide.pos, props.start, guide.history);
  const logRef = useRef<HTMLOListElement>(null);
  useEffect(() => {
    const log = logRef.current;
    if (log) log.scrollTop = log.scrollHeight;
  }, [guide.history.length]);
  const { cards, invite } = firstDaySteps(props.start);
  // The checklist appears once a module is chosen (its first step reached), and follows the latest one.
  const chosen = [guide.pos, ...[...guide.history].reverse().map((h) => h.pos)].find(
    (p): p is Extract<Pos, { at: "step" }> => p.at === "step",
  )?.module;
  const focusCard = cards.find((c) => c.name === chosen);
  const currentIndex = guide.pos.at === "step" ? guide.pos.index : null;

  return (
    <section className="proto-b" aria-labelledby={`${id}-h`}>
      <div className="proto-b-head">
        <h2 id={`${id}-h`}>Your first day</h2>
        {guide.history.length > 0 && (
          <button
            type="button"
            className="proto-text-button proto-b-restart"
            onClick={guide.restart}
          >
            Start again
          </button>
        )}
        <HideThis {...props} />
      </div>
      <div className={`proto-b-grid${focusCard ? " has-list" : ""}`}>
        <div className="proto-b-chat">
          <ol className="proto-b-log" ref={logRef} aria-label="Conversation">
            {guide.history.map((said, i) => (
              <li key={i}>
                <WardenBubbles turn={turnAt(said.pos, props.start, guide.history.slice(0, i))} />
                <p className="proto-bubble is-you">{said.answer}</p>
              </li>
            ))}
            <li>
              <WardenBubbles turn={turn} />
            </li>
          </ol>
          <div className="proto-b-answers">
            <div className="proto-b-chips" role="group" aria-label="Your answer">
              {turn.choices
                .filter((c) => !isMinor(c))
                .map((c) => (
                  <ChoiceButton
                    key={c.label}
                    choice={c}
                    guide={guide}
                    onHide={props.onHide}
                    className="proto-chip"
                  />
                ))}
            </div>
            <MinorWays choices={turn.choices} guide={guide} />
          </div>
        </div>
        {focusCard && (
          <aside className="proto-b-list" aria-label="Checklist">
            <h3>
              {focusCard.name} <span className="muted">{progress(focusCard)}</span>
            </h3>
            <ol className="proto-b-steps">
              {focusCard.steps.map((s, i) => (
                <li
                  key={s.words}
                  aria-current={
                    guide.pos.at === "step" &&
                    guide.pos.module === focusCard.name &&
                    currentIndex === i
                      ? "step"
                      : undefined
                  }
                >
                  <span className={`proto-mark${s.done ? " is-done" : ""}`} aria-hidden="true">
                    {s.done ? "✓" : i + 1}
                  </span>
                  <button
                    type="button"
                    className="proto-text-button"
                    onClick={() =>
                      guide.jump(
                        { at: "step", module: focusCard.name, index: i },
                        `Go to: ${s.words}`,
                      )
                    }
                  >
                    {s.words}
                    {s.optional && " (optional)"}
                  </button>
                  {s.done && <span className="proto-sr"> Done</span>}
                </li>
              ))}
              <li aria-current={guide.pos.at === "invite" ? "step" : undefined}>
                <span className={`proto-mark${invite.done ? " is-done" : ""}`} aria-hidden="true">
                  {invite.done ? "✓" : "+"}
                </span>
                <a href={invite.href}>Invite your Team</a>
              </li>
            </ol>
            <h4>Other modules</h4>
            <ul className="proto-b-modules">
              {cards
                .filter((c) => c !== focusCard)
                .map((c) => (
                  <li key={c.name}>
                    <button
                      type="button"
                      className="proto-text-button"
                      onClick={() => guide.jump({ at: "offer", module: c.name }, c.name)}
                    >
                      {c.name}
                    </button>{" "}
                    <span className="muted">{progress(c)}</span>
                  </li>
                ))}
            </ul>
          </aside>
        )}
      </div>
      <Collects firstDay={props.firstDay} />
    </section>
  );
}

// ---------------------------------------------------------------- C: one question at a time

function VariantC({ guide, ...props }: GuideProps & { guide: Guide }) {
  const id = useId();
  const turn = turnAt(guide.pos, props.start, guide.history);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    headingRef.current?.focus();
  }, [guide.history.length]);
  const { cards } = firstDaySteps(props.start);
  const card =
    guide.pos.at === "step"
      ? cards.find((c) => guide.pos.at === "step" && c.name === guide.pos.module)
      : undefined;
  // Before any module: where you are in the three questions.
  const question = guide.pos.at === "ask" ? ORDER.indexOf(guide.pos.module) + 1 : null;

  return (
    <section className="proto-c" aria-labelledby={`${id}-h`}>
      <div className="proto-c-top">
        <nav className="proto-c-trail" aria-label="Your answers so far">
          <button
            type="button"
            className="proto-text-button"
            onClick={guide.restart}
            disabled={guide.history.length === 0}
          >
            Your first day
          </button>
          {guide.history.map((said, i) => (
            <span key={i}>
              <span aria-hidden="true"> › </span>
              <button type="button" className="proto-text-button" onClick={() => guide.backTo(i)}>
                {said.trail}
              </button>
            </span>
          ))}
        </nav>
        <HideThis {...props} />
      </div>
      <div className="proto-c-card">
        {card && guide.pos.at === "step" && (
          <ol className="proto-c-dots" aria-label={`${card.name} steps`}>
            {card.steps.map((s, i) => (
              <li
                key={s.words}
                className={`${s.done ? "is-done" : ""}${guide.pos.at === "step" && guide.pos.index === i ? " is-here" : ""}`}
                aria-label={`${s.words}${s.done ? ", done" : ""}`}
              />
            ))}
          </ol>
        )}
        {question !== null && <p className="proto-c-eyebrow">Question {question} of 3</p>}
        {turn.intro.map((l, i) => (
          <div key={i} className="proto-c-lead">
            {l}
          </div>
        ))}
        {turn.eyebrow && <p className="proto-c-eyebrow">{turn.eyebrow}</p>}
        <h2 id={`${id}-h`} ref={headingRef} tabIndex={-1} className="proto-c-question">
          {turn.headline} <DoneMark step={turn.step} />
        </h2>
        {turn.detail && <p className="proto-c-detail">{turn.detail}</p>}
        <div className="proto-c-actions">
          {turn.choices
            .filter((c) => !isMinor(c))
            .map((c) => (
              <ChoiceButton
                key={c.label}
                choice={c}
                guide={guide}
                onHide={props.onHide}
                className="proto-big"
              />
            ))}
        </div>
        <MinorWays choices={turn.choices} guide={guide} />
      </div>
      <Collects firstDay={props.firstDay} />
    </section>
  );
}

// ---------------------------------------------------------------- the switcher pill

function switchVariant(variant: Variant, step: number, onChange: (v: Variant) => void) {
  const next = VARIANTS[(VARIANTS.indexOf(variant) + step + VARIANTS.length) % VARIANTS.length]!;
  const url = new URL(location.href);
  url.searchParams.set("variant", next);
  history.replaceState(history.state, "", url);
  onChange(next);
}

/** PROTOTYPE switcher: ← label →, arrow keys too (not while typing). Updates ?variant= with replaceState. */
export function PrototypeSwitcher({
  variant,
  onChange,
}: {
  variant: Variant;
  onChange: (v: Variant) => void;
}) {
  const go = (step: number) => switchVariant(variant, step, onChange);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      const el = document.activeElement;
      if (
        el instanceof HTMLInputElement ||
        el instanceof HTMLTextAreaElement ||
        (el as HTMLElement | null)?.isContentEditable
      )
        return;
      switchVariant(variant, e.key === "ArrowLeft" ? -1 : 1, onChange);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [variant, onChange]);
  return (
    <div className="proto-switcher" role="group" aria-label="Prototype variant">
      <button type="button" aria-label="Previous variant" onClick={() => go(-1)}>
        ←
      </button>
      <span>
        {variant} ({VARIANT_NAMES[variant]})
      </span>
      <button type="button" aria-label="Next variant" onClick={() => go(1)}>
        →
      </button>
    </div>
  );
}
