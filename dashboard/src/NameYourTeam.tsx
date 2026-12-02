// The Name your Team page (spec #845, stories 3 to 6 and 10), at `/teams/new`: a Team name and Create. On the 201,
// Clerk's own switch makes the new Team the active Organization and the page goes to Setup, where the creator lands
// (the spec's decision 3). Every other answer is one line under the form, with the typed name kept.
import { useClerk } from "@clerk/react";
import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { NOT_ANSWERING, tryAgainIn, type GetToken } from "./api.ts";
import { createTeam } from "./teams.ts";

/** The 64 characters `CreateTeamBody` allows a name. */
const NAME_MAX = 64;

/** Where the creator lands once their new Team is the active one. */
const CREATED_LANDING = "/setup";

/** The line when the Team exists but Clerk's switch to it rejected. */
export const SWITCH_FAILED = "Your Team was created. Choose it from the switcher above.";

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
  const { setActive } = useClerk();
  const [name, setName] = useState("");
  // `created`: the Team exists but the switch to it rejected, so Create sends nothing more.
  const [phase, setPhase] = useState<"idle" | "creating" | "created">("idle");
  const [line, setLine] = useState<string | null>(null);
  // State lags a render behind a quick second press; the ref doesn't, so that press sends nothing, and a double click
  // makes one Team.
  const sending = useRef(false);

  async function create(event: FormEvent) {
    event.preventDefault();
    if (sending.current) return;
    sending.current = true;
    setPhase("creating");
    setLine(null);
    const result = await createTeam(props.getToken, { name });
    if (result.kind === "created") {
      try {
        await setActive({ organization: result.team });
      } catch {
        // The Team exists, so Create isn't the way on (it stays off, and `sending` stays set); the switcher above is.
        setPhase("created");
        setLine(SWITCH_FAILED);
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
        setLine(tryAgainIn(result.retryAfter, "Team creations"));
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
