// PROTOTYPE (#945), throwaway, never merged. Branch prototype/945-chat-guide only.
// Question: "how should a scripted chat guide in the middle of Me look and flow for a new Admin?"
// Three structurally different variants on the existing /me route, switched with ?variant=A|B|C (default A) and the
// floating pill at the bottom. Scripted: no model calls. Answers live in memory only (a reload or a "Take me there"
// starts the guide again). Step done-ness and links come from firstDaySteps, read-only.
//   A: one centred chat column, bubbles and answer chips; Me's other sections collapsed below it.
//   B: a bounded chat panel with a live checklist of the chosen module's steps beside it.
//   C: one question at a time, a full-width card with big choices; earlier answers as a thin trail above.
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { firstDaySteps, type ModuleCard, type Step, type TeamStart } from "./first-day.ts";
import { TIER_WORDS } from "./privacy-tier.ts";
import type { FirstDayBody } from "@warden/contracts";
import "./me-chat-guide.prototype.css";

type ModuleName = ModuleCard["name"];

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
  | { at: "choose" }
  | { at: "tour" }
  | { at: "step"; module: ModuleName; index: number }
  | { at: "invite"; module: ModuleName }
  | { at: "end"; module: ModuleName };

type Choice =
  | { kind: "go"; label: string; sub?: string; to: Pos; primary?: boolean }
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

/** One past turn and the answer given to it. */
type Said = { pos: Pos; answer: string };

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
    "Warden checks the Product's dependencies against known vulnerabilities.",
  "Turn on a Catalogue": "Choose the standard you'll be audited against.",
  'See "Are we ready for the audit?" and its Gaps': "Overview answers it, with each Gap to close.",
};

const TOUR: [string, string][] = [
  ["Overview", "where your Team is, and whether you're ready for an audit."],
  ["Findings", "what's open in your code, agents and Products, worst first."],
  ["Products", "the software you ship, for Patch."],
  ["People", "who's in your Team, and inviting more."],
  ["Setup", "GitHub, Repos, the agent hook and Catalogues."],
  ["Me", "your own first day and sessions. You're here."],
];

const doneCount = (card: ModuleCard) => card.steps.filter((s) => s.done).length;
const progress = (card: ModuleCard) => `${doneCount(card)} of ${card.steps.length} done`;

function moduleChoices(cards: ModuleCard[], except: ModuleName[] = []): Choice[] {
  return cards
    .filter((c) => !except.includes(c.name))
    .map((c) => ({
      kind: "go" as const,
      label: c.name,
      sub: `${c.gives} ${progress(c)}.`,
      to: { at: "step" as const, module: c.name, index: 0 },
    }));
}

/** The script: what Warden says at `pos`, from the Team's start. */
function turnAt(pos: Pos, start: TeamStart, history: Said[]): Turn {
  const { cards, invite } = firstDaySteps(start);
  const card = (name: ModuleName) => cards.find((c) => c.name === name)!;
  const tourChoice: Choice = { kind: "go", label: "Just show me around", to: { at: "tour" } };
  switch (pos.at) {
    case "choose":
      return {
        intro: history.length === 0 ? ["Hi, I'm Warden. I'll help you get your Team started."] : [],
        headline: "What would you like Warden to help with first?",
        choices: [...moduleChoices(cards), tourChoice],
      };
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
        headline: "Where would you like to start?",
        choices: moduleChoices(cards),
      };
    case "step": {
      const c = card(pos.module);
      const step = c.steps[pos.index]!;
      const last = pos.index === c.steps.length - 1;
      return {
        intro:
          pos.index === 0
            ? [
                `${c.name}: ${c.gives}`,
                `${c.steps.length} steps. Take them in any order; none waits on another.`,
              ]
            : [],
        eyebrow: `Step ${pos.index + 1} of ${c.steps.length}`,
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
            to: last ? { at: "invite", module: c.name } : { ...pos, index: pos.index + 1 },
            primary: step.done,
          },
          { kind: "go", label: "Choose another module", to: { at: "choose" } },
        ],
      };
    }
    case "invite":
      return {
        intro: [`That's ${pos.module} started.`],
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
          { kind: "go", label: "Not now", to: { at: "end", module: pos.module } },
        ],
      };
    case "end": {
      const seen = history.flatMap((h) => ("module" in h.pos ? [h.pos.module] : []));
      return {
        intro: [],
        headline: "What next?",
        choices: [
          ...moduleChoices(cards, [...seen, pos.module]).map((c) => ({
            ...c,
            label: `Start ${c.label}`,
          })),
          tourChoice,
          { kind: "hide", label: "I know my way around: hide this" },
        ],
      };
    }
  }
}

