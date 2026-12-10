// The People page: everyone in the Team who has opened Warden, with their Role, and under them the people in the Clerk
// Organization who haven't yet (#634). Between them, a Lead or an Admin sees the Team's Devices (`DevicesSection`,
// #896). An Admin gives Roles and Laptop profiles, invites people (with a Laptop profile),
// revokes the invitations not accepted yet and clears a person's laptop link here. Each read and write is sent only
// once /api/me confirms the Team the page was opened in, with the token that answer was asked with (#603, #599).
import {
  Role,
  type LaptopProfile,
  type LinkedPerson,
  type PendingClaim,
  type PendingInvitation,
  type TeamMember,
} from "@warden/contracts";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type FormEvent,
  type RefObject,
  type SetStateAction,
} from "react";
import { CHOOSE_A_TEAM, NOT_ANSWERING, sentence, TEAM_NOT_OPENED } from "./api.ts";
import type { PageProps } from "./App.tsx";
import { dayWords } from "./date-words.ts";
import { DevicesSection } from "./DevicesSection.tsx";
import { onEscape } from "./form-focus.ts";
import { fetchLaptopProfilesInTeam, type LaptopProfilesResult } from "./laptop-profiles.ts";
import {
  changeMemberLaptopProfileInTeam,
  changeMemberRoleInTeam,
  clearPseudonymLinkInTeam,
  confirmPseudonymClaimInTeam,
  fetchInvitationsInTeam,
  fetchMembersInTeam,
  fetchPseudonymLinksInTeam,
  revokeInvitationInTeam,
  sendInvitationInTeam,
  type InvitationsResult,
  type MembersResult,
  type PseudonymLinksResult,
} from "./members.ts";
import { isShared, PersonName, sayShared, useInFlight } from "./people-shared.tsx";
import { personName, useClerkUsers, type ClerkUser } from "./person-name.ts";
import { ROLE_WORDS } from "./roles.ts";
import {
  CallRefused,
  TeamRefused,
  useLastAnswer,
  useRefToFirstShown,
  useRetryFocus,
  useWardenCall,
  type RetryFocus,
} from "./warden-call.tsx";

/** One row's change in flight (the Role chosen) or the message its last change left. */
type RowState = { pending?: Role; message?: string };

/** A Role as the Role confirm's question says it: "Make <name> an Admin?" (#1537). */
const A_ROLE: Record<Role, string> = { admin: "an Admin", lead: "a Lead", member: "a Member" };

/** Whether a pick makes someone an Admin or stops them being one: it asks first; a Lead or Member change doesn't. */
const asksFirst = (from: Role, to: Role) => from !== to && (from === "admin" || to === "admin");

const MESSAGES = {
  "not-admin": "Only an Admin can change Roles.",
  // As the invitation form's: Clerk no longer lists the person in the Team, so it isn't a Role matter.
  "no-team": CHOOSE_A_TEAM,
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
  // As the form's: Clerk no longer lists the person in the Team.
  "no-team": CHOOSE_A_TEAM,
  "team-not-opened": TEAM_NOT_OPENED,
  "clerk-unreachable": "Clerk couldn't be reached, so the invitation wasn't revoked. Try again.",
  "not-answering": NOT_ANSWERING,
} as const;

// Said in the page notice: the header asks for the Role again, and the section goes when it's no longer Admin.
const NOT_ADMIN_REVOKES = "Only an Admin revokes invitations.";
const NOT_ADMIN_LISTS = "Only an Admin sees invitations.";

// The list's own refusal worth a Retry.
const CLERK_DIDNT_LIST = "Clerk couldn't be reached, so the invitations weren't listed.";

// A 400 with no words of the server's own.
const REFUSED = "Warden refused this invitation.";

// Said above the list, not in the row: the list is asked for again, and the person's row goes with it.
const LEFT_THE_TEAM = "This person is no longer in the Team.";

/** A laptop link clear's refusals said under its Clear link (story 9). */
const CLEAR_MESSAGES = {
  "no-link": "This person has no laptop link any more.",
  // As the Role change's: Clerk no longer lists the person asking in the Team.
  "no-team": CHOOSE_A_TEAM,
  "team-not-opened": TEAM_NOT_OPENED,
  "clerk-unreachable": "Clerk couldn't be reached, so the link wasn't cleared. Try again.",
  "not-answering": NOT_ANSWERING,
} as const;

// Said in the page notice: the header asks for the Role again, and the markers go when it's no longer Admin.
const NOT_ADMIN_CLEARS = "Only an Admin clears laptop links.";
const NOT_ADMIN_LINKS = "Only an Admin sees laptop links.";
const NOT_ADMIN_CONFIRMS = "Only an Admin confirms laptop links.";

/** A pending claim's confirm refusals said under its Confirm link (story 7), in Clear link's words where they share one. */
const CONFIRM_MESSAGES = {
  "no-claim": "This person has no laptop link waiting any more.",
  "name-taken":
    "Someone else in the Team has just linked that user name, so the claim stays pending.",
  "no-team": CHOOSE_A_TEAM,
  "team-not-opened": TEAM_NOT_OPENED,
  "clerk-unreachable": "Clerk couldn't be reached, so the claim wasn't confirmed. Try again.",
  "not-answering": NOT_ANSWERING,
} as const;

/** The links read's own refusals worth a Retry, said above the table, which still shows. */
const LINKS_RETRYABLE = {
  "not-answering": "Couldn't load the laptop links.",
  "clerk-unreachable": "Clerk couldn't be reached, so the laptop links weren't listed.",
};

/** A profile no longer in the Team, said under the row's select or in the invitation form's line (#818). */
const PROFILE_GONE = "This Laptop profile is no longer in your Team.";

// Said in the page notice: the header asks for the Role again, and the profile controls go when it's no longer Admin.
const NOT_ADMIN_GIVES = "Only an Admin gives Laptop profiles.";
const NOT_ADMIN_PROFILES = "Only an Admin sees Laptop profiles.";

/** The profiles read's own refusal worth a Retry, said above the table, which still shows without profile controls. */
const PROFILES_RETRYABLE = { "not-answering": "Couldn't load the Laptop profiles." };

/** The profiles read's answers that say nothing above the table: the profiles, a session that ended, or not an Admin. */
const PROFILES_QUIET: ReadonlySet<string> = new Set<LaptopProfilesResult["kind"]>([
  "profiles",
  "session-ended",
  "not-admin",
]);

/** A Lead's or a Member's page never asks for the Laptop profiles: it shows none. */
const NO_PROFILES: LaptopProfilesResult = {
  kind: "profiles",
  profiles: [],
  assignments: [],
  standingAcceptances: [],
};

