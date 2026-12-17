// Fakes Warden's server for the dashboard's tests: each route answers what the test gives it.
import type { Role } from "@warden/contracts";
import { onTestFinished, vi } from "vitest";

export const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });

/** A 204: no body, as a delete answers. */
export const noContent = () => new Response(null, { status: 204 });

/** The server's 409 body for an Organization with no Team row, as it wasn't created on Warden (#859), word for word. */
export const TEAM_NOT_CREATED = {
  error: "This Team wasn't created on Warden: create your own Team, or ask for an Invitation",
  code: "team_not_opened",
};

type Answer = Response | Promise<Response>;

export type Routes = {
  me?: () => Answer;
  /** GET /api/me/first-day: whether the first-day section is hidden, and the Team's Privacy tier. */
  firstDay?: () => Answer;
  /** PUT /api/me/first-day, with the parsed body. */
  setFirstDay?: (body: unknown) => Answer;
  /** GET /api/me/first-day/start: each check every Role's first day needs (`FirstDayStartBody`, #945, #1336). */
  firstDayStart?: () => Answer;
  /** GET /api/me/pseudonym: the person's own link in their Team, or null. */
  pseudonymLink?: () => Answer;
  /** PUT /api/me/pseudonym, with the parsed body. */
  claimPseudonym?: (body: unknown) => Answer;
  /** GET /api/me/sessions: the person's own Agent sessions and the Findings on them. */
  mySessions?: () => Answer;
  /** GET /api/me/laptop-profile: whether the person has a Laptop profile in their Team (#910). */
  myLaptopProfile?: () => Answer;
  /** POST /api/me/device-codes/approve, with the parsed body: a laptop's user code, approved by the person. */
  approveDeviceCode?: (body: unknown) => Answer;
  members?: () => Answer;
  /** POST /api/teams, with the parsed body: a new Team for the person (spec #845). */
  createTeam?: (body: unknown) => Answer;
  findings?: () => Answer;
  proposals?: () => Answer;
  overview?: () => Answer;
  githubApp?: () => Answer;
  repos?: () => Answer;
  /** GET /api/guard/coverage: what the Team's last Guard Scan checked (spec #1275, story 10). */
  guardCoverage?: () => Answer;
  /** GET /api/github/installations: the Team's linked read-only installations (#413). */
  installations?: () => Answer;
  /** POST /api/github/installations, with the parsed body. */
  linkInstallation?: (body: unknown) => Answer;
  /** GET /api/github/write-app: the write app's slug and client id. */
  writeApp?: () => Answer;
  /** GET /api/github/write-grant: the Team's write grants. */
  writeGrant?: () => Answer;
  /** POST /api/github/write-installations, with the parsed body. */
  grantWrite?: (body: unknown) => Answer;
  /** POST /api/scans, with the parsed body. */
  startScan?: (body: unknown) => Answer;
  products?: () => Answer;
  /** GET /api/patch/frameworks. */
  frameworks?: () => Answer;
  /** GET /api/patch/findings/:id/assessment, with the Finding id. */
  assessment?: (id: string) => Answer;
  /** GET /api/guard/findings/:id/fix-pr, with the Finding id: whether it's fixable, and its Fix PR. */
  fixPr?: (id: string) => Answer;
  /** POST /api/guard/findings/:id/fix-pr, with the Finding id and the parsed body (none: undefined). */
  openFixPr?: (id: string, body: unknown) => Answer;
  /** GET /api/guard/findings/:id/session, with the Finding id: its Agent session's record. */
  sessionRecord?: (id: string) => Answer;
  /** POST /api/products (id null) or PUT /api/products/:id, with the Product id and the parsed body. */
  saveProduct?: (id: string | null, body: unknown) => Answer;
  /** DELETE /api/products/:id, with the Product id. */
  deleteProduct?: (id: string) => Answer;
  /** PUT /api/team/members/:userId/role, with the user id and the parsed body. */
  changeRole?: (userId: string, body: unknown) => Answer;
  /** POST /api/team/invitations, with the parsed body. */
  invite?: (body: unknown) => Answer;
  /** GET /api/team/invitations: the Team's pending invitations (Admin only). */
  invitations?: () => Answer;
  /** DELETE /api/team/invitations/:invitationId, with the invitation id. */
  revokeInvitation?: (invitationId: string) => Answer;
  /**
   * GET /api/team/pseudonym-links: who in the Team has linked a laptop, when and whether it's verified, and the pending
   * claims (Admin only; `PseudonymLinksBody`, so a fake body carries `verified` and `claims`, #848).
   */
  pseudonymLinks?: () => Answer;
  /** DELETE /api/team/members/:userId/pseudonym, with the user id. */
  clearPseudonymLink?: (userId: string) => Answer;
  /** POST /api/team/members/:userId/pseudonym-claim: an Admin confirms that person's pending claim (#848), with the user id. */
  confirmPseudonymClaim?: (userId: string) => Answer;
  /**
   * POST /api/findings/:id/<action> (accept, false-positive, confirm-fix, mark-moved, reopen, proposals), with the
   * Finding id, the action and the parsed body.
   */
  findingAction?: (id: string, action: string, body: unknown) => Answer;
  /** POST /api/proposals/:id/<approve or reject>, with the Proposal id, the action and the parsed body (none: undefined). */
  proposalAction?: (id: string, action: string, body: unknown) => Answer;
  /** GET /api/vouch/catalogues: every Catalogue Warden has, as the Team sees it. */
  catalogues?: () => Answer;
  /** PUT /api/vouch/catalogues/:id, with the Catalogue id and the parsed body. */
  switchCatalogue?: (id: string, body: unknown) => Answer;
  /** GET /api/vouch/catalogues/:id/controls/:ref, with the Catalogue id and the Control's ref. */
  control?: (catalogue: string, ref: string) => Answer;
  /** POST /api/vouch/catalogues/:id/controls/:ref/reviews, with the Catalogue id, the Control's ref and the parsed body. */
  review?: (catalogue: string, ref: string, body: unknown) => Answer;
  /** GET /api/hook: the Team's hook settings (story 7), never a token. */
  hook?: () => Answer;
  /** POST /api/hook/token: issues or rotates the Team's hook token. */
  issueHookToken?: () => Answer;
  /** PUT /api/hook/privacy-tier, with the parsed body. */
  setPrivacyTier?: (body: unknown) => Answer;
  /** GET /api/judge/model: the Team's own Judge model, or null (spec #225, story 10). */
  judgeModel?: () => Answer;
  /** PUT /api/judge/model, with the parsed body: sets the Team's own model, or clears it with null. */
  setJudgeModel?: (body: unknown) => Answer;
  /** GET /api/team/laptop-profiles: the Team's Laptop profiles and who has each (Admin only, #807). */
  laptopProfiles?: () => Answer;
  /** POST /api/team/laptop-profiles (id null) or PUT /api/team/laptop-profiles/:id, with the id and the parsed body. */
  saveLaptopProfile?: (id: string | null, body: unknown) => Answer;
  /** POST /api/team/laptop-profiles/:id/standing-acceptances, with the profile id and the parsed body (#842). */
  setStandingAcceptance?: (profileId: string, body: unknown) => Answer;
  /** PUT /api/team/members/:userId/laptop-profile: an Admin gives a person a Laptop profile, or takes it (#818). */
  assignLaptopProfile?: (userId: string, body: unknown) => Answer;
  /** GET /api/team/devices: the Team's Devices (a Lead or an Admin, story 8; #896). */
  devices?: () => Answer;
  /** PUT /api/team/devices/:id/kind: an Admin changes a Device's kind, with the Device's id and the parsed body. */
  changeDeviceKind?: (id: string, body: unknown) => Answer;
  /** POST /api/chat/answers, with the parsed body and the request's signal: Ask Warden's answer (spec #1072). */
  chatAnswer?: (body: unknown, signal: AbortSignal | undefined) => Answer;
  /** GET /api/chat/conversation: the person's latest conversation in the Team (story 6). */
  chatConversation?: () => Answer;
  /** POST /api/chat/conversations: New chat. */
  newChat?: () => Answer;
  /** DELETE /api/chat/conversations: Clear chat. */
  clearChat?: () => Answer;
  /** POST /api/feedback, with the parsed body: a piece of Feedback from the Feedback button (#1712). */
  sendFeedback?: (body: unknown) => Answer;
  /** GET /api/feedback: every piece, to an Operator (#1712). */
  feedback?: () => Answer;
  /** DELETE /api/feedback/:id, with the piece's id. */
  deleteFeedback?: (id: string) => Answer;
  /** DELETE /api/team, with the parsed body: an Admin deletes the Team after typing its name (#1725). */
  deleteTeam?: (body: unknown) => Answer;
  /** DELETE /api/me, with the parsed body: the person deletes their own account (#1725). */
  deleteAccount?: (body: unknown) => Answer;
};

