// Warden's server: the API under /api and the built dashboard, from one origin.
import type { HttpBindings } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import {
  AcceptBody,
  atLeast,
  FEEDBACK_TOO_LONG,
  FirstDayChangeBody,
  InviteBody,
  MarkMovedBody,
  NO_SUCH_LAPTOP_PROFILE,
  ProposeBody,
  PseudonymClaimBody,
  ReasonBody,
  RoleChangeBody,
  StartScanBody,
  type Actor,
  type AgentSessionActivity,
  type AuditAnswer,
  type Finding,
  type FindingsBody,
  type FirstDayBody,
  type FirstDayStartBody,
  type HealthBody,
  type ConflictBody,
  type HistoryBody,
  type InvitationsBody,
  type MeBody,
  NO_TEAM,
  type MembersBody,
  type OverviewBody,
  type PrivacyTier,
  type Proposal,
  type ProposalsBody,
  type PseudonymLinkBody,
  type PseudonymLinksBody,
  type PseudonymLinkStatusBody,
  type PseudonymRefusalBody,
  type ScanBody,
  type TeamMember,
  type Role,
} from "@warden/contracts";
import type { z } from "zod";
import type { Session, VerifySessionToken } from "./auth.ts";
import {
  FEEDBACK_BODY_MAX_BYTES,
  NOT_FOUND as FEEDBACK_NOT_FOUND,
  type Feedback,
} from "./feedback.ts";
import type { FirstDayStartOf } from "./first-day-start.ts";
import {
  DecisionRefused,
  FindingNotFound,
  NotALead,
  OVERVIEW_PERIOD_DAYS,
  ProposalDecided,
  ProposalNotFound,
  ProposalPending,
  type Findings,
} from "./findings/index.ts";
import { auditReadyOfAnswer, standardFacts, teamLevel } from "./level.ts";
import type { Logger } from "./log.ts";
import {
  INVITATIONS_PER_HOUR,
  type LinkCleared,
  type ClaimConfirmed,
  type Members,
  type PseudonymLinkRow,
  type RoleChanged,
  type TeamMemberRow,
} from "./members.ts";
import { fillOwnOrigin, noteServedFile } from "./page-origin.ts";
import { idParam, pathId } from "./path-id.ts";
import { refusedBody } from "./refused-body.ts";
import {
  SCANS_PER_HOUR,
  startScan,
  type AssetChecks,
  type ScanJobStarter,
  type Scanners,
  type Scans,
} from "./scans.ts";
import { securityHeaders } from "./security-headers.ts";
import { createSignInLimit, requestAddress } from "./sign-in-limit.ts";
import type { TeamCreation } from "./team-creation.ts";
import type { Deletion } from "./deletion.ts";

export type AppDeps = {
  logger: Logger;
  verifySessionToken: VerifySessionToken;
  /** Each person's Role in their Team, through withTeam on the server's pool. */
  members: Members;
  /** `POST /api/teams` (spec #845): the Team creation limit, Clerk's Organization and the Team, together. */
  teamCreation: TeamCreation;
  /** `/api/feedback` (#1712): any signed-in person sends a piece; only the Operators list and delete them. */
  feedback: Feedback;
  /** `DELETE /api/team` and `DELETE /api/me` (#1725): an Admin deletes their Team, anyone their own account. */
  deletion: Deletion;
  /** The Findings module, with each module's move rule, through withTeam on the server's pool. */
  findings: Findings;
  /** Queued Scans, through withTeam on the server's pool. */
  scans: Scans;
  /** Each module's scanner, as the start-up file wires them: a start names its Rules, and a module without one is 400. */
  scanners: Scanners;
  /** Each module's check of a start's Assets, as the start-up file wires them: a start one refuses is 400. */
  assetChecks: AssetChecks;
  /** Vouch's answer and the Audit-ready fact the Overview and the Level read, as the start-up file wires them. */
  audit: AuditReads;
  /** Guard's counts of the Team's Agent sessions, which the Overview and the Level read, as the start-up file wires them. */
  agentSessions: AgentSessionReads;
  /** Starts the Scan Job for a queued Scan; without one (none wired here), a start answers 503. */
  startScanJob?: ScanJobStarter;
  /**
   * Each module's own routes (ADR 0005: this file imports no module), as the start-up file wires them: mounted after
   * the built-in routes, before `mount` and the API's 404.
   */
  moduleRoutes: MountRoutes[];
  /** Config's `behindCloudRun`: there the client's address is the last X-Forwarded-For entry; elsewhere the socket's. */
  behindCloudRun: boolean;
  checkHealth: () => Promise<HealthBody>;
  /** Clerk's Frontend API host, which the CSP allows. */
  frontendApiHost: string;
  /** Config's Clerk authorized parties: an invitation's link leads back to the inviting origin only when it's one. */
  authorizedParties: string[];
  /** The built dashboard's folder; without one (in development, where Vite serves it) only the API answers. */
  dashboardDir: string | undefined;
  /**
   * The pseudonym a laptop user name gives in a Team, read as the hook reads its header, or none for a user name that
   * names no developer (empty, or `$USER`). Built by the Guard module from `WARDEN_PSEUDONYM_KEY` (ADR 0005); without
   * the key, linking answers 503.
   */
  pseudonymOf: ((team: string, userName: string) => string | undefined) | undefined;
  /** The Team's Privacy tier, which the Me page's first-day section names; read from the Guard module (ADR 0005). */
  privacyTierOf: (team: string) => Promise<PrivacyTier>;
  /** What the app reads of the Team's Laptop profiles (#809), built by the Guard module (ADR 0005). */
  laptopProfiles: LaptopProfileReads;
  /** Whether the Team has a Product and any Scan has run: the header's two facts on an Admin's first day (#945). */
  firstDayStartOf: FirstDayStartOf;
};

