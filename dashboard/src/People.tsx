// The People page: everyone in the Team who has opened Warden, with their Role. An Admin gives Roles and invites
// people here.
import { Role, type TeamMember } from "@warden/contracts";
import { useCallback, useRef, useState, type FormEvent } from "react";
import { NOT_ANSWERING, sentence, TEAM_NOT_OPENED, tryAgainIn } from "./api.ts";
import type { PageProps } from "./App.tsx";
import { dayWords } from "./date-words.ts";
import { changeMemberRole, fetchMembers, sendInvitation, type MembersResult } from "./members.ts";
import { personName, useClerkUsers, type ClerkUser } from "./person-name.ts";
import { ROLE_WORDS } from "./roles.ts";
import { CallRefused, TeamRefused, useWardenCall } from "./warden-call.tsx";

/** One row's change in flight (the Role chosen) or the message its last change left. */
type RowState = { pending?: Role; message?: string };

const MESSAGES = {
  "not-admin": "Only an Admin can change Roles.",
  "last-admin": "A Team needs at least one Admin.",
  "clerk-unreachable": "Clerk couldn't be reached, so nothing changed. Try again.",
  "not-answering": NOT_ANSWERING,
} as const;

/** The invitation form's refusals, in its own words: nothing was sent, rather than nothing changed. */
const INVITATION_MESSAGES = {
  "not-admin": "Only an Admin invites people.",
  "team-not-opened": TEAM_NOT_OPENED,
  "clerk-unreachable": "Clerk couldn't be reached, so no invitation was sent. Try again.",
  "not-answering": NOT_ANSWERING,
} as const;

// A 400 with no words of the server's own.
const REFUSED = "Warden refused this invitation.";

// Said above the list, not in the row: the list is asked for again, and the person's row goes with it.
const LEFT_THE_TEAM = "This person is no longer in the Team.";