const sentBody = (init: RequestInit | undefined): unknown =>
  init?.body === undefined ? undefined : JSON.parse(String(init.body));

export const fetchMock = vi.fn<typeof fetch>();

/** Answers each request from `routes`; a route the test didn't give is a test failure, not a silent 404. */
export function serve(routes: Routes) {
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url === "/api/me" && method === "GET" && routes.me) return routes.me();
    if (url === "/api/me" && method === "DELETE" && routes.deleteAccount) {
      return routes.deleteAccount(sentBody(init));
    }
    if (url === "/api/team" && method === "DELETE" && routes.deleteTeam) {
      return routes.deleteTeam(sentBody(init));
    }
    if (url === "/api/me/first-day" && method === "GET" && routes.firstDay)
      return routes.firstDay();
    if (url === "/api/me/first-day" && method === "PUT" && routes.setFirstDay) {
      return routes.setFirstDay(sentBody(init));
    }
    if (url === "/api/me/first-day/start" && method === "GET" && routes.firstDayStart) {
      return routes.firstDayStart();
    }
    if (url === "/api/me/pseudonym" && method === "GET" && routes.pseudonymLink) {
      return routes.pseudonymLink();
    }
    if (url === "/api/me/pseudonym" && method === "PUT" && routes.claimPseudonym) {
      return routes.claimPseudonym(sentBody(init));
    }
    if (url === "/api/me/sessions" && method === "GET" && routes.mySessions) {
      return routes.mySessions();
    }
    if (url === "/api/me/laptop-profile" && method === "GET" && routes.myLaptopProfile) {
      return routes.myLaptopProfile();
    }
    if (url === "/api/me/device-codes/approve" && method === "POST" && routes.approveDeviceCode) {
      return routes.approveDeviceCode(sentBody(init));
    }
    if (url === "/api/team/members" && method === "GET" && routes.members) return routes.members();
    if (url === "/api/teams" && method === "POST" && routes.createTeam) {
      return routes.createTeam(sentBody(init));
    }
    if (url === "/api/findings" && method === "GET" && routes.findings) return routes.findings();
    if (url === "/api/proposals" && method === "GET" && routes.proposals) return routes.proposals();
    if (url === "/api/overview" && method === "GET" && routes.overview) return routes.overview();
    if (url === "/api/github/app" && method === "GET" && routes.githubApp) {
      return routes.githubApp();
    }
    if (url === "/api/repos" && method === "GET" && routes.repos) return routes.repos();
    if (url === "/api/guard/coverage" && method === "GET" && routes.guardCoverage) {
      return routes.guardCoverage();
    }
    if (url === "/api/github/installations" && method === "GET" && routes.installations) {
      return routes.installations();
    }
    if (url === "/api/github/installations" && method === "POST" && routes.linkInstallation) {
      return routes.linkInstallation(sentBody(init));
    }
    if (url === "/api/github/write-app" && method === "GET" && routes.writeApp) {
      return routes.writeApp();
    }
    if (url === "/api/github/write-grant" && method === "GET" && routes.writeGrant) {
      return routes.writeGrant();
    }
    if (url === "/api/github/write-installations" && method === "POST" && routes.grantWrite) {
      return routes.grantWrite(sentBody(init));
    }
    if (url === "/api/scans" && method === "POST" && routes.startScan) {
      return routes.startScan(sentBody(init));
    }
    if (url === "/api/products" && method === "GET" && routes.products) return routes.products();
    if (url === "/api/patch/frameworks" && method === "GET" && routes.frameworks) {
      return routes.frameworks();
    }
    const assessed = /^\/api\/patch\/findings\/([^/]+)\/assessment$/.exec(url);
    if (assessed && method === "GET" && routes.assessment) {
      return routes.assessment(decodeURIComponent(assessed[1] ?? ""));
    }
    const fixPr = /^\/api\/guard\/findings\/([^/]+)\/fix-pr$/.exec(url);
    if (fixPr && method === "GET" && routes.fixPr) {
      return routes.fixPr(decodeURIComponent(fixPr[1] ?? ""));
    }
    if (fixPr && method === "POST" && routes.openFixPr) {
      return routes.openFixPr(decodeURIComponent(fixPr[1] ?? ""), sentBody(init));
    }
    const sessionRecord = /^\/api\/guard\/findings\/([^/]+)\/session$/.exec(url);
    if (sessionRecord && method === "GET" && routes.sessionRecord) {
      return routes.sessionRecord(decodeURIComponent(sessionRecord[1] ?? ""));
    }
    if (url === "/api/products" && method === "POST" && routes.saveProduct) {
      return routes.saveProduct(null, sentBody(init));
    }
    const onProduct = /^\/api\/products\/([^/]+)$/.exec(url);
    if (onProduct && method === "PUT" && routes.saveProduct) {
      return routes.saveProduct(decodeURIComponent(onProduct[1] ?? ""), sentBody(init));
    }
    if (onProduct && method === "DELETE" && routes.deleteProduct) {
      return routes.deleteProduct(decodeURIComponent(onProduct[1] ?? ""));
    }
    const change = /^\/api\/team\/members\/([^/]+)\/role$/.exec(url);
    if (change && method === "PUT" && routes.changeRole) {
      return routes.changeRole(decodeURIComponent(change[1] ?? ""), JSON.parse(String(init?.body)));
    }
    if (url === "/api/team/invitations" && method === "POST" && routes.invite) {
      return routes.invite(sentBody(init));
    }
    if (url === "/api/team/invitations" && method === "GET" && routes.invitations) {
      return routes.invitations();
    }
    const invitation = /^\/api\/team\/invitations\/([^/]+)$/.exec(url);
    if (invitation && method === "DELETE" && routes.revokeInvitation) {
      return routes.revokeInvitation(decodeURIComponent(invitation[1] ?? ""));
    }
    if (url === "/api/team/pseudonym-links" && method === "GET" && routes.pseudonymLinks) {
      return routes.pseudonymLinks();
    }
    const linkOf = /^\/api\/team\/members\/([^/]+)\/pseudonym$/.exec(url);
    if (linkOf && method === "DELETE" && routes.clearPseudonymLink) {
      return routes.clearPseudonymLink(decodeURIComponent(linkOf[1] ?? ""));
    }
    const claimOf = /^\/api\/team\/members\/([^/]+)\/pseudonym-claim$/.exec(url);
    if (claimOf && method === "POST" && routes.confirmPseudonymClaim) {
      return routes.confirmPseudonymClaim(decodeURIComponent(claimOf[1] ?? ""));
    }
    const onFinding = /^\/api\/findings\/([^/]+)\/([a-z-]+)$/.exec(url);
    if (onFinding && method === "POST" && routes.findingAction) {
      const [, id = "", action = ""] = onFinding;
      return routes.findingAction(decodeURIComponent(id), action, sentBody(init));
    }
    const onProposal = /^\/api\/proposals\/([^/]+)\/(approve|reject)$/.exec(url);
    if (onProposal && method === "POST" && routes.proposalAction) {
      const [, id = "", action = ""] = onProposal;
      return routes.proposalAction(decodeURIComponent(id), action, sentBody(init));
    }
    if (url === "/api/vouch/catalogues" && method === "GET" && routes.catalogues) {
      return routes.catalogues();
    }
    const onCatalogue = /^\/api\/vouch\/catalogues\/([^/]+)$/.exec(url);
    if (onCatalogue && method === "PUT" && routes.switchCatalogue) {
      return routes.switchCatalogue(decodeURIComponent(onCatalogue[1] ?? ""), sentBody(init));
    }
    const onControl = /^\/api\/vouch\/catalogues\/([^/]+)\/controls\/([^/]+)$/.exec(url);
    if (onControl && method === "GET" && routes.control) {
      const [, catalogue = "", ref = ""] = onControl;
      return routes.control(decodeURIComponent(catalogue), decodeURIComponent(ref));
    }
    const reviewed = /^\/api\/vouch\/catalogues\/([^/]+)\/controls\/([^/]+)\/reviews$/.exec(url);
    if (reviewed && method === "POST" && routes.review) {
      const [, catalogue = "", ref = ""] = reviewed;
      return routes.review(decodeURIComponent(catalogue), decodeURIComponent(ref), sentBody(init));
    }
    if (url === "/api/hook" && method === "GET" && routes.hook) return routes.hook();
    if (url === "/api/hook/token" && method === "POST" && routes.issueHookToken) {
      return routes.issueHookToken();
    }
    if (url === "/api/hook/privacy-tier" && method === "PUT" && routes.setPrivacyTier) {
      return routes.setPrivacyTier(sentBody(init));
    }
    if (url === "/api/judge/model" && method === "GET" && routes.judgeModel) {
      return routes.judgeModel();
    }
    if (url === "/api/judge/model" && method === "PUT" && routes.setJudgeModel) {
      return routes.setJudgeModel(sentBody(init));
    }
    if (url === "/api/team/laptop-profiles" && method === "GET" && routes.laptopProfiles) {
      return routes.laptopProfiles();
    }
    if (url === "/api/team/laptop-profiles" && method === "POST" && routes.saveLaptopProfile) {
      return routes.saveLaptopProfile(null, sentBody(init));
    }
    const onLaptopProfile = /^\/api\/team\/laptop-profiles\/([^/]+)$/.exec(url);
    if (onLaptopProfile && method === "PUT" && routes.saveLaptopProfile) {
      return routes.saveLaptopProfile(decodeURIComponent(onLaptopProfile[1] ?? ""), sentBody(init));
    }
    const standingIn = /^\/api\/team\/laptop-profiles\/([^/]+)\/standing-acceptances$/.exec(url);
    if (standingIn && method === "POST" && routes.setStandingAcceptance) {
      return routes.setStandingAcceptance(decodeURIComponent(standingIn[1] ?? ""), sentBody(init));
    }
    const profileOf = /^\/api\/team\/members\/([^/]+)\/laptop-profile$/.exec(url);
    if (profileOf && method === "PUT" && routes.assignLaptopProfile) {
      return routes.assignLaptopProfile(decodeURIComponent(profileOf[1] ?? ""), sentBody(init));
    }
    if (url === "/api/team/devices" && method === "GET" && routes.devices) return routes.devices();
    const deviceKind = /^\/api\/team\/devices\/([^/]+)\/kind$/.exec(url);
    if (deviceKind && method === "PUT" && routes.changeDeviceKind) {
      return routes.changeDeviceKind(decodeURIComponent(deviceKind[1] ?? ""), sentBody(init));
    }
    if (url === "/api/chat/answers" && method === "POST" && routes.chatAnswer) {
      return routes.chatAnswer(sentBody(init), init?.signal ?? undefined);
    }
    if (url === "/api/chat/conversation" && method === "GET" && routes.chatConversation) {
      return routes.chatConversation();
    }
    if (url === "/api/chat/conversations" && method === "POST" && routes.newChat) {
      return routes.newChat();
    }
    if (url === "/api/chat/conversations" && method === "DELETE" && routes.clearChat) {
      return routes.clearChat();
    }
    if (url === "/api/feedback" && method === "POST" && routes.sendFeedback) {
      return routes.sendFeedback(sentBody(init));
    }
    if (url === "/api/feedback" && method === "GET" && routes.feedback) return routes.feedback();
    const feedbackPiece = /^\/api\/feedback\/([^/]+)$/.exec(url);
    if (feedbackPiece && method === "DELETE" && routes.deleteFeedback) {
      return routes.deleteFeedback(decodeURIComponent(feedbackPiece[1] ?? ""));
    }
    throw new Error(`The test gave no answer for ${method} ${url}`);
  });
}

