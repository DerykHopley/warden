// Clerk's Backend API as the browser tests' server sees it (spec #561, stories 1 and 3). This module only defines the
// fake and runs nothing: `fake-clerk-preload.ts`, loaded with `--import` into the server (the global setup's
// NODE_OPTIONS), installs it there, in place of `globalThis.fetch` for https://api.clerk.com, passing every other
// address on. No test reaches the real Clerk.
//
// It answers the calls the server's Clerk seam (`clerkOrganizations`) makes for invitations, in the wire format
// Clerk's SDK reads (snake_case, each item naming its `object`):
// - creating an invitation: an id, and the invitation kept in memory for as long as the process runs;
// - listing an Organization's invitations: the ones kept, with their created-at times (what the hourly limit counts),
//   only those with a `status` asked for when the list names any (an Admin's pending invitations, story 2);
// - revoking an invitation: a pending one becomes revoked; one the Organization doesn't hold answers 404, as Clerk's
//   `resource_not_found`, and one already revoked 400;
// - an Organization's membership list for one user: for `KAREN`, one membership carrying the `public_metadata` of the
//   last invitation sent to her email in that Organization, which stages her accepting it (Clerk copies an accepted
//   invitation's publicMetadata to the membership); for anyone else in that Team's people (below), or for Karen before
//   she's invited, one `org:member` membership with empty `public_metadata`, so a first visit joins as a Member; for
//   anyone outside the Team's people, no memberships, so a first visit opens no Team (#612);
// - an Organization's whole membership list (no user filter, what a People read checks the Team's rows against): one
//   membership for each of that Team's people, as the global setup hands them over (`E2E_FAKE_CLERK_PEOPLE`, an
//   Organization id to its people's user ids), so every People read keeps everyone the global setup opened;
// - a user's Discord OAuth token (`GET /v1/users/<id>/oauth_access_tokens/oauth_discord`, what the Discord check reads,
//   #855): for each of the Discord fake's people (`STAGED_PEOPLE`, both casts) with a token, a one-item page of it and
//   its scopes; for one without, an empty page, as Clerk answers someone who never signed in with Discord; anyone
//   else, 404, as Clerk's `resource_not_found` for a user it doesn't hold. A copy of one of them (their user id, then
//   `COPY_OF` and any suffix) is answered as they are. The token is in the answer only, never in the log;
// - creating an Organization (`POST /v1/organizations`, what `POST /api/teams` makes, spec #845): a new id that holds
//   its name (`createdOrganizationName` reads it back, for the browser stand-in's switch), kept in memory, with its
//   `created_by` user as its one `org:admin` member in every membership read from then on;
// - reading one Organization (`GET /v1/organizations/<id>`, the name a Team's delete checks, #1725): one created here,
//   with its name; any other answers 404, as Clerk's `resource_not_found`;
// - deleting an Organization (`DELETE /v1/organizations/<id>`): one created here goes, and Clerk's deleted object
//   answers; any other answers 404, as Clerk's `resource_not_found`;
// - a user's memberships in every Organization (`GET /v1/users/<id>/organization_memberships`, what an account's delete
//   reads its Teams from, #1725): one for each Organization whose people hold them, as each Organization's membership
//   list by user id answers it;
// - deleting a user (`DELETE /v1/users/<id>`, #1725): Clerk's deleted object answers, and the user is in no
//   membership list from then on;
// - a session (`GET /v1/sessions/<id>`, what Team creation asks of a pending session, #939): pending on the
//   choose-organization task, the only task a browser test stages;
// - the user list by user id (`GET /v1/users?user_id=…`, what the Feedback page reads a sender's email from, #1712):
//   the Feedback tests' people (`EDITH`, `KLARA`) asked for, each with their one email as the primary.
// A user id written to the file `E2E_FAKE_CLERK_LEFT` names (one a line) has left: it's left out of every membership
// list from then on (story 4). A line `<organization id> <user id>` written to the file `E2E_FAKE_CLERK_JOINED` names
// has joined: that user is one more `org:member` of that Organization from then on (#1725). Any other call answers 501, so a test that starts making one fails loudly rather than
// reaching Clerk. Each call is appended to the file `E2E_FAKE_CLERK_LOG` names (when set) as one JSON line of its
// method, path (with its query) and JSON body, never its headers, so never its secret key. Only `node:` modules are
// imported, and the Discord fake, which imports only them: Node loads this file as it is, types stripped.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { STAGED_PEOPLE } from "./fake-discord.ts";

