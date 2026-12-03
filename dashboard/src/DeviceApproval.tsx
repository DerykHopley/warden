// The device approval page (`/device`, Guard Local spec #562, story 6): a signed-in person, at any Role, approves the
// code `guard-local login` shows on their laptop, which links that laptop to them in their active Team. It's reached
// only from the address the laptop prints, and sits under Me's header link. The code is sent only once /api/me
// confirms the Team the page was opened in, with the token that answer was asked with, as Me's writes are. It keeps
// nothing: a reload, or a Team switch, shows the empty form again.
import { useOrganization } from "@clerk/react";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { NOT_ANSWERING, tryAgainIn, type GetToken } from "./api.ts";
import type { PageProps } from "./App.tsx";
import { sayRefused } from "./change-refused.ts";
import { approveDeviceCode, type ApproveResult } from "./device-approval.ts";
import { writeInTeam, type TeamCheckRefused } from "./products.ts";

/** An empty field's line, and a 400's or 413's: what was sent isn't a code. */
const ENTER_CODE = "Enter the code your laptop shows, like ABCD-EFGH.";

/** The command the laptop runs, in mono wherever the page names it. */
const LOGIN = <code>guard-local login</code>;

export function DeviceApprovalPage({ getToken, me, onSessionEnded, refreshMe }: PageProps) {
  const { organization } = useOrganization();
  // The header's name for the Team, and never another Team's while Clerk catches up with a switch.
  const teamName = organization?.id === me.team ? organization.name : "your Team";
  return (
    <>
      <h1>Approve a laptop</h1>
      {/* A new Team is a new form: nothing typed, refused or approved in one Team shows in another. */}
      <Approval
        key={me.team ?? ""}
        getToken={getToken}
        team={me.team}
        teamName={teamName}
        onSessionEnded={onSessionEnded}
        refreshMe={refreshMe}
      />
    </>
  );
}

function Approval(props: {
  getToken: GetToken;
  team: string | null;
  teamName: string;
  onSessionEnded: () => void;
  refreshMe: () => void;
}) {
  const id = useId();
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [approved, setApproved] = useState(false);
  // A node, not only words: the 404's and the 409's lines name the command in mono.
  const [line, setLine] = useState<ReactNode>(null);
  // State lags a render behind a quick second press; the ref doesn't, so that press sends nothing.
  const sending = useRef(false);
  // False once a Team switch has replaced this form: its answer, when it comes, is never shown.
  const shown = useRef(true);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);
  const approvedRef = useRef<HTMLParagraphElement>(null);
  // A layout effect, so focus moves in the commit that shows the line: the answer lands after an await, and a plain
  // effect would run a task later, leaving focus on the page body between (#772, #1010).
  useLayoutEffect(() => {
    if (approved) approvedRef.current?.focus();
  }, [approved]);

  async function approve(event: FormEvent) {
    event.preventDefault();
    if (sending.current) return;
    // The server reads the hyphen, spaces and case; the page only trims.
    const userCode = code.trim();
    if (userCode === "") {
      setLine(ENTER_CODE);
      return;
    }
    sending.current = true;
    setBusy(true);
    setLine(null);
    const result = await writeInTeam(props.getToken, props.team, (confirmed) =>
      approveDeviceCode(confirmed, userCode),
    );
    sending.current = false;
    if (!shown.current) return;
    setBusy(false);
    if (result.kind === "approved") {
      setApproved(true);
      return;
    }
    setLine(refusedLine(result, props));
  }

  return (
    <section className="card device-approval" aria-label="Approve a laptop">
      <p>
        Enter the code {LOGIN} shows on your laptop. Approving it links that laptop to you in{" "}
        {props.teamName}.
      </p>
      <p className="device-warning">
        Only approve a code you started yourself, on your own laptop.
      </p>
      {approved ? (
        // Focusable from code only: it takes focus once the form goes.
        <p className="device-approved" ref={approvedRef} tabIndex={-1}>
          Approved. Your laptop finishes linking in a few seconds; you can close this page.
        </p>
      ) : (
        <>
          <form
            className="link-form"
            aria-labelledby={`${id}-label`}
            onSubmit={(event) => void approve(event)}
          >
            <div className="field link-field device-code-field">
              <label className="field-label" id={`${id}-label`} htmlFor={`${id}-code`}>
                Code from your laptop
              </label>
              <input
                id={`${id}-code`}
                type="text"
                autoComplete="off"
                autoCapitalize="characters"
                spellCheck={false}
                value={code}
                onChange={(event) => {
                  setCode(event.target.value);
                  // A refusal was about the code as it was sent; once it's edited, it no longer holds.
                  setLine(null);
                }}
              />
            </div>
            {/* Busy, not disabled: a disabled button drops focus, and a screen reader loses its place. */}
            <button
              type="submit"
              className="primary"
              aria-busy={busy || undefined}
              aria-disabled={busy || undefined}
            >
              Approve
            </button>
          </form>
          {line !== null && (
            <p className="notice me-line" role="alert">
              {line}
            </p>
          )}
        </>
      )}
    </section>
  );
}

/**
 * A refused approval's line: the route's own refusals here (its 429 counts codes that matched nothing), and every other
 * as each write of a person's own says it (`sayRefused`), acting on it first.
 */
function refusedLine(
  result: Exclude<ApproveResult, { kind: "approved" }> | TeamCheckRefused,
  page: { teamName: string; onSessionEnded: () => void; refreshMe: () => void },
): ReactNode {
  switch (result.kind) {
    case "no-such-code":
      return (
        <>
          No code like that is waiting in {page.teamName}. Check it against your laptop, or run{" "}
          {LOGIN} again.
        </>
      );
    case "already-approved":
      return <>Someone else in your Team approved this code. Run {LOGIN} again on your laptop.</>;
    case "not-a-code":
      return ENTER_CODE;
    case "too-many-codes":
      return tryAgainIn(result.retryAfter, "codes that don't match");
    case "no-laptop-profile":
      return "You don't have a Laptop profile in this Team. Ask your Admin to give you one on People, then approve the code again.";
    default:
      return sayRefused(result, page, NOT_ANSWERING);
  }
}