/**
 * What the app reads of a Team's Laptop profiles (Guard Local spec #562, slice 7b), built by the Guard module (ADR
 * 0005): whether one exists, so an invitation names only the Team's own.
 */
export type LaptopProfileReads = {
  exists(team: string, id: string): Promise<boolean>;
};

/**
 * What the app reads from Vouch (spec #341, slice 4), built by the Vouch module (ADR 0005): the Team's answer to "Are we
 * ready for the audit?" as of `now`, and whether it is Audit-ready, from the switches and reviews alone, for a read
 * such as `GET /api/me` that has no answer in hand. The Overview works it out from its answer (`auditReadyOfAnswer`).
 */
export type AuditReads = {
  answer(team: string, now: Date): Promise<AuditAnswer>;
  auditReady(team: string): Promise<boolean>;
};

/**
 * What the app reads of a Team's Agent sessions (spec #225, slice 8b), built by the Guard module (ADR 0005): over the
 * last `days` days, whether the hook sent an event, and the sessions the Judge judged, those needing review counted.
 */
export type AgentSessionReads = {
  activity(team: string, days: number): Promise<AgentSessionActivity>;
};

/** What a handler behind requireRole reads from the context: the session, its Team and the person's Role there. */
export type AppEnv = {
  Bindings: Partial<HttpBindings>;
  Variables: {
    session: Session;
    team: string;
    role: Role;
    /** Set only when the sign-in check refused the request (401 or 429): the address the limit counted it under. */
    refusedSignInAddress?: string;
  };
};

/** Refuses a request unless the signed-in person's Role in their Team is at least `role`. */
export type RequireRole = (role: Role) => MiddlewareHandler<AppEnv>;

/**
 * Adds routes behind the app's middleware, before the API's 404: the start-up file mounts each module's routes through
 * it, and tests mount throwaway routes too.
 */
export type MountRoutes = (app: Hono<AppEnv>, requireRole: RequireRole) => void;

/** An Organization with no Team row (spec #845): coded `team_not_opened`, as every dashboard page reads that code. */
const TEAM_NOT_CREATED =
  "This Team wasn't created on Warden: create your own Team, or ask for an Invitation";
const ROLE_TOO_LOW = "Your Role can't do this";
const NO_SUCH_INVITATION = "No such invitation";
/** What a Clerk id is made of (an invitation's is `orginv_` and letters and digits). */
const CLERK_ID = /^[A-Za-z0-9_]+$/;
/** A home folder's path (#673): the hook sends the bare user name, never one holding a `/` or a `\`. */
const HOME_PATH = /[/\\]/;
/**
 * Shell text, where the hook sends what the shell fills in: a variable, `~` or `echo $USER` itself (#712), a command in
 * backticks or a Windows `%VAR%` (#745).
 */
