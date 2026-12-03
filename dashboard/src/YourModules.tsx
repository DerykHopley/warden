// Your modules on Me (#945, the owner's preview): an Admin's started modules, one card each, apart from the
// conversation, which stays the only place they answer. The cards stay while the conversation moves on, ends or is
// hidden, so an Admin keeps seeing "Guard: Set up". Which modules show, and each one's state, are your-modules.ts's.
import { useId } from "react";
import type { ModuleCard } from "./your-modules.ts";

export function YourModules({ cards }: { cards: ModuleCard[] }) {
  const id = useId();
  return (
    <section className="your-modules" aria-labelledby={`${id}-heading`}>
      <h2 id={`${id}-heading`}>Your modules</h2>
      <div className="module-cards">
        {cards.map((card) => (
          <Card key={card.module} card={card} />
        ))}
      </div>
    </section>
  );
}

/** One module: its name and what it gives, Set up or how many steps are done, then its steps, each a link. */
function Card({ card }: { card: ModuleCard }) {
  const id = useId();
  return (
    <section className="card module-card" aria-labelledby={`${id}-heading`}>
      <h3 id={`${id}-heading`}>{card.name}</h3>
      <p className="module-gives muted">{card.gives}</p>
      <p className={`module-state${card.setUp ? " is-set-up" : ""}`}>
        {card.setUp ? "Set up" : `${card.done} of ${card.steps.length} done`}
      </p>
      <ol className="module-steps" aria-label={`${card.name} steps`}>
        {card.steps.map((step, index) => (
          <li key={step.id} aria-current={step.id === card.current ? "step" : undefined}>
            {/* The mark is drawn from data-mark in CSS, so it adds no words to the step's text. */}
            <span
              className={`step-mark${step.done ? " is-done" : ""}`}
              data-mark={step.done ? "✓" : String(index + 1)}
              aria-hidden="true"
            />
            <span>
              <a href={step.href}>{step.words}</a>
              {step.optional && " (optional)"}
              {step.done && (
                <>
                  {" "}
                  <span className="step-done">Done</span>
                </>
              )}
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}