/** The select's value for no Laptop profile; any other value is a profile's id. */
const NO_PROFILE = "";

/** `id` when `profiles` lists it, else `NO_PROFILE`: a profile the list no longer holds shows, and is sent, as none. */
const listedOr = (profiles: LaptopProfile[], id: string) =>
  profiles.some((p) => p.id === id) ? id : NO_PROFILE;

/**
 * The refusals both Admin reads above the table (the links and the profiles) say in the same words, with no Retry: when
 * both reads get the same one, its line shows once, under the links read's.
 */
const SAID_ONCE: ReadonlySet<string> = new Set<LaptopProfilesResult["kind"]>([
  "too-many-attempts",
  "no-team",
  "team-not-opened",
]);

/** One person's Laptop profile change in flight (the select's value picked), or the line its last change left. */
type ProfileRowState = { pending?: string; message?: string };

/** A read of the people again after a write that gets no answer, said above the table it keeps (#647). */
const PEOPLE_RETRYABLE = { "not-answering": "Couldn't refresh the Team's people." };

/** The people read's answer that lists them. */
type MembersAnswer = Extract<MembersResult, { kind: "members" }>;

/** The links read's answers that say nothing above the table: the links, a session that ended, or not an Admin. */
const LINKS_QUIET: ReadonlySet<string> = new Set<PseudonymLinksResult["kind"]>([
  "links",
  "session-ended",
  "not-admin",
]);

/** A Lead's or a Member's page never asks for the links: it holds none. */
const NO_LINKS: PseudonymLinksResult = { kind: "links", links: [], claims: [] };

/** A links read's answer, with the number of the ask it answers: a clear tells a read asked after it by this. */
type LinksAnswer = PseudonymLinksResult & { ask: number };

/** The links reads asked so far, on any People page: only ever rises, so a later ask has a higher number. */
let linksAsked = 0;

/**
 * One person's link clear in flight, or the line its last clear left. A 404's line (`noLink`) shows while the links
 * don't list the person; any other, while they do, under Clear link.
 */
type LinkRowState = { busy?: boolean; message?: string; noLink?: boolean };

/**
 * One person's claim confirm in flight, or the line its last confirm left. A 404's line (`noClaim`) shows while the
 * links list no claim of theirs; any other, while they do, under Confirm link.
 */
type ClaimRowState = { busy?: boolean; message?: string; noClaim?: boolean };

/**
 * The Team's people from Warden, and their names from Clerk. Each read of the people again (`refresh` or `retry`)
 * reads their names again too, so someone who joined since shows by name (#648).
 */
function usePeopleWithNames(
  getToken: PageProps["getToken"],
  team: PageProps["me"]["team"],
  onSessionEnded: () => void,
) {
  const names = useClerkUsers();
  const listMembers = useCallback(() => fetchMembersInTeam(getToken, team), [getToken, team]);
  const call = useWardenCall<MembersResult>(listMembers, onSessionEnded);
  const withNames = (read: () => void) => () => {
    names.readAgain();
    read();
  };
  return {
    clerkUsers: names.byId,
    listMembers,
    list: { ...call, refresh: withNames(call.refresh), retry: withNames(call.retry) },
  };
}

