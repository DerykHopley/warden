// The People page: everyone in the Team who has opened Warden, with their Role. An Admin gives Roles, invites people
// and revokes the invitations not accepted yet here. Each write is sent only once /api/me confirms the Team the page
// was opened in, with the token that answer was asked with (#603).
import { Role, type PendingInvitation, type TeamMember } from "@warden/contracts";
import { useCallback, useRef, useState, type FormEvent } from "react";
import { CHOOSE_A_TEAM, NOT_ANSWERING, sentence, TEAM_NOT_OPENED, tryAgainIn } from "./api.ts";
import type { PageProps } from "./App.tsx";
import { dayWords } from "./date-words.ts";
import {
  changeMemberRoleInTeam,
  fetchInvitations,
  fetchMembers,
  revokeInvitationInTeam,
  sendInvitationInTeam,
  type InvitationsResult,
  type MembersResult,
} from "./members.ts";
import { personName, useClerkUsers, type ClerkUser } from "./person-name.ts";
import { ROLE_WORDS } from "./roles.ts";
import { CallRefused, TeamRefused, useWardenCall } from "./warden-call.tsx";

/** One row's change in flight (the Role chosen) or the message its last change left. */
type RowState = { pending?: Role; message?: string };

const MESSAGES = {
  "not-admin": "Only an Admin can change Roles.",
  "last-admin": "A Team needs at least one Admin.",
  "team-not-opened": TEAM_NOT_OPENED,
  "clerk-unreachable": "Clerk couldn't be reached, so nothing changed. Try again.",
  "not-answering": NOT_ANSWERING,
} as const;

/** The invitation form's refusals, in its own words: nothing was sent, rather than nothing changed. */
const INVITATION_MESSAGES = {
  "not-admin": "Only an Admin invites people.",
  // Clerk no longer lists the person in the Team, so the server treats them as having left: not a Role matter.
  "no-team": CHOOSE_A_TEAM,
  "team-not-opened": TEAM_NOT_OPENED,
  "clerk-unreachable": "Clerk couldn't be reached, so no invitation was sent. Try again.",
  "not-answering": NOT_ANSWERING,
} as const;

/** A revoke's refusals said in its row. */
const REVOKE_MESSAGES = {
  "no-such-invitation": "This invitation was already accepted, revoked or has expired.",
  "team-not-opened": TEAM_NOT_OPENED,
  "clerk-unreachable": "Clerk couldn't be reached, so the invitation wasn't revoked. Try again.",
  "not-answering": NOT_ANSWERING,
} as const;

// Said in the page notice: the header asks for the Role again, and the section goes when it's no longer Admin.
const NOT_ADMIN_REVOKES = "Only an Admin revokes invitations.";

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
    const result = await changeMemberRoleInTeam(getToken, me.team, userId, role);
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
      case "too-many-sign-ins":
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
        <Invitations
          getToken={getToken}
          team={me.team}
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
        <table
          className={me.role === "admin" ? "people with-picker" : "people"}
          aria-label="The Team's people"
        >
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

type InvitationsProps = Pick<PageProps, "getToken" | "onSessionEnded" | "refreshMe"> & {
  /** The Team the page was opened in: each write is sent only once /api/me confirms it. */
  team: string | null;
  setNotice: (notice: string | null) => void;
};

/**
 * An Admin's invitations: the form, then the ones not accepted yet (spec #561, stories 1 and 2). Only an Admin's page
 * renders this, so a Lead's or a Member's never asks for the list. A sent invitation reads the list again.
 */
function Invitations(props: InvitationsProps) {
  const { getToken, onSessionEnded } = props;
  const listInvitations = useCallback(() => fetchInvitations(getToken), [getToken]);
  const list = useWardenCall<InvitationsResult>(listInvitations, onSessionEnded);
  return (
    <>
      <InvitationForm {...props} onInvited={list.refresh} />
      <PendingInvitations {...props} list={list} />
    </>
  );
}

/** One invitation's revoke in flight, or the line its last revoke left. */
type InvitationRowState = { busy?: boolean; message?: string };

/**
 * "Invited, not joined yet": each pending invitation with its Role, the day it was sent and Revoke. Nothing shows while
 * the list loads, or when there are none. An invitation Clerk no longer holds (a 404) keeps its row, without Revoke,
 * so its line can be read after the list is read again without it.
 */
