// The People page: everyone in the Team who has opened Warden, with their Role. An Admin gives Roles and invites
// people here.
import { Role, type TeamMember } from "@warden/contracts";
import { useCallback, useRef, useState, type FormEvent } from "react";
import { NOT_ANSWERING, sentence, tryAgainIn } from "./api.ts";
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
                members: old.members.map((m) => (m.userId === userId ? result.member : m)),
              }
            : old,
        );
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
      default:
        setRow(userId, { message: MESSAGES[result.kind] });
        if (result.kind === "not-admin") refreshMe();
    }
  }

  const members =
    list.result !== "loading" && list.result.kind === "members" ? list.result.members : null;

  return (
    <>
      <h1>People</h1>
      {me.role === "admin" && (
        <InviteForm getToken={getToken} onSessionEnded={onSessionEnded} refreshMe={refreshMe} />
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

/** What the invite form's last Send left: who was invited, or why no invitation was sent. */
type InviteLine = { kind: "sent"; words: string } | { kind: "refused"; words: string };

/**
 * An Admin invites someone into the Team with a Role (spec #561, story 1). The browser's own email check runs first
 * (no `noValidate`), so a malformed address is never sent.
 */
function InviteForm(props: Pick<PageProps, "getToken" | "onSessionEnded" | "refreshMe">) {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("member");
  const [busy, setBusy] = useState(false);
  const [line, setLine] = useState<InviteLine | null>(null);
  // State lags a render behind a quick second press; the ref doesn't, so that press sends nothing.
  const sending = useRef(false);

  async function send(event: FormEvent) {
    event.preventDefault();
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setLine(null);
    const sent = email.trim();
    const result = await sendInvitation(props.getToken, { emailAddress: sent, role });
    sending.current = false;
    setBusy(false);
    switch (result.kind) {
      case "invited":
        setEmail("");
        setRole("member");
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
        setLine({ kind: "refused", words: `${sent} is already invited or in the Team.` });
        return;
      case "not-admin":
        setLine({ kind: "refused", words: INVITE_MESSAGES["not-admin"] });
        props.refreshMe();
        return;
      default:
        setLine({ kind: "refused", words: INVITE_MESSAGES[result.kind] });
    }
  }

  return (
    <div className="invite">
      <form className="invite-form" aria-label="Invite someone" onSubmit={(e) => void send(e)}>
        <label className="field invite-email">
          <span className="field-label">Email address</span>
          <input
            type="email"
            required
            autoComplete="off"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
        </label>
        <label className="field">
          <span className="field-label">Role</span>
          <select value={role} onChange={(event) => setRole(Role.parse(event.target.value))}>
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
      {line?.kind === "sent" && (
        <p className="row-message invite-line" role="status">
          {line.words}
        </p>
      )}
      {line?.kind === "refused" && (
        <p className="row-message invite-line" role="alert">
          {line.words}
        </p>
      )}
    </div>
  );
}

// A 400 with no words of the server's own.
const REFUSED = "Warden refused this invitation.";

const INVITE_MESSAGES = {
  "not-admin": "Only an Admin invites people.",
  "clerk-unreachable": "Clerk couldn't be reached, so no invitation was sent. Try again.",
  "not-answering": NOT_ANSWERING,
} as const;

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
      {/* A user id (no Clerk membership found) shows as code. */}
      <td>{name === member.userId ? <code>{name}</code> : name}</td>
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