/**
 * The /api/me route for `userId` (user_1 unless named) in `team`, as `role`: a fresh answer each time it's asked. The
 * Team check before a write or a Team-less read (`confirmTeam`) reads only the Team; the App reads the userId too, for
 * the "you" on the signed-in person's own Proposals and reviews.
 */
export const meIn =
  (team: string, role: Role = "admin", { userId = "user_1" }: { userId?: string } = {}) =>
  () =>
    json(200, { userId, team, role, level: "quick", firstVisit: false, firstDayShown: false });

/** The requests made to one path, as [url, init] pairs. */
export const callsTo = (path: string) =>
  fetchMock.mock.calls.filter(([input]) => String(input) === path);

/** The Authorization header each request to one path was sent with, in order. */
export const authorizations = (path: string) =>
  callsTo(path).map(([, init]) => new Headers(init?.headers).get("Authorization"));

/**
 * A promise the test resolves when it chooses, for an answer that arrives late; or rejects, for a call that ends with
 * no answer at all.
 */
export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * A 200 answer from `POST /api/chat/answers` whose NDJSON body the test feeds one event at a time, and ends when it
 * chooses. A line sent after the reader has gone is dropped.
 */
export function answerStream() {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  return {
    response: new Response(body, {
      status: 200,
      headers: { "Content-Type": "application/x-ndjson" },
    }),
    send: (event: unknown) => {
      try {
        controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
      } catch {
        // The reader cancelled the body.
      }
    },
    end: () => controller.close(),
  };
}

/**
 * A button outside what the test shows, as the Findings table or the chat would be, focused: for checking that focus
 * the person moved elsewhere stays there. It's removed when the test ends.
 */
export function focusedElsewhere() {
  const elsewhere = document.createElement("button");
  elsewhere.type = "button";
  elsewhere.textContent = "Elsewhere";
  document.body.append(elsewhere);
  onTestFinished(() => elsewhere.remove());
  elsewhere.focus();
  return elsewhere;
}