function PendingInvitations(
  props: InvitationsProps & { list: ReturnType<typeof useWardenCall<InvitationsResult>> },
) {
  const { list } = props;
  const [rows, setRows] = useState<Record<string, InvitationRowState>>({});
  const [gone, setGone] = useState<PendingInvitation[]>([]);
  // State lags a render behind a quick second press; the ref doesn't, so that press sends nothing.
  const revoking = useRef(new Set<string>());

  const setRow = (id: string, state: InvitationRowState) =>
    setRows((all) => ({ ...all, [id]: state }));

  async function revoke(invitation: PendingInvitation) {
    const { id } = invitation;
    if (revoking.current.has(id)) return;
    revoking.current.add(id);
    setRow(id, { busy: true });
    props.setNotice(null);
    const result = await revokeInvitationInTeam(props.getToken, props.team, id);
    revoking.current.delete(id);
    switch (result.kind) {
      case "revoked":
        setRow(id, {});
        list.setResult((old) =>
          old !== "loading" && old.kind === "invitations"
            ? { ...old, invitations: old.invitations.filter((i) => i.id !== id) }
            : old,
        );
        return;
      case "session-ended":
        setRow(id, {});
        props.onSessionEnded();
        return;
      case "not-admin":
        setRow(id, {});
        props.setNotice(NOT_ADMIN_REVOKES);
        props.refreshMe();
        return;
      case "no-such-invitation":
        setRow(id, { message: REVOKE_MESSAGES["no-such-invitation"] });
        setGone((all) => [...all.filter((i) => i.id !== id), invitation]);
        list.refresh();
        return;
      case "too-many-attempts":
      case "too-many-sign-ins":
        setRow(id, { message: tryAgainIn(result.retryAfter) });
        return;
      default:
        setRow(id, { message: REVOKE_MESSAGES[result.kind] });
    }
  }

  if (list.result === "loading") return null;
  if (list.result.kind === "clerk-unreachable") {
    return (
      <>
        <p className="notice" role="alert">
          Clerk couldn't be reached, so the invitations weren't listed.
        </p>
        <button type="button" className="primary" onClick={list.retry}>
          Retry
        </button>
      </>
    );
  }
  if (list.result.kind !== "invitations") {
    return <CallRefused result={list.result} onRetry={list.retry} />;
  }
  const listed = list.result.invitations;
  const shown = [...listed, ...gone.filter((g) => !listed.some((i) => i.id === g.id))];
  if (shown.length === 0) return null;

  return (
    <section className="pending-invitations" aria-labelledby="pending-invitations-heading">
      <h2 id="pending-invitations-heading">Invited, not joined yet</h2>
      <table className="people" aria-labelledby="pending-invitations-heading">
        <thead>
          <tr>
            <th scope="col">Email</th>
            <th scope="col">Role</th>
            <th scope="col" className="joined">
              Sent
            </th>
            <th scope="col" aria-label="Revoke" />
          </tr>
        </thead>
        <tbody>
          {shown.map((invitation) => (
            <InvitationRow
              key={invitation.id}
              invitation={invitation}
              state={rows[invitation.id] ?? {}}
              revocable={listed.some((i) => i.id === invitation.id)}
              onRevoke={() => void revoke(invitation)}
            />
          ))}
        </tbody>
      </table>
    </section>
  );
}

function InvitationRow(props: {
  invitation: PendingInvitation;
  state: InvitationRowState;
  /** False once Clerk no longer lists it: nothing is left to revoke. */
  revocable: boolean;
  onRevoke: () => void;
}) {
  const { invitation, state } = props;
  return (
    <tr>
      <td>{invitation.emailAddress}</td>
      <td>{ROLE_WORDS[invitation.role]}</td>
      <td className="joined">
        <time dateTime={invitation.invitedAt}>{dayWords(invitation.invitedAt)}</time>
      </td>
      <td className="revoke-cell">
        {props.revocable && (
          // Busy, not disabled: a disabled button drops focus, and a screen reader loses its place.
          <button
            type="button"
            className="secondary"
            aria-label={`Revoke the invitation to ${invitation.emailAddress}`}
            aria-busy={state.busy || undefined}
            aria-disabled={state.busy || undefined}
            onClick={props.onRevoke}
          >
            Revoke
          </button>
        )}
        {state.message !== undefined && (
          <p className="row-message" role="alert">
            {state.message}
          </p>
        )}
      </td>
    </tr>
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
function InvitationForm(props: InvitationsProps & { onInvited: () => void }) {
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
    const result = await sendInvitationInTeam(props.getToken, props.team, {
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
        props.onInvited();
        return;
      case "session-ended":
        props.onSessionEnded();
        return;
      case "too-many-attempts":
        setLine({ kind: "refused", words: tryAgainIn(result.retryAfter, "invitations") });
        return;
      case "too-many-sign-ins":
        // The Team check's 429: /api/me counts sign-in attempts, not invitations.
        setLine({ kind: "refused", words: tryAgainIn(result.retryAfter) });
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