export function PeoplePage({ getToken, me, onSessionEnded, refreshMe }: PageProps) {
  const clerkUsers = useClerkUsers();
  const listMembers = useCallback(() => fetchMembers(getToken), [getToken]);
  const list = useWardenCall<MembersResult>(listMembers, onSessionEnded);
  const [rows, setRows] = useState<Record<string, RowState>>({});
  const [notice, setNotice] = useState<string | null>(null);

  const setRow = (userId: string, state: RowState) =>
    setRows((all) => ({ ...all, [userId]: state }));

  async function change(userId: string, role: Role) {
    // A Role the person already has is sent too: the server still asks Clerk, and its answer is shown.
    setRow(userId, { pending: role });
    setNotice(null);
    const result = await changeMemberRole(getToken, userId, role);
    switch (result.kind) {
      case "changed":
        setRow(userId, {});
        list.setResult((old) =>
          old !== "loading" && old.kind === "members"
            ? {
                ...old,
                // The answer carries no `left`, so the row keeps its own.
                members: old.members.map((m) =>
                  m.userId === userId ? { ...m, ...result.member } : m,
                ),
              }
            : old,
        );
        // A person marked left is the Team's kept Admin, whom the server drops once someone else is Admin: ask again.
        if (members?.some((m) => m.left)) list.refresh();
        if (userId === me.userId) refreshMe();
        return;
      case "session-ended":
        setRow(userId, {});
        onSessionEnded();
        return;
      case "no-such-member":
        setRow(userId, {});
        setNotice(LEFT_THE_TEAM);
        list.refresh();
        return;
      case "too-many-attempts":
        setRow(userId, { message: tryAgainIn(result.retryAfter) });
        return;
      case "not-admin":
        setRow(userId, { message: MESSAGES["not-admin"] });
        refreshMe();
        return;
      default:
        setRow(userId, { message: MESSAGES[result.kind] });
    }
  }

  const members =
    list.result !== "loading" && list.result.kind === "members" ? list.result.members : null;

  return (
    <>
      <h1>People</h1>
      {me.role === "admin" && (
        <InvitationForm
          getToken={getToken}
          onSessionEnded={onSessionEnded}
          refreshMe={refreshMe}
          setNotice={setNotice}
        />
      )}
      {notice !== null && (
        <p className="notice" role="alert">
          {notice}
        </p>
      )}
      {list.result === "loading" && <p className="muted">Loading the Team's people…</p>}
      {list.result !== "loading" && <CallRefused result={list.result} onRetry={list.retry} />}
      {list.result !== "loading" && <TeamRefused result={list.result} />}
      {members?.length === 0 && <p className="muted">No one in this Team has opened Warden yet.</p>}
      {members !== null && members.length > 0 && (
        <table className={me.role === "admin" ? "people with-picker" : "people"}>
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Role</th>
              <th scope="col" className="joined">
                Joined
              </th>
            </tr>
          </thead>
          <tbody>
            {members.map((member) => (
              <PersonRow
                key={member.userId}
                member={member}
                clerkUser={clerkUsers.get(member.userId)}
                state={rows[member.userId] ?? {}}
                picker={me.role === "admin"}
                onChange={(role) => void change(member.userId, role)}
              />
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

/** What the invitation form's last Send left: who was invited, or why no invitation was sent. */
type InvitationLine = { kind: "sent" | "refused"; words: string };

/** What the invitation form holds before Send. */
type InvitationFields = { email: string; role: Role };

const EMPTY_FIELDS: InvitationFields = { email: "", role: "member" };

/**
 * An Admin invites someone into the Team with a Role (spec #561, story 1). The browser's own email check runs first
 * (no `noValidate`), so a malformed address is never sent. A 403 is said in the page's notice, not the form's line:
 * the Role asked for again can be Lead, and the form goes with it.
 */
function InvitationForm(
  props: Pick<PageProps, "getToken" | "onSessionEnded" | "refreshMe"> & {
    setNotice: (notice: string | null) => void;
  },
) {
  const [fields, setFields] = useState(EMPTY_FIELDS);
  const [busy, setBusy] = useState(false);
  const [line, setLine] = useState<InvitationLine | null>(null);
  // State lags a render behind a quick second press; the ref doesn't, so that press sends nothing.
  const sending = useRef(false);

  async function send(event: FormEvent) {
    event.preventDefault();
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setLine(null);
    props.setNotice(null);
    const address = fields.email.trim();
    const result = await sendInvitation(props.getToken, {
      emailAddress: address,
      role: fields.role,
    });
    sending.current = false;
    setBusy(false);
    switch (result.kind) {
      case "invited":
        // An address typed while the call ran is the next one to send: only the one sent is cleared.
        setFields((now) => (now.email.trim() === address ? EMPTY_FIELDS : now));
        setLine({ kind: "sent", words: `Invitation sent to ${result.invitation.emailAddress}.` });
        return;
      case "session-ended":
        props.onSessionEnded();
        return;
      case "too-many-attempts":
        setLine({ kind: "refused", words: tryAgainIn(result.retryAfter, "invitations") });
        return;
      case "refused":
        setLine({
          kind: "refused",
          words: result.error === null ? REFUSED : sentence(result.error),
        });
        return;
      case "already":
        setLine({ kind: "refused", words: `${address} is already invited or in the Team.` });
        return;
      case "not-admin":
        props.setNotice(INVITATION_MESSAGES["not-admin"]);
        props.refreshMe();
        return;
      default:
        setLine({ kind: "refused", words: INVITATION_MESSAGES[result.kind] });
    }
  }

  return (
    <div className="invitation">
      <form className="invitation-form" aria-label="Invite someone" onSubmit={(e) => void send(e)}>
        <label className="field invitation-email">
          <span className="field-label">Email address</span>
          <input
            type="email"
            required
            autoComplete="off"
            value={fields.email}
            onChange={(event) => {
              const email = event.target.value;
              setFields((now) => ({ ...now, email }));
              // A refusal was about the address as it was sent; once it's edited, it no longer holds.
              setLine((now) => (now?.kind === "refused" ? null : now));
            }}
          />
        </label>
        <label className="field">
          <span className="field-label">Role</span>
          <select
            value={fields.role}
            onChange={(event) => {
              const role = Role.parse(event.target.value);
              setFields((now) => ({ ...now, role }));
            }}
          >
            {Role.options.map((option) => (
              <option key={option} value={option}>
                {ROLE_WORDS[option]}
              </option>
            ))}
          </select>
        </label>
        <div className="form-actions">
          {/* Busy, not disabled: a disabled button drops focus, and a screen reader loses its place. */}
          <button
            type="submit"
            className="primary"
            aria-busy={busy || undefined}
            aria-disabled={busy || undefined}
          >
            Send
          </button>
        </div>
      </form>
      {/* In the page from the start, empty until a Send answers: a live region a screen reader already knows reads
          out its words when they change, where one mounted with its words may say nothing. */}
      <p
        className="row-message invitation-line"
        role={line?.kind === "refused" ? "alert" : "status"}
      >
        {line?.words}
      </p>
    </div>
  );
}

function PersonRow(props: {
  member: TeamMember;
  clerkUser: ClerkUser | undefined;
  state: RowState;
  picker: boolean;
  onChange: (role: Role) => void;
}) {
  const { member, clerkUser, state } = props;
  const name = personName(member.userId, clerkUser);
  const busy = state.pending !== undefined;

  return (
    <tr>
      {/* A user id (no Clerk membership found) shows as code. The kept last Admin who left the Clerk Organization is
          marked beside their name, until another Admin is made (story 4). */}
      <td>
        {name === member.userId ? <code>{name}</code> : name}
        {member.left && <span className="muted"> left the Team</span>}
      </td>
      <td className="role-cell">
        {props.picker ? (
          <select
            className="role-picker"
            aria-label={`Role for ${name}`}
            value={state.pending ?? member.role}
            disabled={busy}
            aria-busy={busy}
            onChange={(event) => props.onChange(Role.parse(event.target.value))}
          >
            {Role.options.map((role) => (
              <option key={role} value={role}>
                {ROLE_WORDS[role]}
              </option>
            ))}
          </select>
        ) : (
          ROLE_WORDS[member.role]
        )}
        {state.message !== undefined && (
          <p className="row-message" role="alert">
            {state.message}
          </p>
        )}
      </td>
      <td className="joined">
        <time dateTime={member.joinedAt}>{dayWords(member.joinedAt)}</time>
      </td>
    </tr>
  );
}