/** The guide's memory: what was said, and where it is now. */
function useGuide() {
  const [history, setHistory] = useState<Said[]>([]);
  const [pos, setPos] = useState<Pos>({ at: "choose" });
  return {
    history,
    pos,
    answer(choice: Extract<Choice, { kind: "go" }>) {
      setHistory((h) => [...h, { pos, answer: choice.label }]);
      setPos(choice.to);
    },
    jump(to: Pos, label: string) {
      setHistory((h) => [...h, { pos, answer: label }]);
      setPos(to);
    },
    /** Back to the turn at `index` in the history, dropping what came after. */
    backTo(index: number) {
      setPos(history[index]!.pos);
      setHistory((h) => h.slice(0, index));
    },
    restart() {
      setHistory([]);
      setPos({ at: "choose" });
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
      {choice.sub && <span className="proto-choice-sub">{choice.sub}</span>}
    </button>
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
        <div className="proto-a-chips" ref={follow} role="group" aria-label="Your answer">
          {turn.choices.map((c) => (
            <ChoiceButton
              key={c.label}
              choice={c}
              guide={guide}
              onHide={props.onHide}
              className="proto-chip"
            />
          ))}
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
  const lastModule = [guide.pos, ...[...guide.history].reverse().map((h) => h.pos)].find(
    (p): p is Extract<Pos, { module: ModuleName }> => "module" in p,
  )?.module;
  const focusCard = cards.find((c) => c.name === lastModule);
  const currentIndex = guide.pos.at === "step" ? guide.pos.index : null;

  return (
    <section className="proto-b" aria-labelledby={`${id}-h`}>
      <div className="proto-b-head">
        <h2 id={`${id}-h`}>Your first day</h2>
        <HideThis {...props} />
      </div>
      <div className="proto-b-grid">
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
          <div className="proto-b-answers" role="group" aria-label="Your answer">
            {turn.choices.map((c) => (
              <ChoiceButton
                key={c.label}
                choice={c}
                guide={guide}
                onHide={props.onHide}
                className="proto-chip"
              />
            ))}
          </div>
        </div>
        <aside className="proto-b-list" aria-label="Checklist">
          {focusCard ? (
            <>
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
            </>
          ) : (
            <h3>Modules</h3>
          )}
          <ul className="proto-b-modules">
            {cards
              .filter((c) => c !== focusCard)
              .map((c) => (
                <li key={c.name}>
                  <button
                    type="button"
                    className="proto-text-button"
                    onClick={() => guide.jump({ at: "step", module: c.name, index: 0 }, c.name)}
                  >
                    {c.name}
                  </button>{" "}
                  <span className="muted">{progress(c)}</span>
                </li>
              ))}
          </ul>
          <Collects firstDay={props.firstDay} />
        </aside>
      </div>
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
    "module" in guide.pos
      ? cards.find((c) => "module" in guide.pos && c.name === guide.pos.module)
      : undefined;
  const big = turn.choices.filter((c) => c.kind === "go" && c.sub);
  const small = turn.choices.filter((c) => !(c.kind === "go" && c.sub));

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
                {said.answer}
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
        {big.length > 0 && (
          <div className="proto-c-tiles">
            {big.map((c) => (
              <ChoiceButton
                key={c.label}
                choice={c}
                guide={guide}
                onHide={props.onHide}
                className="proto-tile"
              />
            ))}
          </div>
        )}
        <div className="proto-c-actions">
          {small.map((c) => (
            <ChoiceButton
              key={c.label}
              choice={c}
              guide={guide}
              onHide={props.onHide}
              className="proto-big"
            />
          ))}
        </div>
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