export function PeoplePage({ getToken, me, onSessionEnded, refreshMe }: PageProps) {
  const { clerkUsers, listMembers, list } = usePeopleWithNames(getToken, me.team, onSessionEnded);
  // The people on screen: the last list read, kept when a read again after a write is refused, so the table stays
  // under the refusal (#647). A read from scratch (the first, a new Team's, or Retry with no list) shows loading.
  const people = useLastAnswer(list, "members");
  const [rows, setRows] = useState<Record<string, RowState>>({});
  const [notice, setNotice] = useState<string | null>(null);
  // Only an Admin's page asks who has linked a laptop (story 9); the read runs again when the Role changes. Each read is
  // numbered as it's asked, and its answer carries the number.
  const listLinks = useCallback(async (): Promise<LinksAnswer> => {
    const ask = ++linksAsked;
    const answer =
      me.role === "admin" ? await fetchPseudonymLinksInTeam(getToken, me.team) : NO_LINKS;
    return { ...answer, ask };
  }, [getToken, me.team, me.role]);
  const links = useWardenCall<LinksAnswer>(listLinks, onSessionEnded);
  const [linkRows, setLinkRows] = useState<Record<string, LinkRowState>>({});
  const [claimRows, setClaimRows] = useState<Record<string, ClaimRowState>>({});
  // Each person whose link was cleared here, with the last read asked when the clear answered: an answer to that read
  // or one before it leaves them out, as Clerk may have answered it before the clear and still list them. A read asked
  // after shows what it lists, as they may have linked again since (a Guard Local login).
  const [cleared, setCleared] = useState<ReadonlyMap<string, number>>(() => new Map());
  // The links answer the claims' lines were last checked against.
  const [claimsCheckedIn, setClaimsCheckedIn] = useState<LinksAnswer | null>(null);
  // The rows' lines and the cleared people belong to the Team and Role the links were read for: a new read starts clean.
  const [linksReadBy, setLinksReadBy] = useState(() => listLinks);
  if (linksReadBy !== listLinks) {
    setLinksReadBy(() => listLinks);
    setLinkRows({});
    setClaimRows({});
    setCleared(new Map());
  }
  // Only an Admin's page asks for the Team's Laptop profiles and who has each (story 2, #818), as it asks for the links.
  const listProfiles = useCallback(
    () =>
      me.role === "admin"
        ? fetchLaptopProfilesInTeam(getToken, me.team)
        : Promise.resolve(NO_PROFILES),
    [getToken, me.team, me.role],
  );
  const profiles = useWardenCall<LaptopProfilesResult>(listProfiles, onSessionEnded);
  // The last list read, kept when a read again (after a profile was found gone) is refused, so a profile chosen in the
  // invitation form is still the one sent, as the people are kept under a refused read of them again (#647).
  const profilesKept = useLastAnswer(profiles, "profiles");
  const [profileRows, setProfileRows] = useState<Record<string, ProfileRowState>>({});
  // Each person's profile as a pick here left it, laid over every profiles answer: a read asked before the pick (a row's
  // gone profile reads them again) can answer after it, and would put the person's old profile back.
  const [given, setGiven] = useState<ReadonlyMap<string, string>>(() => new Map());
  // The rows' profile lines and picks belong to the Team and Role the profiles were read for: a new read starts clean.
  const [profilesReadBy, setProfilesReadBy] = useState(() => listProfiles);
  if (profilesReadBy !== listProfiles) {
    setProfilesReadBy(() => listProfiles);
    setProfileRows({});
    setGiven(new Map());
  }
  const giving = useInFlight();
  // A second press sends nothing while its call runs. A busy Role picker is `aria-disabled`, not `disabled`, so focus
  // stays on it (a browser drops it from a disabled one to <body>, #689), and `changing` drops the pick.
  const clearing = useInFlight();
  const confirming = useInFlight();
  const changing = useInFlight();
  // The people's Retry (above the kept table, or where a list never loaded, #747) and the links': each keeps its line
  // while it asks, and once an answer takes the line's place, focus goes to the table rather than <body> (#714), or for
  // the people, to the line saying no one is in it.
  const tableRef = useRef<HTMLTableElement>(null);
  const noOneRef = useRef<HTMLParagraphElement>(null);
  const peopleShown = useRefToFirstShown(tableRef, noOneRef);
  const peopleRetry = useRetryFocus(listMembers, list.result, list.refresh, peopleShown);
  const linksRetry = useRetryFocus(listLinks, links.result, links.refresh, tableRef);
  const profilesRetry = useRetryFocus(listProfiles, profiles.result, profiles.refresh, tableRef);
  // The Devices' Retry that finds none leaves focus on the people's table or their no-one line, else (the people never
  // read) on the page's heading, which is always shown.
  const headingRef = useRef<HTMLHeadingElement>(null);
  const pageShown = useRefToFirstShown(peopleShown, headingRef);

  // A demoted Admin's links read is refused as the invitations read is: the Role is asked for again, so the markers go
  // with it, and the page notice says why until a write says something else. The profiles read likewise.
  useEffect(() => {
    if (links.result !== "loading" && links.result.kind === "not-admin") refreshMe();
  }, [links.result, refreshMe]);
  useEffect(() => {
    if (profiles.result !== "loading" && profiles.result.kind === "not-admin") refreshMe();
  }, [profiles.result, refreshMe]);

  const setRow = (userId: string, state: RowState) =>
    setRows((all) => ({ ...all, [userId]: state }));
  const setLinkRow = (userId: string, state: LinkRowState) =>
    setLinkRows((all) => ({ ...all, [userId]: state }));
  const setClaimRow = (userId: string, state: ClaimRowState) =>
    setClaimRows((all) => ({ ...all, [userId]: state }));
  const setProfileRow = (userId: string, state: ProfileRowState) =>
    setProfileRows((all) => ({ ...all, [userId]: state }));

  /** Gives the person the profile `picked` (a profile's id), or takes theirs away (`NO_PROFILE`). */
  async function giveProfile(userId: string, picked: string) {
    const result = await giving.run(userId, () => {
      setProfileRow(userId, { pending: picked });
      setNotice(null);
      return changeMemberLaptopProfileInTeam(
        getToken,
        me.team,
        userId,
        picked === NO_PROFILE ? null : picked,
      );
    });
    if (result === undefined) return;
    if (isShared(result)) {
      const words = sayShared(result, { onSessionEnded, refreshMe }, NOT_ADMIN_GIVES);
      // Not an Admin goes in the page notice: the profile controls go once the Role asked for again isn't Admin.
      if (result.kind === "not-admin") setNotice(words);
      setProfileRow(
        userId,
        words === null || result.kind === "not-admin" ? {} : { message: words },
      );
      return;
    }
    switch (result.kind) {
      case "changed":
        setProfileRow(userId, {});
        setGiven((all) => new Map(all).set(userId, picked));
        return;
      case "no-such-member":
        // As a Role change's: the person's row goes once the people are read again.
        setProfileRow(userId, {});
        setNotice(LEFT_THE_TEAM);
        list.refresh();
        return;
      case "no-such-laptop-profile":
        setProfileRow(userId, { message: PROFILE_GONE });
        profiles.refresh();
        return;
      default:
        setProfileRow(userId, { message: MESSAGES[result.kind] });
    }
  }

  async function clearLink(userId: string) {
    const result = await clearing.run(userId, () => {
      setLinkRow(userId, { busy: true });
      setNotice(null);
      return clearPseudonymLinkInTeam(getToken, me.team, userId);
    });
    if (result === undefined) return;
    if (isShared(result)) {
      const words = sayShared(result, { onSessionEnded, refreshMe }, NOT_ADMIN_CLEARS);
      // Not an Admin goes in the page notice: the markers go once the Role asked for again isn't Admin.
      if (result.kind === "not-admin") setNotice(words);
      setLinkRow(userId, words === null || result.kind === "not-admin" ? {} : { message: words });
      return;
    }
    switch (result.kind) {
      case "cleared":
        setLinkRow(userId, {});
        setCleared((all) => new Map(all).set(userId, linksAsked));
        return;
      case "no-link":
        // Someone else cleared it first: its marker goes, and the links are read again (a read asked before is
        // dropped). The person may have linked again since, so they aren't kept out of that read as a clear's are.
        setLinkRow(userId, { message: CLEAR_MESSAGES["no-link"], noLink: true });
        links.setResult((old) =>
          old !== "loading" && old.kind === "links"
            ? { ...old, links: old.links.filter((l) => l.userId !== userId) }
            : old,
        );
        links.refresh();
        return;
      default:
        setLinkRow(userId, { message: CLEAR_MESSAGES[result.kind] });
    }
  }

  /** Confirms the person's pending claim (story 7): it becomes their verified link, and the holder's typed link goes. */
  async function confirmClaim(userId: string) {
    const result = await confirming.run(userId, () => {
      setClaimRow(userId, { busy: true });
      setNotice(null);
      return confirmPseudonymClaimInTeam(getToken, me.team, userId);
    });
    if (result === undefined) return;
    if (isShared(result)) {
      const words = sayShared(result, { onSessionEnded, refreshMe }, NOT_ADMIN_CONFIRMS);
      // Not an Admin goes in the page notice: the claims go once the Role asked for again isn't Admin.
      if (result.kind === "not-admin") setNotice(words);
      setClaimRow(userId, words === null || result.kind === "not-admin" ? {} : { message: words });
      return;
    }
    // The claim goes from the answer on screen at once (and a 404's with it); the read again shows what the confirm
    // left: the person's verified link, and no link for whoever held the user name.
    const withoutClaim = () =>
      links.setResult((old) =>
        old !== "loading" && old.kind === "links"
          ? { ...old, claims: old.claims.filter((c) => c.userId !== userId) }
          : old,
      );
    switch (result.kind) {
      case "confirmed":
        setClaimRow(userId, {});
        // A refused clear's line was about the link the confirm replaced.
        setLinkRow(userId, {});
        withoutClaim();
        // A link cleared here before is the person's no longer: the confirm gave them a new one.
        setCleared((all) => {
          const rest = new Map(all);
          rest.delete(userId);
          return rest;
        });
        links.refresh();
        return;
      case "no-claim":
        setClaimRow(userId, { message: CONFIRM_MESSAGES["no-claim"], noClaim: true });
        withoutClaim();
        links.refresh();
        return;
      case "name-taken":
        // The claim stays, but who holds the user name has changed: the read again names them.
        setClaimRow(userId, { message: CONFIRM_MESSAGES["name-taken"] });
        links.refresh();
        return;
      default:
        setClaimRow(userId, { message: CONFIRM_MESSAGES[result.kind] });
    }
  }

  async function change(userId: string, role: Role) {
    // A Role the person already has is sent too: the server still asks Clerk, and its answer is shown.
    const result = await changing.run(userId, () => {
      setRow(userId, { pending: role });
      setNotice(null);
      return changeMemberRoleInTeam(getToken, me.team, userId, role);
    });
    if (result === undefined) return;
    if (isShared(result)) {
      const words = sayShared(result, { onSessionEnded, refreshMe }, MESSAGES["not-admin"]);
      setRow(userId, words === null ? {} : { message: words });
      return;
    }
    switch (result.kind) {
      case "changed":
        setRow(userId, {});
        {
          const withChange = (answer: MembersAnswer): MembersAnswer => ({
            ...answer,
            // The answer carries no `left`, so the row keeps its own.
            members: answer.members.map((m) =>
              m.userId === userId ? { ...m, ...result.member } : m,
            ),
          });
          // After a refused read again the table shows the kept list, which takes the change too (#647).
          people.setResult((old) =>
            old !== "loading" && old.kind === "members" ? withChange(old) : old,
          );
        }
        // A person marked left is the Team's kept Admin, whom the server drops once someone else is Admin: ask again.
        if (members?.some((m) => m.left)) list.refresh();
        if (userId === me.userId) refreshMe();
        return;
      case "no-such-member":
        setRow(userId, {});
        setNotice(LEFT_THE_TEAM);
        list.refresh();
        return;
      case "last-admin":
        setRow(userId, { message: MESSAGES["last-admin"] });
        // The server drops departed Admins before it refuses, so the list may have changed: ask again.
        list.refresh();
        return;
      default:
        setRow(userId, { message: MESSAGES[result.kind] });
    }
  }

  const shown = people.last;
  const refreshFailed = people.kept;
  const members = shown?.members ?? null;
  const notOpened = shown?.notOpened ?? [];
  const pageNotice =
    notice ??
    (links.result !== "loading" && links.result.kind === "not-admin" ? NOT_ADMIN_LINKS : null) ??
    (profiles.result !== "loading" && profiles.result.kind === "not-admin"
      ? NOT_ADMIN_PROFILES
      : null);
  // The Team's Laptop profiles and who has each, once read (kept under a refused read again), with the picks made here
  // over them; none while the first read is out or was refused, so no profile control shows, and none in a Team with no
  // profiles.
  const profilesRead = profilesKept.last;
  const profileList = profilesRead?.profiles ?? [];
  const profileOf = new Map([
    ...(profilesRead?.assignments ?? []).map((a) => [a.userId, a.laptopProfileId] as const),
    ...given,
  ]);
  const linksRefused =
    links.result !== "loading" && !LINKS_QUIET.has(links.result.kind) ? links.result : null;
  // Not said again when the links read's line already says it.
  const profilesRefused =
    profiles.result !== "loading" &&
    !PROFILES_QUIET.has(profiles.result.kind) &&
    !(SAID_ONCE.has(profiles.result.kind) && linksRefused?.kind === profiles.result.kind)
      ? profiles.result
      : null;
  // The table's people by the address Clerk knows them by, lower-cased: the invitation form's "already in the Team"
  // line drops "once they open Warden" for one of them, who already has a Role.
  const tableAddresses = new Set(
    (members ?? []).flatMap((m) => {
      const identifier = clerkUsers.get(m.userId)?.identifier;
      return identifier ? [identifier.toLowerCase()] : [];
    }),
  );
  // The Team's only Admin, counting a kept last Admin who left, can't be given another Role (the server refuses it as
  // `last_admin`), so their row shows the Role without a picker (#970).
  const admins = (members ?? []).filter((m) => m.role === "admin");
  const onlyAdmin = admins.length === 1 ? admins[0]?.userId : undefined;
  const linksRead =
    links.result !== "loading" && links.result.kind === "links" ? links.result : null;
  // Whether this answer comes from a read asked before the person's link was cleared here answered.
  const clearedBefore = (userId: string) => {
    const at = cleared.get(userId);
    return at !== undefined && linksRead !== null && linksRead.ask <= at;
  };
  const linkOf = new Map(
    (linksRead?.links ?? []).filter((l) => !clearedBefore(l.userId)).map((l) => [l.userId, l]),
  );
  // A claim to the user name of a link cleared here names nobody as holding it.
  const claimOf = new Map(
    (linksRead?.claims ?? []).map((c) => [
      c.userId,
      c.heldBy !== null && clearedBefore(c.heldBy) ? { ...c, heldBy: null } : c,
    ]),
  );
  // A confirm's refusal belongs to the claim it was about: once a links answer lists no claim of the person's, its line
  // goes, so it never shows under a later claim. A 404's line goes once an answer lists a claim of theirs again.
  if (linksRead !== null && linksRead !== claimsCheckedIn) {
    setClaimsCheckedIn(linksRead);
    setClaimRows((all) =>
      Object.fromEntries(
        Object.entries(all).filter(
          ([userId, state]) => state.busy || claimOf.has(userId) !== Boolean(state.noClaim),
        ),
      ),
    );
  }

  return (
    <>
      {/* Focusable but out of the Tab order: the Devices' Retry leaves focus here when nothing else is shown. */}
      <h1 ref={headingRef} tabIndex={-1}>
        People
      </h1>
      {me.role === "admin" && (
        <Invitations
          getToken={getToken}
          team={me.team}
          onSessionEnded={onSessionEnded}
          refreshMe={refreshMe}
          setNotice={setNotice}
          hasRole={(address) => tableAddresses.has(address.toLowerCase())}
          onAlreadyMember={list.refresh}
          profiles={profileList}
          onProfileGone={profiles.refresh}
        />
      )}
      {pageNotice !== null && (
        <p className="notice" role="alert">
          {pageNotice}
        </p>
      )}
      {list.result === "loading" && <p className="muted">Loading the Team's people…</p>}
      {/* Retry asks again with its line (and any kept table) still shown, busy until the answer. */}
      {list.result !== "loading" &&
        (refreshFailed ? (
          // Above the kept table, spaced from it as the links line is (#702).
          <div className="refused-above-table">
            <CallRefused
              result={list.result}
              retry={peopleRetry}
              retryable={PEOPLE_RETRYABLE}
              retryName="Retry loading the Team's people"
            />
            <TeamRefused result={list.result} />
          </div>
        ) : (
          <>
            <CallRefused result={list.result} retry={peopleRetry} />
            <TeamRefused result={list.result} />
          </>
        ))}
      {members?.length === 0 && (
        // Focusable but out of the Tab order: a Retry that found no one leaves focus here (#747).
        <p ref={noOneRef} tabIndex={-1} className="muted people-empty">
          No one in this Team has opened Warden yet.
        </p>
      )}
      {/* Seen and named alike, between "Invited, not joined yet" and "Hasn't opened Warden yet"; the table's own refused
          lines (laptop links, Laptop profiles) sit under it (#1537). */}
      {members !== null && members.length > 0 && (
        <h2 id="in-the-team-heading" className="in-the-team">
          In the Team
        </h2>
      )}
      {/* A refused links read keeps the table: only the markers are missing. */}
      {members !== null && members.length > 0 && linksRefused !== null && (
        <div className="refused-above-table">
          <CallRefused
            result={linksRefused}
            retry={linksRetry}
            retryable={LINKS_RETRYABLE}
            retryName="Retry loading the laptop links"
          />
          <TeamRefused result={linksRefused} />
        </div>
      )}
      {/* A refused profiles read keeps the table too: only the profile controls are missing, or kept from before. */}
      {members !== null && members.length > 0 && profilesRefused !== null && (
        <div className="refused-above-table">
          <CallRefused
            result={profilesRefused}
            retry={profilesRetry}
            retryable={PROFILES_RETRYABLE}
            retryName="Retry loading the Laptop profiles"
          />
          <TeamRefused result={profilesRefused} />
        </div>
      )}
      {members !== null && members.length > 0 && (
        // Focusable but out of the Tab order: a Retry above it that an answer took away leaves focus here (#714).
        <table
          ref={tableRef}
          tabIndex={-1}
          className="people"
          aria-labelledby="in-the-team-heading"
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
                adminPage={me.role === "admin"}
                picker={me.role === "admin" && member.userId !== onlyAdmin}
                onChange={(role) => void change(member.userId, role)}
                link={linkOf.get(member.userId)}
                linkState={linkRows[member.userId] ?? {}}
                onClear={() => void clearLink(member.userId)}
                claim={claimOf.get(member.userId)}
                clerkUsers={clerkUsers}
                claimState={claimRows[member.userId] ?? {}}
                onConfirm={() => void confirmClaim(member.userId)}
                profiles={profileList}
                profileId={profileOf.get(member.userId) ?? NO_PROFILE}
                profileState={profileRows[member.userId] ?? {}}
                onProfileChange={(picked) => void giveProfile(member.userId, picked)}
              />
            ))}
          </tbody>
        </table>
      )}
      {/* A Lead's or an Admin's, under the people table, whatever the people read answered (story 8, #896). A new Role
          starts it afresh: its lines go, and the Devices are read again. */}
      {(me.role === "lead" || me.role === "admin") && (
        <DevicesSection
          key={me.role}
          getToken={getToken}
          team={me.team}
          role={me.role}
          onSessionEnded={onSessionEnded}
          refreshMe={refreshMe}
          setNotice={setNotice}
          clerkUsers={clerkUsers}
          fallbackRef={pageShown}
        />
      )}
      {notOpened.length > 0 && (
        <NotOpenedPeople
          userIds={notOpened.map((person) => person.userId)}
          clerkUsers={clerkUsers}
        />
      )}
    </>
  );
}