/** One call the fake answered, as it logs it. `body` is the request's JSON body, or null when it had none. */
export type Logged = { method: string; path: string; body: unknown };

/**
 * The person the invitation tests invite (e2e/invitation.spec.ts): in Ivy's people (`session.ts`), but never opened by
 * the global setup, so her first visit is the test's.
 */
export const KAREN = {
  userId: "user_e2e_karen",
  firstName: "Karen",
  lastName: "Spärck Jones",
  email: "karen@ivy.test",
};

/** The people whose membership carries an accepted invitation, by user id: their email. */
const INVITED_PEOPLE = new Map([[KAREN.userId, KAREN]]);

/**
 * The Feedback tests' people (e2e/feedback.spec.ts, #1712), both in no Team: Edith, the e2e server's one Operator
 * (`WARDEN_OPERATORS`), and Klara, who sends Feedback and lets the Operators contact her. Their Feedback is that file's
 * alone.
 */
export const EDITH = {
  userId: "user_e2e_edith",
  firstName: "Edith",
  lastName: "Clarke",
  email: "edith@operators.test",
};
export const KLARA = {
  userId: "user_e2e_klara",
  firstName: "Klara",
  lastName: "Klein",
  email: "klara@senders.test",
};

/** The people Clerk's user list names, by user id: what the Feedback page reads a sender's email from. */
const LISTED_PEOPLE = new Map([EDITH, KLARA].map((person) => [person.userId, person]));

const CLERK_HOST = "api.clerk.com";
const ON_ORGANIZATION = /^\/v1\/organizations\/([^/]+)\/(invitations|memberships)$/;
const ON_INVITATION_REVOKE = /^\/v1\/organizations\/([^/]+)\/invitations\/([^/]+)\/revoke$/;
const ON_DISCORD_TOKEN = /^\/v1\/users\/([^/]+)\/oauth_access_tokens\/oauth_discord$/;
const ON_ONE_ORGANIZATION = /^\/v1\/organizations\/([^/]+)$/;
const ON_USER_MEMBERSHIPS = /^\/v1\/users\/([^/]+)\/organization_memberships$/;
const ON_ONE_USER = /^\/v1\/users\/([^/]+)$/;
const ON_SESSION = /^\/v1\/sessions\/([^/]+)$/;

/** A created Organization's id: when the fake started and its count (so no run reuses one), then its name. */
const CREATED_ID = /^org_e2e_new_\d+_\d+_(.+)$/;

/** The name an Organization the fake created was given, read back from its id; null for any other id. */
export function createdOrganizationName(id: string): string | null {
  const [, name] = CREATED_ID.exec(id) ?? [];
  return name === undefined ? null : Buffer.from(name, "base64url").toString("utf8");
}

/** An Organization the fake created. */
type Created = { id: string; name: string; createdBy: string; createdAt: number };

/** A created Organization as Clerk's SDK reads one. */
const organizationJson = ({ id, name, createdBy, createdAt }: Created) => ({
  object: "organization",
  id,
  name,
  slug: id,
  image_url: "",
  has_image: false,
  public_metadata: {},
  private_metadata: {},
  max_allowed_memberships: 0,
  admin_delete_enabled: true,
  members_count: 1,
  created_by: createdBy,
  created_at: createdAt,
  updated_at: createdAt,
});

/**
 * What joins a staged person's user id to a copy's suffix: a test signing in as `<userId>${COPY_OF}<suffix>` is its own
 * copy of them, so the token reads under that id are its calls alone, also under `--repeat-each` (#1012).
 */
export const COPY_OF = "_copy_";

/** Clerk's answer for a user's Discord OAuth token, in its wire format: a page of `oauth_access_token` items. */
function discordTokenAnswer(userId: string): Response {
  const [staged] = userId.split(COPY_OF);
  const person = STAGED_PEOPLE.find((p) => p.userId === staged);
  if (person === undefined) return refuse(404, "resource_not_found", "not found");
  const data =
    person.token === null
      ? []
      : [
          {
            object: "oauth_access_token",
            external_account_id: `eac_e2e_${userId}`,
            provider: "oauth_discord",
            token: person.token,
            public_metadata: {},
            label: null,
            scopes: person.scopes,
          },
        ];
  return json(200, { data, total_count: data.length });
}

type Invitation = {
  id: string;
  emailAddress: string;
  organizationId: string;
  role: string;
  publicMetadata: Record<string, unknown>;
  createdAt: number;
  /** Pending until revoked (accepting is staged by the membership list, and leaves it pending here). */
  status: "pending" | "revoked";
};

