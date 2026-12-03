// The Name your Team page (spec #845, stories 3 to 6 and 10), at `/teams/new`: a Team name and Create. On the 201,
// Clerk's own switch makes the new Team the active Organization and the page goes to Setup, where the creator lands
// (the spec's decision 3). Every other answer is one line under the form, with the typed name kept.
import { useClerk } from "@clerk/react";
import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { NOT_ANSWERING, tryAgainIn, type GetToken } from "./api.ts";
import { CREATED_LANDING } from "./landing.ts";
import { goTo } from "./navigate.ts";
import { waitsOnTeamTask } from "./session-task.ts";
import { createTeam } from "./teams.ts";

/** The 64 characters `CreateTeamBody` allows a name. */
const NAME_MAX = 64;

/**
 * The line when the Team exists but the page can't make it the active one: Clerk's switch rejected or never settled,
 * or the 2xx didn't say which Team it made.
 */
export const SWITCH_FAILED = "Your Team was created. Choose it from the switcher above.";

/** How long Clerk's switch has to settle before the page stops waiting and points to the switcher. */
export const SWITCH_WAIT_MS = 10_000;

/** The address the page is at: where a Create started, so the page moves only a person still there. */
const here = () => location.pathname + location.search;

/** Whether Clerk's switch settled well within `SWITCH_WAIT_MS`: a rejection, or no answer by then, is false. */
async function switchedWithin(switching: Promise<unknown>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waited = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), SWITCH_WAIT_MS);
  });
  try {
    return await Promise.race([
      switching.then(
        () => true,
        () => false,
      ),
      waited,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function NameYourTeamPage(props: {
  getToken: GetToken;
  onSessionEnded: () => void;
  /** Called once the page has moved to Setup, so the shell renders what's at the path now. */
  onCreated: () => void;
  /**
   * With no Team, the person's Invitations (Clerk's switcher, where it lists them), shown first, and the form under
   * "Or create your own Team"; null in a Team, where the header's switcher holds them and the form is alone.
   */
  invitations: ReactNode | null;
}) {
  const clerk = useClerk();
  const [name, setName] = useState("");
  // `created`: the Team exists but isn't the active one (`SWITCH_FAILED`), so Create sends nothing more.
  const [phase, setPhase] = useState<"idle" | "creating" | "created">("idle");
  const [line, setLine] = useState<string | null>(null);
  // State lags a render behind a quick second press; the ref doesn't, so that press sends nothing, and a double click
  // makes one Team.
  const sending = useRef(false);

  async function create(event: FormEvent) {
    event.preventDefault();
    if (sending.current) return;
    sending.current = true;
    const startedAt = here();
    setPhase("creating");
    setLine(null);
    const result = await createTeam(props.getToken, { name });
    if (result.kind === "created" || result.kind === "created-unread") {
      // A session waiting on Clerk's choose-organization task (#937): Clerk's switch finishes the task, then loads its
      // task address and renders nothing new before the page goes (clerk-js 6.49.0 and 6.50.0's `setActive`).
      const pending = waitsOnTeamTask(clerk.session);
      if (
        result.kind === "created-unread" ||
        !(await switchedWithin(clerk.setActive({ organization: result.team })))
      ) {
        // The Team exists, so Create isn't the way on (it stays off, and `sending` stays set); the switcher above is.
        setPhase("created");
        setLine(SWITCH_FAILED);
        return;
      }
      // A person whose address changed while the switch ran has moved on: the page doesn't pull them to Setup. Not
      // whether the page is still shown: the switch's own new session unmounts it in a Team's view before it settles.
      if (here() !== startedAt) return;
      if (pending) {
        // The page loads Setup afresh itself, as Clerk's load of its task address does: rendered here, Setup would read
        // the session Clerk never sent. Create stays busy until the page goes.
        goTo(CREATED_LANDING);
        return;
      }
      // Replaced, not pushed, as the shell's landing is: it doesn't follow Back within the app.
      history.replaceState(null, "", CREATED_LANDING);
      props.onCreated();
      return;
    }
    sending.current = false;
    setPhase("idle");
    switch (result.kind) {
      case "session-ended":
        props.onSessionEnded();
        return;
      case "too-many-attempts":
        setLine(tryAgainIn(result.retryAfter, "tries to create a Team"));
        return;
      case "too-many-sign-ins":
        setLine(tryAgainIn(result.retryAfter));
        return;
      case "not-answering":
        setLine(NOT_ANSWERING);
        return;
      case "refused":
        setLine(result.words);
    }
  }

  const form = (
    <div className="name-your-team">
      <form
        className="name-your-team-form"
        aria-label="Name your Team"
        onSubmit={(event) => void create(event)}
      >
        <label className="field name-your-team-name">
          <span className="field-label">Team name</span>
          <input
            type="text"
            required
            maxLength={NAME_MAX}
            autoComplete="off"
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        <div className="form-actions">
          {/* Busy, not disabled: a disabled button drops focus, and a screen reader loses its place. */}
          <button
            type="submit"
            className="primary"
            aria-busy={phase === "creating" || undefined}
            aria-disabled={phase !== "idle" || undefined}
          >
            Create
          </button>
        </div>
      </form>
      {/* In the page from the start, empty until Create answers, so a screen reader reads its words when they come. */}
      <p className="row-message name-your-team-line" role="alert">
        {line}
      </p>
    </div>
  );

  if (props.invitations === null) {
    return (
      <>
        <h1>Name your Team</h1>
        {form}
      </>
    );
  }
  return (
    <>
      <div className="switcher name-your-team-invitations">{props.invitations}</div>
      <h2>Or create your own Team</h2>
      {form}
    </>
  );
}
