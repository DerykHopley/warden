// A Team's secret: a hook token, a device code or a Device token. Each is the Team's id, a dot, and 32 random bytes in
// base64url (43 characters, no dot), so the Team part needs no database to read, and each store reads only that Team's
// rows inside `withTeam` (ADR 0006). The Team part is held to a Team id's form (`TEAM_ID_PATTERN`: a Clerk Organization
// id is `org_` and letters and digits; the tests' add a UUID's hyphens), so nothing `withTeam` or Postgres would refuse
// (a space, a NUL) reaches them. Postgres holds only a secret's SHA-256, never the secret.
import { createHash, randomBytes } from "node:crypto";
import { TEAM_ID_PATTERN } from "@warden/contracts";

/** `TEAM_ID_PATTERN` without its anchors, so it can stand before the dot. */
const TEAM_ID = TEAM_ID_PATTERN.source.replace(/^\^/, "").replace(/\$$/, "");

const SECRET = new RegExp(`^(${TEAM_ID})\\.[A-Za-z0-9_-]{43}$`);

/** A new secret for `team`: the only time it exists outside the caller. */
export const newTeamSecret = (team: string) => `${team}.${randomBytes(32).toString("base64url")}`;

/** The Team a secret names, or undefined when it isn't in a secret's form. */
export const teamOfSecret = (secret: string): string | undefined => SECRET.exec(secret)?.[1];

/** A secret's SHA-256, as 64 hex digits: what the tables hold. */
export const hashOfSecret = (secret: string) => createHash("sha256").update(secret).digest("hex");