// Clerk's SDK reads a body only when its Content-Type is `application/json`, as `Response.json` sends it.
const json = (status: number, body: unknown) => Response.json(body, { status });

const refuse = (status: number, code: string, message: string) =>
  json(status, { errors: [{ code, message, long_message: message }] });

/** A listed person as Clerk's SDK reads a user: their one email address, which is their primary. */
const userJson = (person: typeof EDITH) => ({
  object: "user",
  id: person.userId,
  first_name: person.firstName,
  last_name: person.lastName,
  primary_email_address_id: `idn_e2e_${person.userId}`,
  email_addresses: [
    {
      object: "email_address",
      id: `idn_e2e_${person.userId}`,
      email_address: person.email,
      verification: null,
      linked_to: [],
    },
  ],
  created_at: 0,
  updated_at: 0,
});

const invitationJson = (invitation: Invitation) => ({
  object: "organization_invitation",
  id: invitation.id,
  email_address: invitation.emailAddress,
  role: invitation.role,
  role_name: invitation.role === "org:admin" ? "Admin" : "Member",
  organization_id: invitation.organizationId,
  status: invitation.status,
  public_metadata: invitation.publicMetadata,
  private_metadata: {},
  url: null,
  created_at: invitation.createdAt,
  updated_at: invitation.createdAt,
  expires_at: invitation.createdAt + 30 * 24 * 3600 * 1000,
});

/** One membership, with the nested objects Clerk's SDK reads. */
type Membership = {
  id: string;
  organizationId: string;
  role: string;
  publicMetadata: Record<string, unknown>;
  createdAt: number;
  person: Pick<typeof KAREN, "userId"> & Partial<typeof KAREN>;
};

const membershipJson = ({
  id,
  organizationId,
  role,
  publicMetadata,
  createdAt,
  person,
}: Membership) => ({
  object: "organization_membership",
  id,
  role,
  permissions: [],
  public_metadata: publicMetadata,
  private_metadata: {},
  created_at: createdAt,
  updated_at: createdAt,
  organization: {
    object: "organization",
    id: organizationId,
    name: createdOrganizationName(organizationId) ?? organizationId,
    slug: organizationId,
    image_url: "",
    has_image: false,
    public_metadata: {},
    private_metadata: {},
    max_allowed_memberships: 0,
    admin_delete_enabled: false,
    members_count: 0,
    created_by: "",
    created_at: createdAt,
    updated_at: createdAt,
  },
  public_user_data: {
    user_id: person.userId,
    identifier: person.email ?? "",
    first_name: person.firstName ?? null,
    last_name: person.lastName ?? null,
    image_url: "",
    has_image: false,
  },
});

/** The membership an accepted `invitation` makes for `person`. */
const acceptedMembership = (invitation: Invitation, person: typeof KAREN): Membership => ({
  id: `orgmem_${invitation.id}`,
  organizationId: invitation.organizationId,
  role: invitation.role,
  publicMetadata: invitation.publicMetadata,
  createdAt: invitation.createdAt,
  person,
});