/**
 * The people in the Team's Clerk Organization with no Role yet, under the table (#634): joined through Clerk, or
 * invited and not visited since. Named as the table names people; no Role to show or pick until they open Warden.
 */
function NotOpenedPeople(props: { userIds: string[]; clerkUsers: Map<string, ClerkUser> }) {
  return (
    <section className="not-opened">
      <h2 id="not-opened-heading">Hasn't opened Warden yet</h2>
      <ul aria-labelledby="not-opened-heading">
        {props.userIds.map((userId) => (
          <li key={userId}>
            <PersonName userId={userId} clerkUser={props.clerkUsers.get(userId)} />
          </li>
        ))}
      </ul>
    </section>
  );
}

type InvitationsProps = Pick<PageProps, "getToken" | "onSessionEnded" | "refreshMe"> & {
  /** The Team the page was opened in: each write is sent only once /api/me confirms it. */
  team: string | null;
  setNotice: (notice: string | null) => void;
  /** True when the address is a person in the table, who has a Role: matched to Clerk's address, in any case. */
  hasRole: (address: string) => boolean;
  /** Reads the people again: Clerk counts the address in the Team, though the page may not list them yet. */
  onAlreadyMember: () => void;
  /** The Team's Laptop profiles: the form offers one to give the invitee, and offers none in a Team with none. */
  profiles: LaptopProfile[];
  /** Reads the profiles again: the one chosen is no longer in the Team. */
  onProfileGone: () => void;
};

