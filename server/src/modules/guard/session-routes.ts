// The session record's route (spec #225, slice 9b, stories 9 and 15), mounted by the app through `moduleRoutes` (ADR
// 0005): an Agent session Finding's pseudonym and its started, ended and judged times, for the detail card's Session
// section. Read from `agent_sessions` alone, never `agent_events`, so it answers the same after the Judge drops the
// events. The Team is always the session's, never the request's.
//
// A person's own sessions (People spec #561, slice 5a, story 8): `GET /api/me/sessions` lists the sessions under the
// pseudonym they linked, and the Findings on them. The person is always the session's too: it takes no user id. Every
// answer says whether that person has a Device of their own in the Team (#1535), so Me never tells someone whose laptop
// is connected, but not linked, to connect it.
import {
  AgentSessionBody,
  MeSessionsBody,
  MY_SESSIONS_LIMIT,
  type Finding,
  type MeSession,
} from "@warden/contracts";
import type { MountRoutes } from "../../app.ts";
import { FindingNotFound, findingOf, type Findings } from "../../findings/index.ts";
import type { Members } from "../../members.ts";
import { idParam } from "../../path-id.ts";
import type { AgentSessions, DeveloperSession, SessionRecord } from "./agent-sessions.ts";
import type { Devices } from "./devices.ts";

const NOT_A_SESSION = "This Finding isn't on an Agent session";
const NO_RECORD = "Warden holds no record of this session";

function sessionBody(record: SessionRecord): AgentSessionBody {
  return {
    developer: record.developer,
    started_at: record.startedAt.toISOString(),
    ended_at: record.endedAt?.toISOString() ?? null,
    judged_at: record.judgedAt?.toISOString() ?? null,
    ...(record.totalLimitReached === true ? { total_limit_reached: true } : {}),
  };
}

function meSession(session: DeveloperSession): MeSession {
  return {
    session_id: session.sessionId,
    started_at: session.startedAt.toISOString(),
    ended_at: session.endedAt?.toISOString() ?? null,
    judged_at: session.judgedAt?.toISOString() ?? null,
    outcome: session.outcome,
    ...(session.totalLimitReached === true ? { total_limit_reached: true } : {}),
  };
}

export function agentSessionRoutes({
  findings,
  agentSessions,
  members,
  devices,
}: {
  findings: Pick<Findings, "list">;
  agentSessions: Pick<AgentSessions, "record" | "listByDeveloper">;
  members: Pick<Members, "pseudonymLink">;
  devices: Pick<Devices, "hasDevice">;
}): MountRoutes {
  return (app, requireRole) => {
    // A person reads their own sessions: those whose developer is the pseudonym they linked, stored before the link or
    // after, newest first, at most MY_SESSIONS_LIMIT, and every Finding of any Status on them. With no link (never
    // made, or gone with the leave step) there is nothing of theirs to list: 200, not linked. Either way, whether they
    // have a Device of their own (#1535).
    app.get("/api/me/sessions", requireRole("member"), async (c) => {
      const team = c.get("team");
      const userId = c.get("session").userId;
      const [link, hasDevice] = await Promise.all([
        members.pseudonymLink(team, userId),
        devices.hasDevice(team, userId),
      ]);
      if (link === undefined) {
        return c.json(
          MeSessionsBody.parse({
            linked: false,
            sessions: [],
            more: false,
            findings: [],
            hasDevice,
          } satisfies MeSessionsBody),
        );
      }
      // One past the limit says whether there are more.
      const read = await agentSessions.listByDeveloper(team, link.pseudonym, MY_SESSIONS_LIMIT + 1);
      const listed = read.slice(0, MY_SESSIONS_LIMIT);
      const ids = new Set(listed.map((session) => session.sessionId));
      const onListed =
        ids.size === 0
          ? []
          : (await findings.list(team)).filter(
              (finding) => finding.asset.kind === "agent_session" && ids.has(finding.asset.ref),
            );
      return c.json(
        MeSessionsBody.parse({
          linked: true,
          sessions: listed.map(meSession),
          more: read.length > MY_SESSIONS_LIMIT,
          findings: onListed,
          hasDevice,
        } satisfies MeSessionsBody),
      );
    });

    // Any person in the Team reads an Agent session Finding's session record. An id that isn't one of the Team's
    // Findings is a 404 naming nothing of anyone's; a Finding on another Asset, or a session with no record (the
    // demo's made-up one), is a 404 in its own words. The answer is parsed, not only typed.
    app.get("/api/guard/findings/:id/session", requireRole("member"), async (c) => {
      let finding: Finding;
      try {
        finding = await findingOf(findings, c.get("team"), idParam(c, FindingNotFound));
      } catch (error) {
        if (error instanceof FindingNotFound) return c.json({ error: "No such Finding" }, 404);
        throw error;
      }
      if (finding.asset.kind !== "agent_session") return c.json({ error: NOT_A_SESSION }, 404);
      const record = await agentSessions.record(c.get("team"), finding.asset.ref);
      if (record === undefined) return c.json({ error: NO_RECORD }, 404);
      return c.json(AgentSessionBody.parse(sessionBody(record)));
    });
  };
}