/** The lines written to the file `file` names, trimmed, blanks left out: none when there's no such file. */
function linesOf(file: string | undefined): string[] {
  if (!file || !existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

/** The user ids written to the file `left` names, one a line. */
const leftIds = (left: string | undefined) => new Set(linesOf(left));

/** The user ids the file `joined` names as having joined `organizationId`, one `<organization id> <user id>` a line. */
const joinedTo = (joined: string | undefined, organizationId: string) =>
  linesOf(joined).flatMap((line) => {
    const [organization, userId] = line.split(/\s+/);
    return organization === organizationId && userId !== undefined ? [userId] : [];
  });

/** The request's JSON body, or null when it has none. */
async function bodyOf(request: Request): Promise<unknown> {
  const text = await request.text();
  return text === "" ? null : (JSON.parse(text) as unknown);
}

/** The page of `items` a list request asks for, by its `offset` and `limit` (Clerk's default limit is 10). */
function pageOf<T>(url: URL, items: T[]): T[] {
  const offset = Number(url.searchParams.get("offset") ?? 0);
  const limit = Number(url.searchParams.get("limit") ?? 10);
  return items.slice(offset, offset + limit);
}

/**
 * A fake of Clerk's Backend API, as a handler from a request to its answer, with its own invitations. Each request
 * is logged to the file `log` names, when given, before it's answered. `people` is each Organization's people, by
 * user id, for its whole membership list; each user id in the file `left` names is left out of every list, and each
 * line `<organization id> <user id>` in the file `joined` names adds that user to that Organization's people.
 */
export function createFakeClerk({
  log,
  people = {},
  left,
  joined,
}: {
  log?: string | undefined;
  people?: Record<string, string[]>;
  left?: string | undefined;
  joined?: string | undefined;
} = {}) {
  const invitations: Invitation[] = [];
  const created = new Map<string, Created>();
  /** The users deleted here: in no membership list from then on. */
  const deletedUsers = new Set<string>();
  let creations = 0;
  const startedAt = Date.now();

  /** A created Organization's creator, its Admin; undefined for any other. */
  const creatorOf = (organizationId: string) => created.get(organizationId)?.createdBy;

  /**
   * Organization `organizationId`'s people as Clerk lists them now: a created one's creator, or the people the global
   * setup handed over, then whoever joined it, without anyone who left or was deleted.
   */
  const teamPeople = (organizationId: string) => {
    const creator = creatorOf(organizationId);
    const gone = leftIds(left);
    return [
      ...(creator === undefined ? (people[organizationId] ?? []) : [creator]),
      ...joinedTo(joined, organizationId),
    ].filter((id) => !gone.has(id) && !deletedUsers.has(id));
  };

  const teamMembership = (organizationId: string, id: string) =>
    membershipJson({
      id: `orgmem_e2e_${organizationId}_${id}`,
      organizationId,
      role: id === creatorOf(organizationId) ? "org:admin" : "org:member",
      publicMetadata: {},
      createdAt: startedAt,
      person: { userId: id },
    });

  /**
   * `userId`'s memberships in Organization `organizationId`, none or one: for `KAREN`, the one her last invitation
   * there makes; for anyone else in its people, theirs.
   */
  const membershipsIn = (organizationId: string, userId: string) => {
    if (leftIds(left).has(userId) || deletedUsers.has(userId)) return [];
    const person = INVITED_PEOPLE.get(userId);
    const last = invitations.findLast(
      (i) => i.organizationId === organizationId && i.emailAddress === person?.email,
    );
    if (person && last) return [membershipJson(acceptedMembership(last, person))];
    return teamPeople(organizationId).includes(userId)
      ? [teamMembership(organizationId, userId)]
      : [];
  };

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const body = await bodyOf(request);
    if (log) {
      const logged: Logged = { method: request.method, path: url.pathname + url.search, body };
      appendFileSync(log, `${JSON.stringify(logged)}\n`);
    }
    const [, organizationId = "", what] = ON_ORGANIZATION.exec(url.pathname) ?? [];

    if (request.method === "POST" && url.pathname === "/v1/organizations") {
      const sent = (body ?? {}) as Record<string, unknown>;
      const name = String(sent.name);
      creations += 1;
      const organization: Created = {
        id: `org_e2e_new_${startedAt}_${creations}_${Buffer.from(name).toString("base64url")}`,
        name,
        createdBy: String(sent.created_by),
        createdAt: Date.now(),
      };
      created.set(organization.id, organization);
      return json(200, organizationJson(organization));
    }

    const [, deleteId] = ON_ONE_ORGANIZATION.exec(url.pathname) ?? [];
    if (request.method === "GET" && deleteId !== undefined) {
      const organization = created.get(deleteId);
      if (organization === undefined) return refuse(404, "resource_not_found", "not found");
      return json(200, organizationJson(organization));
    }
    if (request.method === "DELETE" && deleteId !== undefined) {
      if (!created.delete(deleteId)) return refuse(404, "resource_not_found", "not found");
      return json(200, { object: "organization", id: deleteId, deleted: true });
    }

    if (request.method === "POST" && what === "invitations") {
      const sent = (body ?? {}) as Record<string, unknown>;
      const invitation: Invitation = {
        id: `orginv_e2e_${invitations.length + 1}`,
        emailAddress: String(sent.email_address),
        organizationId,
        role: String(sent.role),
        publicMetadata: (sent.public_metadata ?? {}) as Record<string, unknown>,
        createdAt: Date.now(),
        status: "pending",
      };
      invitations.push(invitation);
      return json(200, invitationJson(invitation));
    }

    const [, revokeOrganization, revokeId] = ON_INVITATION_REVOKE.exec(url.pathname) ?? [];
    if (request.method === "POST" && revokeOrganization !== undefined) {
      const invitation = invitations.find(
        (i) => i.organizationId === revokeOrganization && i.id === revokeId,
      );
      if (!invitation) return refuse(404, "resource_not_found", "not found");
      if (invitation.status !== "pending") {
        return refuse(400, "organization_invitation_revoked_code", "already revoked");
      }
      invitation.status = "revoked";
      return json(200, invitationJson(invitation));
    }

    if (request.method === "GET" && what === "invitations") {
      // Clerk's SDK writes each status asked for as its own `status` parameter; none asked for lists every status.
      const statuses = url.searchParams.getAll("status");
      const mine = invitations.filter(
        (i) =>
          i.organizationId === organizationId &&
          (statuses.length === 0 || statuses.includes(i.status)),
      );
      return json(200, {
        data: pageOf(url, mine).map(invitationJson),
        total_count: mine.length,
      });
    }

    if (request.method === "GET" && what === "memberships") {
      const userId = url.searchParams.get("user_id");
      if (userId !== null) {
        const data = membershipsIn(organizationId, userId);
        return json(200, { data, total_count: data.length });
      }

      const all = teamPeople(organizationId);
      return json(200, {
        data: pageOf(url, all).map((id) => teamMembership(organizationId, id)),
        total_count: all.length,
      });
    }

    const [, membershipsOf] = ON_USER_MEMBERSHIPS.exec(url.pathname) ?? [];
    if (request.method === "GET" && membershipsOf !== undefined) {
      const organizationIds = [...new Set([...Object.keys(people), ...created.keys()])];
      const data = organizationIds.flatMap((id) => membershipsIn(id, membershipsOf));
      return json(200, { data: pageOf(url, data), total_count: data.length });
    }

    const [, deleteUserId] = ON_ONE_USER.exec(url.pathname) ?? [];
    if (request.method === "DELETE" && deleteUserId !== undefined) {
      deletedUsers.add(deleteUserId);
      return json(200, { object: "user", id: deleteUserId, deleted: true });
    }

    const [, discordUser] = ON_DISCORD_TOKEN.exec(url.pathname) ?? [];
    if (request.method === "GET" && discordUser !== undefined)
      return discordTokenAnswer(discordUser);

    // Clerk's user list by user id (`getUserListWithoutCount`, the Feedback page's sender emails, #1712): a bare array,
    // as Clerk answers it, of each asked-for person it holds, with their one email as the primary; anyone else is left
    // out, as Clerk leaves out an id it doesn't hold.
    if (request.method === "GET" && url.pathname === "/v1/users") {
      const asked = url.searchParams.getAll("user_id");
      return json(
        200,
        asked.flatMap((id) => {
          const person = LISTED_PEOPLE.get(id);
          return person === undefined ? [] : [userJson(person)];
        }),
      );
    }

    const [, sessionId] = ON_SESSION.exec(url.pathname) ?? [];
    if (request.method === "GET" && sessionId !== undefined) {
      return json(200, {
        object: "session",
        id: sessionId,
        status: "pending",
        tasks: [{ key: "choose-organization" }],
      });
    }

    return refuse(501, "e2e_not_faked", `${request.method} ${url.pathname}`);
  };
}

/** `globalThis.fetch` with `handle` answering Clerk's Backend API, and every other address passed on. */
export function fakeFetch(
  handle: (request: Request) => Promise<Response>,
  passOn: typeof fetch,
): typeof fetch {
  return async (input, init) => {
    // Read without building a Request: one built from a Request would use up the body passed on.
    const address = input instanceof Request ? input.url : String(input);
    return new URL(address).hostname === CLERK_HOST
      ? handle(new Request(input, init))
      : passOn(input, init);
  };
}

/** Every call the server's Clerk fake has logged so far (`E2E_FAKE_CLERK_LOG`), in the order it answered them. */
export function logged(): Logged[] {
  const log = process.env.E2E_FAKE_CLERK_LOG;
  if (!log) throw new Error("E2E_FAKE_CLERK_LOG is unset: run the browser tests with `pnpm e2e`");
  return readFileSync(log, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Logged);
}

/** The create calls the fake logged for `emailAddress` in the Organization `teamId`. */
export const invitationsTo = (teamId: string, emailAddress: string) =>
  logged().filter(
    (call) =>
      call.method === "POST" &&
      call.path === `/v1/organizations/${teamId}/invitations` &&
      (call.body as { email_address?: unknown } | null)?.email_address === emailAddress,
  );