/**
 * An Admin's invitations: the form, then the ones not accepted yet (spec #561, stories 1 and 2). Only an Admin's page
 * renders this, so a Lead's or a Member's never asks for the list. A sent invitation reads the list again.
 */
function Invitations(props: InvitationsProps) {
  const { getToken, team, onSessionEnded, refreshMe, setNotice } = props;
  const listInvitations = useCallback(
    () => fetchInvitationsInTeam(getToken, team),
    [getToken, team],
  );
  const list = useWardenCall<InvitationsResult>(listInvitations, onSessionEnded);
  // Each invitation revoked here, left out of every answer: a read Clerk answered before the revoke still holds it,
  // and its answer can land after. Clerk never gives an id twice, so none of these comes back.
  const [revoked, setRevoked] = useState<ReadonlySet<string>>(() => new Set());
  // Each invitation a revoke found Clerk no longer holds (a 404): its row stays, without Revoke, so its line can be
  // read once the list is read again without it, until the list is read fresh (a Send, or Retry).
  const [gone, setGone] = useState<PendingInvitation[]>([]);
  // The form's line, kept here so a revoke can clear an "Invitation sent to" that names the revoked address (#632).
  const [line, setLine] = useState<InvitationLine | null>(null);

  // A demoted Admin's list is refused as a write is: said in the page notice, and the Role asked for again, so the
  // section goes rather than silently showing nothing.
  useEffect(() => {
    if (list.result !== "loading" && list.result.kind === "not-admin") {
      setNotice(sayShared(list.result, { onSessionEnded, refreshMe }, NOT_ADMIN_LISTS));
    }
  }, [list.result, onSessionEnded, refreshMe, setNotice]);

  const readFresh = (read: () => void) => {
    setGone([]);
    read();
  };
  // Retry keeps its line while it asks, busy; once the list takes its place, focus goes to the list's table, or to the
  // form's address when there's none, rather than <body> (#747).
  const tableRef = useRef<HTMLTableElement>(null);
  const emailRef = useRef<HTMLInputElement>(null);
  const listShown = useRefToFirstShown(tableRef, emailRef);
  const retry = useRetryFocus(
    listInvitations,
    list.result,
    () => readFresh(list.refresh),
    listShown,
  );
  const result =
    list.result !== "loading" && list.result.kind === "invitations"
      ? { ...list.result, invitations: list.result.invitations.filter((i) => !revoked.has(i.id)) }
      : list.result;

  return (
    <>
      <InvitationForm
        {...props}
        line={line}
        setLine={setLine}
        emailRef={emailRef}
        onInvited={() => readFresh(list.refresh)}
      />
      <PendingInvitations
        {...props}
        result={result}
        gone={gone}
        retry={retry}
        tableRef={tableRef}
        removeInvitation={(invitation) => {
          setRevoked((all) => new Set(all).add(invitation.id));
          setLine((now) => (namesAddress(now, invitation.emailAddress) ? null : now));
        }}
        markGone={(invitation) => {
          setGone((all) => [...all.filter((i) => i.id !== invitation.id), invitation]);
          list.refresh();
        }}
      />
    </>
  );
}

