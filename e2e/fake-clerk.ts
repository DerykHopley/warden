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
//   Organization id to its people's user ids), so every People read keeps everyone the global setup opened.
// A user id written to the file `E2E_FAKE_CLERK_LEFT` names (one a line) has left: it's left out of every membership
// list from then on (story 4). Any other call answers 501, so a test that starts making one fails loudly rather than
// reaching Clerk. Each call is appended to the file `E2E_FAKE_CLERK_LOG` names (when set) as one JSON line of its
// method, path (with its query) and JSON body, never its headers, so never its secret key. Only `node:` modules are
// imported: Node loads this file as it is, types stripped.
import { appendFileSync, existsSync, readFileSync } from "node:fs";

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

const CLERK_HOST = "api.clerk.com";
const ON_ORGANIZATION = /^\/v1\/organizations\/([^/]+)\/(invitations|memberships)$/;
const ON_INVITATION_REVOKE = /^\/v1\/organizations\/([^/]+)\/invitations\/([^/]+)\/revoke$/;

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
    name: organizationId,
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

/** The user ids written to the file `left` names, one a line: none when there's no such file. */
function leftIds(left: string | undefined): Set<string> {
  if (!left || !existsSync(left)) return new Set();
  return new Set(
    readFileSync(left, "utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== ""),
  );
}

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
 * user id, for its whole membership list; each user id in the file `left` names is left out of every list.
 */
export function createFakeClerk({
  log,
  people = {},
  left,
}: {
  log?: string | undefined;
  people?: Record<string, string[]>;
  left?: string | undefined;
} = {}) {
  const invitations: Invitation[] = [];
  const startedAt = Date.now();

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const body = await bodyOf(request);
    if (log) {
      const logged: Logged = { method: request.method, path: url.pathname + url.search, body };
      appendFileSync(log, `${JSON.stringify(logged)}\n`);
    }
    const [, organizationId = "", what] = ON_ORGANIZATION.exec(url.pathname) ?? [];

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
      const gone = leftIds(left);
      const userId = url.searchParams.get("user_id");
      const teamMembership = (id: string) =>
        membershipJson({
          id: `orgmem_e2e_${organizationId}_${id}`,
          organizationId,
          role: "org:member",
          publicMetadata: {},
          createdAt: startedAt,
          person: { userId: id },
        });
      if (userId !== null) {
        const person = INVITED_PEOPLE.get(userId);
        const last = invitations.findLast(
          (i) => i.organizationId === organizationId && i.emailAddress === person?.email,
        );
        const inTeam = (people[organizationId] ?? []).includes(userId);
        const data = gone.has(userId)
          ? []
          : person && last
            ? [membershipJson(acceptedMembership(last, person))]
            : inTeam
              ? [teamMembership(userId)]
              : [];
        return json(200, { data, total_count: data.length });
      }

      const all = (people[organizationId] ?? []).filter((id) => !gone.has(id));
      return json(200, {
        data: pageOf(url, all).map(teamMembership),
        total_count: all.length,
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