const SHELL_TEXT = /\$|`|%[^%\s]+%|^[ \t]*~/;

/** Why a user name the hook never sends is refused, since its pseudonym would match no session; undefined for any other. */
function userNameRefusal(userName: string): PseudonymRefusalBody | undefined {
  if (HOME_PATH.test(userName)) {
    return {
      error: "Send only your user name, the last part of your home folder",
      code: "user_name_is_path",
    };
  }
  if (SHELL_TEXT.test(userName)) {
    return {
      error: "Send the user name your shell prints, not a variable or ~",
      code: "user_name_is_shell",
    };
  }
  return undefined;
}

function linkBody(link: PseudonymLinkRow): PseudonymLinkBody {
  return {
    pseudonym: link.pseudonym,
    linkedAt: link.linkedAt.toISOString(),
    verified: link.verified,
  };
}

function memberBody(member: TeamMemberRow): TeamMember {
  return {
    userId: member.userId,
    role: member.role,
    joinedAt: member.joinedAt.toISOString(),
    ...(member.left ? { left: true } : {}),
  };
}

/**
 * The request's Origin, as a URL's origin, when it's the origin of one of `parties` (compared as origins, so a party
 * configured with a trailing slash still counts); otherwise undefined.
 */
function authorizedOrigin(origin: string | undefined, parties: string[]): string | undefined {
  const asked = originOf(origin);
  if (asked === undefined) return undefined;
  return parties.some((party) => originOf(party) === asked) ? asked : undefined;
}

/** `url`'s origin, or undefined for something that isn't a URL with one (`null` included). */
function originOf(url: string | undefined): string | undefined {
  if (url === undefined || !URL.canParse(url)) return undefined;
  const { origin } = new URL(url);
  return origin === "null" ? undefined : origin;
}

export function createApp(deps: AppDeps, mount?: MountRoutes): Hono<AppEnv> {
  const { logger } = deps;
  const app = new Hono<AppEnv>();
  // Kept in this instance's memory: each Cloud Run instance counts on its own (threat A5).
  const signInLimit = createSignInLimit();

  app.use(securityHeaders(deps.frontendApiHost));

  // One line per request: method, path with the query string's values masked by the logger, status, duration.
  // Headers are never logged. A request the sign-in check refused (401 or 429) also carries clientAddress, the address
  // the limit counted, so a live deploy can compare it with Cloud Run's own httpRequest.remoteIp (threat A5); no other
  // line holds an address.
  app.use(async (c, next) => {
    const started = performance.now();
    await next();
    const url = new URL(c.req.url);
    const refusedFrom = c.get("refusedSignInAddress");
    logger.info("request", {
      method: c.req.method,
      path: url.pathname + url.search,
      status: c.res.status,
      durationMs: Math.round(performance.now() - started),
      ...(refusedFrom === undefined ? {} : { clientAddress: refusedFrom }),
    });
  });

  /**
   * The session a request's bearer token gives, or the answer that refuses it: 429 while its address is held back
   * for failed sign-ins (before the token is checked), 401 for a missing or bad token. The attempt is counted before
   * the check, so tokens sent at once count too, and taken back unless the token was bad.
   */
  async function signIn(c: Context<AppEnv>): Promise<Session | Response> {
    const address = requestAddress(c, deps.behindCloudRun);
    // Clerk not answering throws on: the token wasn't found bad, so it doesn't count.
    const checked = await signInLimit.check(
      address,
      c.req.header("Authorization"),
      deps.verifySessionToken,
    );
    if ("heldFor" in checked) {
      c.set("refusedSignInAddress", address);
      c.header("Retry-After", String(checked.heldFor));
      return c.json({ error: "Too many sign-in attempts" }, 429);
    }
    if ("refused" in checked) {
      c.set("refusedSignInAddress", address);
      return c.json({ error: "Not signed in" }, 401);
    }
    return checked.found;
  }

  /**
   * Opening Warden, for GET /api/me and requireRole alike: the signed-in person, and with an active Organization their
   * Team and their Role in it after the first-use step (joining the Team). Or the answer that refuses them: signIn's
   * 429 or 401, or a 409 when their Organization has no Team row, as it wasn't created on Warden (nothing was written,
   * whatever their Clerk role: spec #845). The Role always comes from Warden's table, never from the token's Clerk
   * role.
   */
  async function openSession(
    c: Context<AppEnv>,
  ): Promise<
    | Response
    | { session: Session; team: null }
    | { session: Session; team: string; role: Role; firstVisit: boolean; firstDayShown: boolean }
  > {
    const session = await signIn(c);
    if (session instanceof Response) return session;
    if (session.team === null) return { session, team: null };
    const opened = await deps.members.open({
      team: session.team.id,
      userId: session.userId,
      clerkRole: session.team.clerkRole,
    });
    if (opened.kind === "team_not_created") {
      return c.json(
        { error: TEAM_NOT_CREATED, code: "team_not_opened" } satisfies ConflictBody,
        409,
      );
    }
    // Dropped as having left the Organization, on a session token from before: no Team, as for anyone outside it.
    if (opened.kind === "not_in_team") return { session, team: null };
    // A first visit reads the Role an invitation carried from Clerk; without it, nothing was written.
    if (opened.kind === "clerk_unreachable") {
      return c.json({ error: "Clerk couldn't be reached; try again" }, 503);
    }
    const { role, firstVisit, firstDayShown } = opened;
    return { session, team: session.team.id, role, firstVisit, firstDayShown };
  }

  const requireRole: RequireRole = (needed) => async (c, next) => {
    const opened = await openSession(c);
    if (opened instanceof Response) return opened;
    if (opened.team === null) return c.json(NO_TEAM, 403);
    if (!atLeast(opened.role, needed)) return c.json({ error: ROLE_TOO_LOW }, 403);
    c.set("session", opened.session);
    c.set("team", opened.team);
    c.set("role", opened.role);
    await next();
  };

  app.get("/api/health", async (c) => {
    const body = await deps.checkHealth();
    return c.json(body, body.status === "ok" ? 200 : 503);
  });

  // Opening Warden joins an existing Team, and answers the person's Team, Role and the Team's Level (each null with
  // no Team), and whether this is their first visit and their first day still shows (each false with no Team). The
  // Findings page's Level line reads it here, so it needs no call of its own.
  app.get("/api/me", async (c) => {
    const opened = await openSession(c);
    if (opened instanceof Response) return opened;
    const { session, team } = opened;
    const role = team === null ? null : opened.role;
    const firstVisit = team === null ? false : opened.firstVisit;
    const firstDayShown = team === null ? false : opened.firstDayShown;
    // The same facts the Overview reads, over the same period, so the two never disagree.
    const level =
      team === null
        ? null
        : teamLevel({
            auditReady: await deps.audit.auditReady(team),
            ...standardFacts(await deps.agentSessions.activity(team, OVERVIEW_PERIOD_DAYS)),
          });
    const body = { userId: session.userId, team, role, level, firstVisit, firstDayShown };
    return c.json(body satisfies MeBody);
  });

  // A person's own first-day section on Me (People spec #561, stories 6 and 7): whether they've hidden it, and the
  // Team's Privacy tier it names. Reading it ends their first visit. The person is always the session's.
  app.get("/api/me/first-day", requireRole("member"), async (c) => {
    const team = c.get("team");
    const firstDay = await deps.members.firstDay(team, c.get("session").userId);
    // The leave step dropped them while their session token still holds the Team.
    if (firstDay.kind === "not_in_team") return c.json(NO_TEAM, 403);
    return c.json({
      dismissed: firstDay.dismissed,
      privacyTier: await deps.privacyTierOf(team),
    } satisfies FirstDayBody);
  });

  // A person hides or shows their own first-day section, or sets one of their own facts (#1533): `findingsSeen` once
  // the Team has had a Scan (before that, nothing to set, still a 200), and `inviteSkipped` for an Admin only. Any
  // other field in the body is ignored.
  app.put("/api/me/first-day", requireRole("member"), async (c) => {
    // A body that isn't JSON parses as undefined, which the schema refuses like a missing `dismissed`.
    const parsed = FirstDayChangeBody.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) {
      return c.json(
        {
          error:
            "Send JSON with dismissed as true or false, findingsSeen as true, or inviteSkipped as true",
        },
        400,
      );
    }
    const { dismissed, findingsSeen, inviteSkipped } = parsed.data;
    // Refused whole, so a hide sent beside it isn't stored either.
    if (inviteSkipped && c.get("role") !== "admin") return c.json({ error: ROLE_TOO_LOW }, 403);
    const team = c.get("team");
    const userId = c.get("session").userId;
    // Read before the write, so a failed read leaves nothing stored behind its 500.
    const privacyTier = await deps.privacyTierOf(team);
    // The members module sets `findingsSeen` only if the Team has had a Repo Scan, checked in the same write.
    const result = await deps.members.changeFirstDay({
      team,
      userId,
      ...(dismissed === undefined ? {} : { dismissed }),
      ...(findingsSeen ? { findingsSeen } : {}),
      ...(inviteSkipped ? { inviteSkipped } : {}),
    });
    // The leave step dropped them while their session token still holds the Team.
    if (result.kind === "not_in_team") return c.json(NO_TEAM, 403);
    return c.json({ dismissed: result.dismissed, privacyTier } satisfies FirstDayBody);
  });

  // Each check every Role's first day needs (`FirstDayStartBody`, #1336). A Member already reads each fact through the
  // Repos, installations and members reads, so every Role may read it.
  app.get("/api/me/first-day/start", requireRole("member"), async (c) =>
    c.json(
      (await deps.firstDayStartOf(
        c.get("team"),
        c.get("session").userId,
      )) satisfies FirstDayStartBody,
    ),
  );

  // A person links their laptop user name to their pseudonym, once, first come (People spec #561, story 5). The Team
  // and the person are always the session's. Only the pseudonym reaches the members module: the user name is never
  // stored, and never logged (the request line holds no body).
  app.put("/api/me/pseudonym", requireRole("member"), async (c) => {
    if (deps.pseudonymOf === undefined) return c.json({ error: "Linking isn't set up here" }, 503);
    // A body that isn't JSON parses as undefined, which the schema refuses like a missing userName.
    const parsed = PseudonymClaimBody.safeParse(await c.req.json().catch(() => undefined));
    const refusal = parsed.success ? userNameRefusal(parsed.data.userName) : undefined;
    if (refusal !== undefined) return c.json(refusal, 400);
    const team = c.get("team");
    const pseudonym = parsed.success ? deps.pseudonymOf(team, parsed.data.userName) : undefined;
    if (pseudonym === undefined) {
      return c.json({ error: "Send JSON with your laptop's user name as userName" }, 400);
    }

    const result = await deps.members.claimPseudonym({
      team,
      userId: c.get("session").userId,
      pseudonym,
    });
    switch (result.kind) {
      case "linked":
        return c.json(linkBody(result.link), 201);
      case "already_yours":
        return c.json(linkBody(result.link));
      case "already_linked":
        return c.json(
          {
            error: "You've already linked another user name",
            code: "already_linked",
          } satisfies ConflictBody,
          409,
        );
      case "pseudonym_taken":
        return c.json(
          {
            error: "Someone else in your Team has linked that user name",
            code: "pseudonym_taken",
          } satisfies ConflictBody,
          409,
        );
      case "has_laptop_profile":
        return c.json(
          {
            error:
              "You have a Laptop profile, so your laptop links when you log in with Guard Local.",
            code: "has_laptop_profile",
          } satisfies ConflictBody,
          409,
        );
      case "not_in_team":
        return c.json(NO_TEAM, 403);
    }
  });

  // A person reads their own link in their Team, or none. No route reads another person's.
  app.get("/api/me/pseudonym", requireRole("member"), async (c) => {
    const link = await deps.members.pseudonymLink(c.get("team"), c.get("session").userId);
    return c.json({
      link: link === undefined ? null : linkBody(link),
    } satisfies PseudonymLinkStatusBody);
  });

  // The Team is always the session's, never the request's: row-level security through withTeam shows only its rows.
  app.get("/api/team/members", requireRole("member"), async (c) => {
    const listed = await deps.members.list(c.get("team"), c.get("session").userId);
    // Clerk's list doesn't hold them: they've left the Organization, so they're answered as requireRole answers no Team.
    if (listed.kind === "not_in_team") return c.json(NO_TEAM, 403);
    return c.json({
      members: listed.members.map(memberBody),
      notOpened: listed.notOpened.map((userId) => ({ userId })),
    } satisfies MembersBody);
  });

  // An Admin gives a person a Role (story 2). Clerk's org:admin follows a change to or from Admin.
  app.put("/api/team/members/:userId/role", requireRole("admin"), async (c) => {
    // A body that isn't JSON parses as undefined, which the schema refuses like a bad role.
    const parsed = RoleChangeBody.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) {
      return c.json({ error: 'Send JSON with a role of "member", "lead" or "admin"' }, 400);
    }

    const team = c.get("team");
    const userId = c.req.param("userId");
    // An id that can be no stored one is no member, before Postgres or Clerk sees it.
    const result: RoleChanged =
      pathId(userId) === undefined
        ? { kind: "no_such_member" }
        : await deps.members.changeRole({
            team,
            userId,
            role: parsed.data.role,
            actorId: c.get("session").userId,
          });
    switch (result.kind) {
      case "changed":
      case "unchanged":
        return c.json(memberBody(result.member));
      case "no_such_member":
        return c.json({ error: "No such member" }, 404);
      case "not_admin":
        return c.json({ error: ROLE_TOO_LOW }, 403);
      case "not_in_team":
        return c.json(NO_TEAM, 403);
      case "last_admin":
        return c.json(
          { error: "A Team needs at least one Admin", code: "last_admin" } satisfies ConflictBody,
          409,
        );
      case "clerk_refused":
        logger.error("Clerk refused a Role change; nothing changed", {
          team,
          userId,
          error: result.error,
        });
        return c.json({ error: "Clerk didn't take the change; nothing changed" }, 502);
    }
  });

  // An Admin invites a person by email with a Role (story 1), always into the session's Team. Clerk sends the email and
  // holds the address; Warden stores none. The invited Role rides in the invitation's metadata until their first visit.
  app.post("/api/team/invitations", requireRole("admin"), async (c) => {
    const parsed = InviteBody.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return c.json({ error: refusedBody(parsed.error) }, 400);

    const team = c.get("team");
    const { laptopProfileId } = parsed.data;
    // Checked before Clerk is asked, so an invitation never names another Team's profile (#809).
    if (
      laptopProfileId !== undefined &&
      !(await deps.laptopProfiles.exists(team, laptopProfileId))
    ) {
      return c.json({ error: NO_SUCH_LAPTOP_PROFILE }, 404);
    }
    const redirectUrl = authorizedOrigin(c.req.header("Origin"), deps.authorizedParties);
    const result = await deps.members.invite({
      team,
      emailAddress: parsed.data.emailAddress,
      role: parsed.data.role,
      actorId: c.get("session").userId,
      ...(redirectUrl === undefined ? {} : { redirectUrl }),
      ...(laptopProfileId === undefined ? {} : { laptopProfileId }),
    });
    switch (result.kind) {
      case "invited":
        return c.json(result.invitation, 201);
      case "rate_limited":
        c.header("Retry-After", String(result.retryAfterSeconds));
        return c.json(
          { error: `A Team sends at most ${INVITATIONS_PER_HOUR} invitations an hour` },
          429,
        );
      case "already_invited":
        return c.json(
          {
            error: "That address is already invited",
            code: "already_invited",
          } satisfies ConflictBody,
          409,
        );
      // In the Clerk Organization, whether or not they've opened Warden yet (#634).
      case "already_member":
        return c.json(
          {
            error: "That address is already in the Team",
            code: "already_member",
          } satisfies ConflictBody,
          409,
        );
      case "not_admin":
        return c.json({ error: ROLE_TOO_LOW }, 403);
      case "not_in_team":
        return c.json(NO_TEAM, 403);
      case "clerk_refused":
        // The address isn't logged: Clerk holds it, and the log needn't.
        logger.error("Clerk didn't send an invitation", { team, error: result.error });
        return c.json({ error: "Clerk didn't send the invitation" }, 502);
    }
  });

  // An Admin lists the Team's invitations not accepted yet (story 2), read from Clerk, which holds the addresses: only
  // an Admin, as only an Admin acts on them.
  app.get("/api/team/invitations", requireRole("admin"), async (c) => {
    const team = c.get("team");
    const listed = await deps.members.pendingInvitations(team, c.get("session").userId);
    if (listed.kind === "not_in_team") return c.json(NO_TEAM, 403);
    if (listed.kind === "clerk_refused") {
      logger.error("Clerk didn't list the Team's invitations", { team, error: listed.error });
      return c.json({ error: "Clerk couldn't be reached, so no invitations were listed" }, 502);
    }
    return c.json({
      invitations: listed.invitations.map((invitation) => ({
        ...invitation,
        invitedAt: invitation.invitedAt.toISOString(),
      })),
    } satisfies InvitationsBody);
  });

  // An Admin revokes one of the Team's pending invitations (story 2). Clerk is always asked in the session's
  // Organization, so another Team's invitation id is no such invitation.
  app.delete("/api/team/invitations/:invitationId", requireRole("admin"), async (c) => {
    const team = c.get("team");
    const invitationId = c.req.param("invitationId");
    // Clerk's ids are letters, digits and underscores; anything else is none of them, and never reaches Clerk's path.
    if (!CLERK_ID.test(invitationId)) return c.json({ error: NO_SUCH_INVITATION }, 404);
    const result = await deps.members.revokeInvitation({
      team,
      invitationId,
      actorId: c.get("session").userId,
    });
    switch (result.kind) {
      case "revoked":
        return c.body(null, 204);
      case "no_such_invitation":
        return c.json({ error: NO_SUCH_INVITATION }, 404);
      case "not_admin":
        return c.json({ error: ROLE_TOO_LOW }, 403);
      case "not_in_team":
        return c.json(NO_TEAM, 403);
      case "clerk_refused":
        logger.error("Clerk didn't revoke an invitation", {
          team,
          invitationId,
          error: result.error,
        });
        return c.json(
          { error: "Clerk couldn't be reached, so the invitation wasn't revoked" },
          502,
        );
    }
  });

  // An Admin lists who in the Team has linked a laptop, and when (story 9): never the pseudonym, as People names people
  // and a pseudonym beside a name would undo it.
  app.get("/api/team/pseudonym-links", requireRole("admin"), async (c) => {
    const team = c.get("team");
    const listed = await deps.members.pseudonymLinks(team, c.get("session").userId);
    if (listed.kind === "not_in_team") return c.json(NO_TEAM, 403);
    if (listed.kind === "clerk_refused") {
      logger.error("Clerk's membership list couldn't be read; no links listed", {
        team,
        error: listed.error,
      });
      return c.json({ error: "Clerk couldn't be reached, so no links were listed" }, 502);
    }
    return c.json({
      links: listed.links.map((link) => ({
        userId: link.userId,
        linkedAt: link.linkedAt.toISOString(),
        verified: link.verified,
      })),
      claims: listed.claims.map((claim) => ({
        userId: claim.userId,
        claimedAt: claim.claimedAt.toISOString(),
        heldBy: claim.heldBy,
      })),
    } satisfies PseudonymLinksBody);
  });

  // An Admin confirms a person's pending claim (Guard Local spec #562, story 7; #848): the only way a name another
  // person holds moves. The claimant gets a verified link to it, the holder's link goes, and the confirm is logged.
  app.post("/api/team/members/:userId/pseudonym-claim", requireRole("admin"), async (c) => {
    const team = c.get("team");
    const userId = c.req.param("userId");
    // An id that can be no stored one has no claim, before Postgres or Clerk sees it.
    const result: ClaimConfirmed =
      pathId(userId) === undefined
        ? { kind: "no_claim" }
        : await deps.members.confirmPseudonymClaim({
            team,
            userId,
            actorId: c.get("session").userId,
          });
    switch (result.kind) {
      case "confirmed":
        return c.body(null, 204);
      case "no_claim":
        return c.json({ error: "No pending claim to confirm" }, 404);
      case "name_taken":
        return c.json(
          {
            error:
              "Someone else in the Team has just linked that user name, so the claim stays pending",
            code: "name_taken",
          } satisfies ConflictBody,
          409,
        );
      case "not_admin":
        return c.json({ error: ROLE_TOO_LOW }, 403);
      case "not_in_team":
        return c.json(NO_TEAM, 403);
      case "clerk_refused":
        logger.error("Clerk's membership list couldn't be read; no claim confirmed", {
          team,
          userId,
          error: result.error,
        });
        return c.json({ error: "Clerk couldn't be reached, so the claim wasn't confirmed" }, 502);
    }
  });

  // An Admin clears a person's link to their pseudonym (story 9), so a wrong link stops showing one developer's
  // sessions as another's. The link is deleted and the clear logged; the person and the pseudonym can be claimed again.
  app.delete("/api/team/members/:userId/pseudonym", requireRole("admin"), async (c) => {
    const team = c.get("team");
    const userId = c.req.param("userId");
    // An id that can be no stored one has no link, before Postgres or Clerk sees it.
    const result: LinkCleared =
      pathId(userId) === undefined
        ? { kind: "no_link" }
        : await deps.members.clearPseudonymLink({
            team,
            userId,
            actorId: c.get("session").userId,
          });
    switch (result.kind) {
      case "cleared":
        return c.body(null, 204);
      case "no_link":
        return c.json({ error: "No link to clear" }, 404);
      case "not_admin":
        return c.json({ error: ROLE_TOO_LOW }, 403);
      case "not_in_team":
        return c.json(NO_TEAM, 403);
      case "clerk_refused":
        logger.error("Clerk's membership list couldn't be read; no link cleared", {
          team,
          userId,
          error: result.error,
        });
        return c.json({ error: "Clerk couldn't be reached, so the link wasn't cleared" }, 502);
    }
  });

  /**
   * What a Findings call's refusal answers: 404 for a Finding or Proposal id the Team doesn't have (another Team's
   * included), 409 for a Status the decision doesn't take, a Proposal already decided or a Finding with a Proposal
   * still pending, 403 for a person no longer a Lead under the Team's lock. Nothing was written in any of them.
   * Anything else, a zod error included (stored or derived data that broke Finding v1), is thrown on to the logged
   * 500, which shows no schema text: only the route's own body parse answers 400.
   */
  function findingRefusal(c: Context<AppEnv>, error: unknown): Response {
    if (error instanceof FindingNotFound) return c.json({ error: "No such Finding" }, 404);
    if (error instanceof ProposalNotFound) return c.json({ error: "No such Proposal" }, 404);
    if (error instanceof DecisionRefused) return c.json({ error: error.message }, 409);
    if (error instanceof ProposalDecided) return c.json({ error: error.message }, 409);
    if (error instanceof ProposalPending) return c.json({ error: error.message }, 409);
    if (error instanceof NotALead) return c.json({ error: ROLE_TOO_LOW }, 403);
    throw error;
  }

  /** The signed-in person, as the Actor of a decision or a Proposal: never the request's. */
  const sessionActor = (c: Context<AppEnv>): Actor => ({
    kind: "person",
    id: c.get("session").userId,
  });

  /**
   * One POST route that changes a Finding or a Proposal (story 4): `requireRole(role)`, the body parsed with its
   * contracts schema (none: no body is read), the path's id read as the path names it (a Finding's or a Proposal's,
   * `idParam`), the Team and the person taken from the session, never the request. Each refusal answers through
   * findingRefusal; success answers `status` with what `act` returns.
   */
  function findingsRoute<Body extends object, Answer>(
    path: `/api/${"findings" | "proposals"}/:id/${string}`,
    { role, schema, status = 200 }: { role: Role; schema?: z.ZodType<Body>; status?: 200 | 201 },
    act: (team: string, id: string, body: Body, actor: Actor) => Promise<Answer>,
  ) {
    // The path says whose id it holds, so the 404 for an id that can be none can't disagree with it.
    const missing = path.startsWith("/api/proposals/") ? ProposalNotFound : FindingNotFound;
    app.post(path, requireRole(role), async (c) => {
      let body = {} as Body;
      if (schema) {
        // A body that isn't JSON parses as undefined, which every schema refuses.
        const parsed = schema.safeParse(await c.req.json().catch(() => undefined));
        if (!parsed.success) return c.json({ error: refusedBody(parsed.error) }, 400);
        body = parsed.data;
      }
      try {
        const answer = await act(c.get("team"), idParam(c, missing), body, sessionActor(c));
        return c.json(answer, status);
      } catch (error) {
        return findingRefusal(c, error);
      }
    });
  }

  /** A Lead's named decision on one Finding: answers the Finding as changed. */
  const decisionRoute = <Body extends object>(
    path: string,
    schema: z.ZodType<Body>,
    decide: (team: string, id: string, input: Body & { actor: Actor }) => Promise<Finding>,
  ) =>
    findingsRoute(`/api/findings/:id/${path}`, { role: "lead", schema }, (team, id, body, actor) =>
      decide(team, id, { ...body, actor }),
    );

  const { findings } = deps;
  decisionRoute("accept", AcceptBody, (team, id, input) => findings.accept(team, id, input));
  decisionRoute("false-positive", ReasonBody, (team, id, input) =>
    findings.markFalsePositive(team, id, input),
  );
  decisionRoute("confirm-fix", ReasonBody, (team, id, input) =>
    findings.confirmFix(team, id, input),
  );
  decisionRoute("mark-moved", MarkMovedBody, (team, id, input) =>
    findings.markMoved(team, id, input),
  );
  decisionRoute("reopen", ReasonBody, (team, id, input) => findings.reopen(team, id, input));

  // A Proposal (story 4, ADR 0008): any person in the Team suggests accept or mark_false_positive, as themselves; a
  // Lead approves it (the decision is made as that Lead) or rejects it with a reason. Each answers the Proposal.
  findingsRoute(
    "/api/findings/:id/proposals",
    { role: "member", schema: ProposeBody, status: 201 },
    (team, id, body, requester): Promise<Proposal> =>
      findings.propose(team, id, { ...body, requester }),
  );
  findingsRoute(
    "/api/proposals/:id/approve",
    { role: "lead" },
    (team, id, _body, actor): Promise<Proposal> => findings.approveProposal(team, id, { actor }),
  );
  findingsRoute(
    "/api/proposals/:id/reject",
    { role: "lead", schema: ReasonBody },
    (team, id, body, actor): Promise<Proposal> =>
      findings.rejectProposal(team, id, { ...body, actor }),
  );

  // Any person in the Team reads every Finding of the session's Team (story 9). No filtering here: a Team's list is
  // small, and the Findings page filters it.
  app.get("/api/findings", requireRole("member"), async (c) => {
    const team = c.get("team");
    const list = await findings.list(team);
    return c.json({ team, findings: list } satisfies FindingsBody);
  });

  // Any person in the Team reads its Level and trend (story 10), Vouch's answer to "Are we ready for the audit?"
  // (spec #341, story 8) and the hook's and the Judge's activity (spec #225, story 12): the Overview. A read that throws
  // answers the logged 500, never part of an answer.
  app.get("/api/overview", requireRole("member"), async (c) => {
    const team = c.get("team");
    const numbers = await findings.overview(team, OVERVIEW_PERIOD_DAYS);
    const audit = await deps.audit.answer(team, new Date());
    const agentSessions = await deps.agentSessions.activity(team, OVERVIEW_PERIOD_DAYS);
    return c.json({
      team,
      // From the answer and counts in hand, so the Level and what the page shows can't disagree, each read once.
      level: teamLevel({ auditReady: auditReadyOfAnswer(audit), ...standardFacts(agentSessions) }),
      audit,
      agent_sessions: agentSessions,
      period_days: OVERVIEW_PERIOD_DAYS,
      ...numbers,
    } satisfies OverviewBody);
  });

  // Any person in the Team reads its pending Proposals, oldest first, each marked stale when its Finding has changed
  // since it was asked (story 3). Approving and rejecting stay a Lead's.
  app.get("/api/proposals", requireRole("member"), async (c) => {
    const team = c.get("team");
    const proposals = await findings.pendingProposals(team);
    return c.json({ team, proposals } satisfies ProposalsBody);
  });

  // Any person in the Team reads a Finding's history, oldest first.
  app.get("/api/findings/:id/history", requireRole("member"), async (c) => {
    try {
      const history = await findings.history(c.get("team"), idParam(c, FindingNotFound));
      return c.json({ history } satisfies HistoryBody);
    } catch (error) {
      return findingRefusal(c, error);
    }
  });

  // A Lead starts a Scan (story 2, ADR 0009): queued under the session's Team, as the session's person, with the
  // module's scanner's Rules, then the Scan Job is started with only the Scan's id and Team. A Team's 11th start in an
  // hour writes nothing and starts nothing.
  app.post("/api/scans", requireRole("lead"), async (c) => {
    // A body that isn't JSON parses as undefined, which the schema refuses.
    const parsed = StartScanBody.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return c.json({ error: refusedBody(parsed.error) }, 400);
    const { module, assets } = parsed.data;
    const scanner = deps.scanners[module];
    if (scanner === undefined) {
      return c.json(
        { error: `module: ${module} has no scanner here, so it can't be scanned` },
        400,
      );
    }
    if (deps.startScanJob === undefined) return c.json({ error: "Scans aren't set up here" }, 503);
    const team = c.get("team");
    // Only the Team's own Assets, such as Guard's Repo Assets (story 15): another Team's are refused like any other,
    // in the module's own words.
    const refused = await deps.assetChecks[module]?.(team, assets);
    if (refused !== undefined) return c.json({ error: refused }, 400);

    const outcome = await startScan(
      { scans: deps.scans, startScanJob: deps.startScanJob, logger },
      team,
      { module, assets, rules: [...scanner.rules], requestedBy: c.get("session").userId },
    );
    switch (outcome.kind) {
      case "rate_limited":
        c.header("Retry-After", String(outcome.retryAfterSeconds));
        return c.json({ error: `A Team starts at most ${SCANS_PER_HOUR} Scans an hour` }, 429);
      case "start_failed":
        return c.json({ error: "The Scan couldn't be started" }, 502);
      case "started":
      case "start_unknown":
        // An unknown start leaves the Scan queued: the Lead follows it rather than start another.
        return c.json(outcome.scan satisfies ScanBody, 202);
    }
  });

  // Any person in the Team reads one of its Scans, to follow its state. An id that can be no stored one is no Scan.
  app.get("/api/scans/:id", requireRole("member"), async (c) => {
    const id = pathId(c.req.param("id"));
    const scan = id === undefined ? undefined : await deps.scans.get(c.get("team"), id);
    if (scan === undefined) return c.json({ error: "No such Scan" }, 404);
    return c.json(scan satisfies ScanBody);
  });

  // Creating a Team (spec #845): any signed-in person, with or without a Team already (story 10), so signIn alone.
  app.post("/api/teams", async (c) => {
    const session = await signIn(c);
    if (session instanceof Response) return session;
    return deps.teamCreation.answer(c, session);
  });

  // Deleting the Team (#1725): any Admin, after typing its name.
  app.delete("/api/team", requireRole("admin"), (c) =>
    deps.deletion.deleteTeam(c, { team: c.get("team"), userId: c.get("session").userId }),
  );

  // Deleting your own account (#1725): anyone signed in, in a Team or not, so signIn alone.
  app.delete("/api/me", async (c) => {
    const session = await signIn(c);
    if (session instanceof Response) return session;
    return deps.deletion.deleteAccount(c, session);
  });

  // Feedback (#1712): any signed-in person, in a Team or not, so signIn alone; the body is bounded after the sign-in
  // and before it's read. Reading and deleting answer 404 to everyone but an Operator, which the Feedback module
  // decides, and to a request that isn't signed in too, so neither route shows it's there.
  const feedbackSender: MiddlewareHandler<AppEnv> = async (c, next) => {
    const session = await signIn(c);
    if (session instanceof Response) return session;
    c.set("session", session);
    await next();
  };
  const feedbackBounded = bodyLimit({
    maxSize: FEEDBACK_BODY_MAX_BYTES,
    onError: (c) => c.json({ error: FEEDBACK_TOO_LONG }, 413),
  });
  app.post("/api/feedback", feedbackSender, feedbackBounded, (c) =>
    deps.feedback.send(c, c.get("session")),
  );

  /** The session, or null for a request signIn refused (401, or 429 held back), with its Retry-After taken off. */
  async function feedbackReader(c: Context<AppEnv>): Promise<Session | null> {
    const session = await signIn(c);
    if (!(session instanceof Response)) return session;
    c.header("Retry-After", undefined);
    return null;
  }

  app.get("/api/feedback", async (c) => {
    const session = await feedbackReader(c);
    if (session === null) return c.json(FEEDBACK_NOT_FOUND, 404);
    return deps.feedback.list(c, session);
  });

  app.delete("/api/feedback/:id", async (c) => {
    const session = await feedbackReader(c);
    if (session === null) return c.json(FEEDBACK_NOT_FOUND, 404);
    return deps.feedback.remove(c, session, pathId(c.req.param("id")));
  });

  for (const mountModule of deps.moduleRoutes) mountModule(app, requireRole);
  mount?.(app, requireRole);

  app.all("/api/*", (c) => c.json({ error: "Not found" }, 404));

  if (deps.dashboardDir !== undefined) {
    // The page's preview-card tags carry the request's origin (#1566), on `/` and on every route the page answers.
    app.use(fillOwnOrigin());
    app.use(serveStatic({ root: deps.dashboardDir, onFound: noteServedFile }));
    // Any other page is a dashboard route, which the dashboard's index.html handles. A missing asset or any path
    // with a file extension is a missing file: it stays a 404, not the page.
    const indexHtml = serveStatic({
      root: deps.dashboardDir,
      path: "index.html",
      onFound: noteServedFile,
    });
    app.get(async (c, next) => {
      if (c.req.path.startsWith("/assets/") || /\.[^/]+$/.test(c.req.path)) return next();
      return indexHtml(c, next);
    });
  }

  app.notFound((c) => c.json({ error: "Not found" }, 404));

  app.onError((error, c) => {
    logger.error("unhandled error", { method: c.req.method, path: c.req.path, error });
    return c.json({ error: "Internal server error" }, 500);
  });

  return app;
}