/** One invitation's revoke in flight, or the line its last revoke left. */
type InvitationRowState = { busy?: boolean; message?: string };

/**
 * "Invited, not joined yet": each pending invitation with its Role, the day it was sent and Revoke. Nothing shows while
 * the list loads, or when there are none. An invitation Clerk no longer holds (`gone`) keeps its row, without Revoke,
 * so its line can be read after the list is read again without it, or isn't read at all.
 */
function PendingInvitations(
  props: InvitationsProps & {
    result: InvitationsResult | "loading";
    gone: PendingInvitation[];
    /** The list's Retry: it asks again, its line staying until the answer. */
    retry: RetryFocus;
    tableRef: RefObject<HTMLTableElement | null>;
    /** Drops a revoked invitation from the list, and from any answer still to come. */
    removeInvitation: (invitation: PendingInvitation) => void;
    /** Keeps an invitation Clerk no longer holds on screen, and reads the list again. */
    markGone: (invitation: PendingInvitation) => void;
  },
) {
  const { result, gone, retry, tableRef } = props;
  const [rows, setRows] = useState<Record<string, InvitationRowState>>({});
  // A second press sends nothing while its call runs.
  const revoking = useInFlight();

  const setRow = (id: string, state: InvitationRowState) =>
    setRows((all) => ({ ...all, [id]: state }));

  async function revoke(invitation: PendingInvitation) {
    const { id } = invitation;
    const answer = await revoking.run(id, () => {
      setRow(id, { busy: true });
      props.setNotice(null);
      return revokeInvitationInTeam(props.getToken, props.team, id);
    });
    if (answer === undefined) return;
    if (isShared(answer)) {
      const words = sayShared(answer, props, NOT_ADMIN_REVOKES);
      // Not an Admin goes in the page notice: the section goes once the Role asked for again isn't Admin.
      if (answer.kind === "not-admin") props.setNotice(words);
      setRow(id, words === null || answer.kind === "not-admin" ? {} : { message: words });
      return;
    }
    switch (answer.kind) {
      case "revoked":
        setRow(id, {});
        props.removeInvitation(invitation);
        return;
      case "no-such-invitation":
        setRow(id, { message: REVOKE_MESSAGES["no-such-invitation"] });
        props.markGone(invitation);
        return;
      default:
        setRow(id, { message: REVOKE_MESSAGES[answer.kind] });
    }
  }

  if (result === "loading") return null;
  const listed = result.kind === "invitations" ? result.invitations : [];
  const shown = [...listed, ...gone.filter((g) => !listed.some((i) => i.id === g.id))];

  return (
    <>
      {/* A refused read keeps the rows Clerk no longer holds, so their lines stay beside its notice. */}
      {result.kind !== "invitations" && (
        <CallRefused
          result={result}
          retry={retry}
          retryable={{ "clerk-unreachable": CLERK_DIDNT_LIST }}
        />
      )}
      {shown.length > 0 && (
        <section className="pending-invitations" aria-labelledby="pending-invitations-heading">
          <h2 id="pending-invitations-heading">Invited, not joined yet</h2>
          {/* Focusable but out of the Tab order: a Retry the list took the place of leaves focus here (#747). */}
          <table
            ref={tableRef}
            tabIndex={-1}
            className="people"
            aria-labelledby="pending-invitations-heading"
          >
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
      )}
    </>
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
type InvitationLine =
  { kind: "sent"; words: string; emailAddress: string } | { kind: "refused"; words: string };

/** True when the line says an invitation was sent to this address, in any case. */
function namesAddress(line: InvitationLine | null, emailAddress: string): boolean {
  return line?.kind === "sent" && line.emailAddress.toLowerCase() === emailAddress.toLowerCase();
}

/** What the invitation form holds before Send. */
type InvitationFields = { email: string; role: Role; laptopProfileId: string };

const EMPTY_FIELDS: InvitationFields = { email: "", role: "member", laptopProfileId: NO_PROFILE };

/**
 * An Admin invites someone into the Team with a Role (spec #561, story 1). The browser's own email check runs first
 * (no `noValidate`), so a malformed address is never sent. A 403 is said in the page's notice, not the form's line:
 * the Role asked for again can be Lead, and the form goes with it.
 */
function InvitationForm(
  props: InvitationsProps & {
    /** The line under the form; Invitations holds it, so a revoke can clear it. */
    line: InvitationLine | null;
    setLine: Dispatch<SetStateAction<InvitationLine | null>>;
    /** The address field, where the list's Retry leaves focus when it finds no invitations. */
    emailRef: RefObject<HTMLInputElement | null>;
    onInvited: () => void;
  },
) {
  const { line, setLine, emailRef } = props;
  const [fields, setFields] = useState(EMPTY_FIELDS);
  // A profile chosen and since gone from the Team's list (read again) is chosen no longer: it is never sent.
  const chosenProfile = listedOr(props.profiles, fields.laptopProfileId);
  const [busy, setBusy] = useState(false);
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
      // Story 2: the profile goes with the invitation, and is given when the invitee first opens Warden.
      ...(chosenProfile === NO_PROFILE ? {} : { laptopProfileId: chosenProfile }),
    });
    sending.current = false;
    setBusy(false);
    if (isShared(result)) {
      // The call's own 429 counts invitations; the Team check's, sign-in attempts.
      const words = sayShared(result, props, INVITATION_MESSAGES["not-admin"], "invitations");
      // Not an Admin goes in the page notice: the Role asked for again can be Lead, and the form goes with it.
      if (result.kind === "not-admin") props.setNotice(words);
      else if (words !== null) setLine({ kind: "refused", words });
      return;
    }
    switch (result.kind) {
      case "invited":
        // An address typed while the call ran is the next one to send: only the one sent is cleared.
        setFields((now) => (now.email.trim() === address ? EMPTY_FIELDS : now));
        setLine({
          kind: "sent",
          words: `Invitation sent to ${result.invitation.emailAddress}.`,
          emailAddress: result.invitation.emailAddress,
        });
        props.onInvited();
        return;
      case "refused":
        setLine({
          kind: "refused",
          words: result.error === null ? REFUSED : sentence(result.error),
        });
        return;
      case "already-invited":
        setLine({ kind: "refused", words: `${address} is already invited.` });
        return;
      case "already-member":
        // Someone already in the table has opened Warden; anyone else shows under it once the people are read again.
        setLine({
          kind: "refused",
          words: props.hasRole(address)
            ? `${address} is already in the Team.`
            : `${address} is already in the Team. They'll show in the list once they open Warden.`,
        });
        props.onAlreadyMember();
        return;
      case "no-such-laptop-profile":
        // The list read again drops the profile, so the form's choice falls back to none.
        setLine({ kind: "refused", words: PROFILE_GONE });
        props.onProfileGone();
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
            ref={emailRef}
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
        {props.profiles.length > 0 && (
          <label className="field invitation-profile">
            <span className="field-label">Laptop profile</span>
            <select
              value={chosenProfile}
              onChange={(event) => {
                const laptopProfileId = event.target.value;
                setFields((now) => ({ ...now, laptopProfileId }));
              }}
            >
              <ProfileOptions profiles={props.profiles} />
            </select>
          </label>
        )}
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

/** The words of the option that gives a person no Laptop profile. */
const NO_PROFILE_WORDS = "No Laptop profile";

/** "No Laptop profile" first, then each of the Team's profiles by name. */
function ProfileOptions(props: { profiles: LaptopProfile[] }) {
  return (
    <>
      <option value={NO_PROFILE}>{NO_PROFILE_WORDS}</option>
      {props.profiles.map((profile) => (
        <option key={profile.id} value={profile.id}>
          {profile.name}
        </option>
      ))}
    </>
  );
}

function PersonRow(props: {
  member: TeamMember;
  clerkUser: ClerkUser | undefined;
  state: RowState;
  /** True on an Admin's page. */
  adminPage: boolean;
  /** A Role picker in place of the Role's word: on an Admin's page, for anyone but the Team's only Admin (#970). */
  picker: boolean;
  onChange: (role: Role) => void;
  /** The person's laptop link, on an Admin's page; undefined when unlinked, or for anyone else. */
  link: LinkedPerson | undefined;
  linkState: LinkRowState;
  onClear: () => void;
  /** The person's pending claim to a user name, on an Admin's page; undefined when none, or for anyone else. */
  claim: PendingClaim | undefined;
  /** The Team's people's Clerk names, to name whoever holds the user name a claim asks for. */
  clerkUsers: Map<string, ClerkUser>;
  claimState: ClaimRowState;
  onConfirm: () => void;
  /** The Team's Laptop profiles, on an Admin's page; none elsewhere, or while the read is out, so no control shows. */
  profiles: LaptopProfile[];
  /** The id of the person's profile, or `NO_PROFILE`. */
  profileId: string;
  profileState: ProfileRowState;
  onProfileChange: (picked: string) => void;
}) {
  const { member, clerkUser, state, linkState, claim, claimState, profileState } = props;
  const name = personName(member.userId, clerkUser);
  const busy = state.pending !== undefined;
  const giving = profileState.pending !== undefined;
  // A profile the list no longer holds (a read that crossed a delete) shows as none, never as a blank choice.
  const shownProfile = profileState.pending ?? listedOr(props.profiles, props.profileId);
  // A picker that goes while it has focus (a refused change can leave the only Admin, #993) hands focus to the Role's
  // word rather than <body>. Its ref's cleanup runs before React takes it out, while it can still have focus.
  const pickerHadFocus = useRef(false);
  const pickerElement = useRef<HTMLSelectElement | null>(null);
  const pickerRef = useCallback((select: HTMLSelectElement | null) => {
    if (select === null) return;
    pickerElement.current = select;
    return () => {
      pickerHadFocus.current = document.activeElement === select;
      pickerElement.current = null;
    };
  }, []);
  const roleWordRef = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (props.picker || !pickerHadFocus.current) return;
    pickerHadFocus.current = false;
    roleWordRef.current?.focus();
  }, [props.picker]);

  // A pick that makes the person an Admin, or stops them being one, asks first, in the row under the picker (#1537).
  // It belongs to the Role they had when it opened and to the picker: a change of their Role, or of the signed-in
  // person's Role or Team that takes the picker (or the table) away, closes it, sending nothing.
  const [asking, setAsking] = useState<{ role: Role; from: Role } | null>(null);
  if (asking !== null && (!props.picker || asking.from !== member.role)) setAsking(null);
  const questionId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  // What takes focus once the next render lands: the confirm's Cancel as it opens, or the picker as it closes.
  const focusNext = useRef<"cancel" | "picker" | null>(null);
  // A confirm that goes on its own (a fresh read, or a Role or Team change) while focus is in it hands focus on, as
  // #993's picker does, rather than to <body>. Its ref's cleanup runs before React takes it out.
  const confirmHadFocus = useRef(false);
  const confirmRef = useCallback((group: HTMLDivElement | null) => {
    if (group === null) return;
    return () => {
      confirmHadFocus.current = group.contains(document.activeElement);
    };
  }, []);
  useLayoutEffect(() => {
    const next = focusNext.current ?? (confirmHadFocus.current ? "picker" : null);
    focusNext.current = null;
    confirmHadFocus.current = false;
    if (next === "cancel") cancelRef.current?.focus();
    // The picker, or the Role's word when the picker went with the confirm.
    else if (next === "picker") (pickerElement.current ?? roleWordRef.current)?.focus();
  });

  function pick(role: Role) {
    // A pick while a change runs goes on to be dropped, as today.
    if (!busy && asksFirst(member.role, role)) {
      setAsking({ role, from: member.role });
      focusNext.current = "cancel";
      return;
    }
    if (asking !== null) {
      setAsking(null);
      // Picking the person's own Role again takes the question back.
      if (role === member.role) return;
    }
    props.onChange(role);
  }

  function closeConfirm() {
    setAsking(null);
    focusNext.current = "picker";
  }

  function confirmChange() {
    if (asking === null) return;
    closeConfirm();
    props.onChange(asking.role);
  }
  const linkLine = (
    <p className="row-message" role="alert">
      {linkState.message}
    </p>
  );
  const claimLine = (
    <p className="row-message" role="alert">
      {claimState.message}
    </p>
  );

  return (
    // A row with a picker lines its other cells up with the picker's middle; one without is laid out as a Lead's page.
    <tr className={props.picker ? "with-picker" : undefined}>
      {/* A user id (no Clerk membership found) shows as code. The kept last Admin who left the Clerk Organization is
          marked beside their name, until another Admin is made (story 4). A linked laptop is marked under the name,
          with Clear link, so it shows at every width (story 9); a typed one says it's unverified, and a pending claim
          shows under it with Confirm link (story 7). */}
      <td>
        <PersonName userId={member.userId} clerkUser={clerkUser} />
        {member.left && <span className="muted"> left the Team</span>}
        {props.link !== undefined && (
          <div className="laptop-link">
            <p className="muted">
              Laptop linked on{" "}
              <time dateTime={props.link.linkedAt}>{dayWords(props.link.linkedAt)}</time>
              {!props.link.verified && ", unverified"}
            </p>
            {/* Busy, not disabled: a disabled button drops focus, and a screen reader loses its place. Its name starts
                with its visible words, so a speech-input user's "click Clear link" reaches it (WCAG 2.5.3). */}
            <button
              type="button"
              className="secondary"
              aria-label={`Clear link for ${name}`}
              aria-busy={linkState.busy || undefined}
              aria-disabled={linkState.busy || undefined}
              onClick={props.onClear}
            >
              Clear link
            </button>
            {linkState.message !== undefined && !linkState.noLink && linkLine}
          </div>
        )}
        {/* A 404's line stays once the marker goes, until a fresh read lists the person again. */}
        {props.adminPage && props.link === undefined && linkState.noLink && linkLine}
        {claim !== undefined && (
          <div className="laptop-link">
            <p className="muted">
              Laptop login on <time dateTime={claim.claimedAt}>{dayWords(claim.claimedAt)}</time>{" "}
              claims a user name{" "}
              {claim.heldBy === null ? (
                "nobody has linked now"
              ) : (
                <>
                  <PersonName
                    userId={claim.heldBy}
                    clerkUser={props.clerkUsers.get(claim.heldBy)}
                  />{" "}
                  has linked
                </>
              )}
            </p>
            {/* Busy, not disabled, and named from its visible words, as Clear link is. */}
            <button
              type="button"
              className="secondary"
              aria-label={`Confirm link for ${name}`}
              aria-busy={claimState.busy || undefined}
              aria-disabled={claimState.busy || undefined}
              onClick={props.onConfirm}
            >
              Confirm link
            </button>
            {claimState.message !== undefined && !claimState.noClaim && claimLine}
          </div>
        )}
        {/* A 404's line stays once the claim goes, until a fresh read lists a claim of theirs again. */}
        {props.adminPage && claim === undefined && claimState.noClaim && claimLine}
      </td>
      <td className="role-cell">
        {props.picker ? (
          <select
            ref={pickerRef}
            className="role-picker"
            aria-label={`Role for ${name}`}
            value={state.pending ?? asking?.role ?? member.role}
            aria-busy={busy}
            aria-disabled={busy || undefined}
            onChange={(event) => pick(Role.parse(event.target.value))}
          >
            {Role.options.map((role) => (
              <option key={role} value={role}>
                {ROLE_WORDS[role]}
              </option>
            ))}
          </select>
        ) : (
          // Focusable but out of the Tab order: where focus goes when this row's picker goes while it has focus (#993).
          <span ref={roleWordRef} tabIndex={-1} className="role-word">
            {ROLE_WORDS[member.role]}
          </span>
        )}
        {/* Delete's confirm look and the hook's behaviour: it opens on Cancel, and Cancel or Esc anywhere in it puts the
            picker back and gives it focus. Change Role sends the pick, the picker busy with focus, as a Lead or
            Member pick is. */}
        {props.picker && asking !== null && (
          <div
            ref={confirmRef}
            className="delete-confirm role-confirm"
            role="group"
            aria-labelledby={questionId}
            onKeyDown={(event) => onEscape(event, closeConfirm)}
          >
            {/* The name as the table shows it: a user id with no Clerk name as code. */}
            <p id={questionId} className="delete-question">
              Make <PersonName userId={member.userId} clerkUser={clerkUser} /> {A_ROLE[asking.role]}
              ?
            </p>
            <div className="form-actions">
              <button type="button" className="primary" onClick={confirmChange}>
                Change Role
              </button>
              <button ref={cancelRef} type="button" className="secondary" onClick={closeConfirm}>
                Cancel
              </button>
            </div>
          </div>
        )}
        {state.message !== undefined && (
          <p className="row-message" role="alert">
            {state.message}
          </p>
        )}
        {/* Story 2: under the Role, in the same cell, so it shows at every width; on every row of an Admin's page, the
            Team's only Admin's too, whose Role has no picker (#970). Its visible label starts its name, so a
            speech-input user's "click Laptop profile" reaches it (WCAG 2.5.3). */}
        {props.adminPage && props.profiles.length > 0 && (
          // `data-shown`: the shown option's words, which the label's unseen `::after` takes up, so a narrow table
          // leaves the select room for them (#1594).
          <label
            className="profile-picker"
            data-shown={
              props.profiles.find((profile) => profile.id === shownProfile)?.name ??
              NO_PROFILE_WORDS
            }
          >
            <span className="field-label">Laptop profile</span>
            <select
              className="role-picker"
              aria-label={`Laptop profile for ${name}`}
              value={shownProfile}
              aria-busy={giving || undefined}
              aria-disabled={giving || undefined}
              onChange={(event) => props.onProfileChange(event.target.value)}
            >
              <ProfileOptions profiles={props.profiles} />
            </select>
          </label>
        )}
        {props.adminPage && profileState.message !== undefined && (
          <p className="row-message" role="alert">
            {profileState.message}
          </p>
        )}
      </td>
      <td className="joined">
        <time dateTime={member.joinedAt}>{dayWords(member.joinedAt)}</time>
      </td>
    </tr>
  );
}
