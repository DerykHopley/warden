// `POST /api/teams` through the running server's Discord check (spec #845, stories 5 and 6, at the API): Clerk's
// Discord token read answered by the Clerk fake (`fake-clerk.ts`), Discord's server list by the Discord fake
// (`fake-discord.ts`), under `discord` with the fake's server id. Each case is one of `API_DISCORD_PEOPLE`, with a
// session token of no Team, as Clerk writes one for a person who has none; no page, so each signs in itself. They're
// this file's alone (#949), and each call signs in as its own copy of its person (#1012): it counts every Clerk token
// read for that copy during the call, so another spec, or this case repeated in another worker, can't add one. The page's
// own cases, an in-server person's 201 among them, are e2e/name-your-team.spec.ts's.
import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { COPY_OF, type Logged as ClerkLogged } from "./fake-clerk.ts";
import { API_DISCORD_PEOPLE, STAGED_PEOPLE } from "./fake-discord.ts";
import { expect, noTeamSessionToken, signingKey, SIGNS_IN_ITSELF, test } from "./session.ts";

/** The file `variable` names, which the global setup left for the test workers. */
function fileFrom(variable: string): string {
  const file = process.env[variable];
  if (!file) throw new Error(`${variable} is unset: run the browser tests with \`pnpm e2e\``);
  return file;
}

/** The fake's log as it stands: what's past `from` (its length now) is this test's and other workers' calls. */
const logText = (variable: string) => readFileSync(fileFrom(variable), "utf8");

type Person = (typeof API_DISCORD_PEOPLE)[keyof typeof API_DISCORD_PEOPLE];

/** Posts a Team as a copy of `person`, with a session of no Team; its answer, and the Clerk calls made for it meanwhile. */
async function createAs(person: Person, baseURL: string) {
  // A user id no other call signs in as, which the Clerk fake answers as `person`'s (#1012).
  const userId = `${person.userId}${COPY_OF}${randomUUID().replaceAll("-", "")}`;
  const clerkFrom = logText("E2E_FAKE_CLERK_LOG").length;
  const origin = new URL(baseURL).origin;
  const token = await noTeamSessionToken(await signingKey(), origin, userId);
  const res = await fetch(`${origin}/api/teams`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Discord's Team" }),
  });
  const calls = logText("E2E_FAKE_CLERK_LOG")
    .slice(clerkFrom)
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as ClerkLogged);
  return {
    status: res.status,
    body: (await res.json()) as unknown,
    tokenReads: calls.filter(
      (call) =>
        call.method === "GET" &&
        call.path === `/v1/users/${userId}/oauth_access_tokens/oauth_discord?paginated=true`,
    ),
    // Only this copy's: Clerk's SDK sends `createdBy` as `created_by`, so another worker's create can't land here.
    creates: calls.filter(
      (call) =>
        call.method === "POST" &&
        call.path.split("?")[0] === "/v1/organizations" &&
        (call.body as { created_by?: unknown } | null)?.created_by === userId,
    ),
  };
}

/** Neither fake's log holds any staged person's Discord token. */
function noTokenLogged() {
  const logs = logText("E2E_FAKE_CLERK_LOG") + logText("E2E_FAKE_DISCORD_LOG");
  for (const person of STAGED_PEOPLE) {
    if (person.token !== null) expect(logs).not.toContain(person.token);
  }
}

test.describe("POST /api/teams through the Discord check (stories 5 and 6, API)", () => {
  test(
    "refuses someone outside the Discord server: not_in_discord_server",
    SIGNS_IN_ITSELF,
    async ({ baseURL }) => {
      const answer = await createAs(API_DISCORD_PEOPLE.outside, baseURL!);

      expect(answer.status).toBe(403);
      expect(answer.body).toMatchObject({
        code: "team_creation_refused",
        reason: "not_in_discord_server",
      });
      expect(answer.tokenReads).toHaveLength(1);
      expect(answer.creates).toEqual([]);
      noTokenLogged();
    },
  );

  test(
    "refuses someone with no Discord sign-in: not_signed_in_with_discord",
    SIGNS_IN_ITSELF,
    async ({ baseURL }) => {
      const answer = await createAs(API_DISCORD_PEOPLE.noDiscord, baseURL!);

      expect(answer.status).toBe(403);
      expect(answer.body).toMatchObject({
        code: "team_creation_refused",
        reason: "not_signed_in_with_discord",
      });
      expect(answer.tokenReads).toHaveLength(1);
      expect(answer.creates).toEqual([]);
      noTokenLogged();
    },
  );

  test(
    "asks someone whose sign-in lacks the guilds scope to sign in again",
    SIGNS_IN_ITSELF,
    async ({ baseURL }) => {
      const answer = await createAs(API_DISCORD_PEOPLE.noGuildsScope, baseURL!);

      expect(answer.status).toBe(403);
      expect(answer.body).toMatchObject({ code: "discord_sign_in_again" });
      expect(answer.tokenReads).toHaveLength(1);
      expect(answer.creates).toEqual([]);
      noTokenLogged();
    },
  );

  test(
    "answers 503 discord_unreachable when Discord is down for them",
    SIGNS_IN_ITSELF,
    async ({ baseURL }) => {
      // Down for this person's token only: every other test still finds Discord up.
      appendFileSync(
        fileFrom("E2E_FAKE_DISCORD_DOWN"),
        `${API_DISCORD_PEOPLE.discordDown.token}\n`,
      );

      const answer = await createAs(API_DISCORD_PEOPLE.discordDown, baseURL!);

      expect(answer.status).toBe(503);
      expect(answer.body).toMatchObject({ code: "discord_unreachable" });
      expect(answer.tokenReads).toHaveLength(1);
      expect(answer.creates).toEqual([]);
      noTokenLogged();
    },
  );
});
