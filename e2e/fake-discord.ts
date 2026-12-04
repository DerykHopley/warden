// Discord as the browser tests' server sees it (spec #845, stories 4, 5 and 6). This module only defines the fake and
// runs nothing: `fake-discord-preload.ts`, loaded with `--import` into the server (the global setup's NODE_OPTIONS),
// installs it there, in place of `globalThis.fetch` for https://discord.com, passing every other address on. No test
// reaches Discord.
//
// It answers the one call the server's Discord adapter (`discordServers`) makes, `GET /api/v10/users/@me/guilds`, by
// the Bearer token: each staged person's servers (`STAGED_PEOPLE`), paged as Discord pages them (`limit`, at most 200,
// and the servers with ids above `after`); 403 for a token without the `guilds` scope; 401 for any other token, or
// none. A token written to the file `down` names (`E2E_FAKE_DISCORD_DOWN` in the server, one token a line) finds
// Discord down: each of its calls answers 503, so a test takes Discord down for its own person only, and tests in
// other workers see it up. Any other path answers 404. Each call is appended to the file `log` names (`E2E_FAKE_DISCORD_LOG`), when set, as one JSON line
// of its method, path (with its query), JSON body and the staged person its token is for, as the GitHub fake logs,
// never its headers, so never its Authorization. Only `node:` modules are imported: Node loads this file as it is, types stripped.
import { appendFileSync, existsSync, readFileSync } from "node:fs";

/**
 * One call the fake answered, as it logs it. `body` is the request's JSON body, or null when it had none. `userId` is
 * the staged person whose token the call carried, or null for any other token or none: who it was for, never the token,
 * so a test in one worker can tell its calls from another's (#878).
 */
export type Logged = { method: string; path: string; body: unknown; userId: string | null };

/**
 * The Discord server a Team creator must be in, standing in for the Turing College server: slice 1's server id
 * setting must be given this id in the e2e server.
 */
export const DISCORD_SERVER = { id: "1180000000000000001", name: "Turing College (e2e)" };

/** One person the fakes know: their Clerk user id, the Discord OAuth token Clerk holds for them (null when they have
 * no Discord account) and its scopes. */
type Staged = { userId: string; token: string | null; scopes: readonly string[] };

/** The five people each cast has, one for each answer the Discord check can give: all but one with a token. */
type Cast = Record<
  "inServer" | "outside" | "noGuildsScope" | "discordDown",
  Staged & { token: string }
> & { noDiscord: Staged & { token: null } };

/**
 * The people e2e/name-your-team.spec.ts signs in as: one cast of the fakes' two. The Clerk fake answers their tokens,
 * and this fake their servers.
 */
export const DISCORD_PEOPLE = {
  /** In the server, on her second page of servers, so the adapter pages. */
  inServer: {
    userId: "user_e2e_shafi",
    token: "discord_e2e_token_shafi",
    scopes: ["identify", "email", "guilds"],
  },
  /** Outside the server: one short page of others. */
  outside: {
    userId: "user_e2e_lenore",
    token: "discord_e2e_token_lenore",
    scopes: ["identify", "email", "guilds"],
  },
  /** Signed in without the `guilds` scope: Discord answers her token 403. */
  noGuildsScope: {
    userId: "user_e2e_cynthia",
    token: "discord_e2e_token_cynthia",
    scopes: ["identify", "email"],
  },
  /** No Discord account, so no token. */
  noDiscord: { userId: "user_e2e_leslie", token: null, scopes: [] as string[] },
  /**
   * In the server, but the test that reads her writes her token to the down file first, so Discord answers her 503
   * (#855). Her own person, so taking Discord down for her moves no other test.
   */
  discordDown: {
    userId: "user_e2e_hypatia",
    token: "discord_e2e_token_hypatia",
    scopes: ["identify", "email", "guilds"],
  },
} as const satisfies Cast;

/**
 * The people e2e/team-creation-api.spec.ts signs in as, and no other spec (#949): that spec counts the Clerk token
 * reads made for its person during its call, so a person another spec signs in as could add a read from another
 * worker. Each is staged as DISCORD_PEOPLE's person of the same name is.
 */
export const API_DISCORD_PEOPLE = {
  inServer: {
    userId: "user_e2e_adele",
    token: "discord_e2e_token_adele",
    scopes: ["identify", "email", "guilds"],
  },
  outside: {
    userId: "user_e2e_sally",
    token: "discord_e2e_token_sally",
    scopes: ["identify", "email", "guilds"],
  },
  noGuildsScope: {
    userId: "user_e2e_jeannette",
    token: "discord_e2e_token_jeannette",
    scopes: ["identify", "email"],
  },
  noDiscord: { userId: "user_e2e_manuela", token: null, scopes: [] as string[] },
  discordDown: {
    userId: "user_e2e_daphne",
    token: "discord_e2e_token_daphne",
    scopes: ["identify", "email", "guilds"],
  },
} as const satisfies Cast;

/**
 * The fakes' casts, each with the one spec that signs in as it (`spec`, its file name in e2e/), the name it's exported
 * by (`name`), and whose it is for a test's title (`whose`). A new cast is one more entry here: the fakes stage it, and
 * e2e/discord-fake.spec.ts tests it and keeps every other spec from naming it.
 */
export const CASTS: readonly { whose: string; spec: string; name: string; cast: Cast }[] = [
  {
    whose: "the browser spec's",
    spec: "name-your-team.spec.ts",
    name: "DISCORD_PEOPLE",
    cast: DISCORD_PEOPLE,
  },
  {
    whose: "the Team creation API spec's",
    spec: "team-creation-api.spec.ts",
    name: "API_DISCORD_PEOPLE",
    cast: API_DISCORD_PEOPLE,
  },
];

/** Every person the fakes know, in every cast: whom a token or user id is looked up among. */
export const STAGED_PEOPLE: Staged[] = CASTS.flatMap(({ cast }) => Object.values(cast));

const DISCORD_HOST = "discord.com";
const GUILDS_PATH = "/api/v10/users/@me/guilds";
/** Discord's most servers a page, and its default. */
const MAX_LIMIT = 200;

/** `count` servers other than DISCORD_SERVER, with ids counting up from `first`. */
const others = (first: bigint, count: number) =>
  Array.from({ length: count }, (_, i) => ({
    id: String(first + BigInt(i)),
    name: `Other server ${i + 1}`,
  }));

/** Ids below DISCORD_SERVER's, and above it: Discord lists a person's servers in id order. */
const BELOW = 1170000000000000000n;
const ABOVE = 1190000000000000000n;

/**
 * Each token's servers, in id order, alike in every cast. The person in the server has 250, and DISCORD_SERVER is the
 * 231st, so it's on her second page; the one outside it has 3 others, one short page.
 */
const SERVERS = new Map<string, { id: string; name: string }[]>(
  CASTS.flatMap(({ cast: { inServer, outside, discordDown } }) => [
    [inServer.token, [...others(BELOW, 230), DISCORD_SERVER, ...others(ABOVE, 19)]],
    [outside.token, others(ABOVE, 3)],
    [discordDown.token, [DISCORD_SERVER]],
  ]),
);

/** The tokens Discord answers 403: each cast's person signed in without the `guilds` scope. */
const NO_GUILDS_SCOPE = new Set(CASTS.map(({ cast }) => cast.noGuildsScope.token));

const json = (status: number, body: unknown) => Response.json(body, { status });

/** The tokens written to the file `down` names, one a line: none when there's no such file. */
function downTokens(down: string | undefined): Set<string> {
  if (!down || !existsSync(down)) return new Set();
  return new Set(
    readFileSync(down, "utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== ""),
  );
}

/**
 * A fake of Discord's API, as a handler from a request to its answer. Each request is logged to the file `log` names
 * before it's answered; a token written to the file `down` names gets 503, read afresh on each call.
 */
export function createFakeDiscord({
  log,
  down,
}: { log?: string | undefined; down?: string | undefined } = {}) {
  return async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const text = await request.text();
    let body: unknown;
    try {
      body = text === "" ? null : JSON.parse(text);
    } catch {
      body = text;
    }
    const token = /^Bearer (.+)$/.exec(request.headers.get("Authorization") ?? "")?.[1];
    const userId =
      STAGED_PEOPLE.find((person) => token !== undefined && person.token === token)?.userId ?? null;
    const logged: Logged = {
      method: request.method,
      path: url.pathname + url.search,
      body,
      userId,
    };
    if (log) appendFileSync(log, `${JSON.stringify(logged)}\n`);

    if (token !== undefined && downTokens(down).has(token)) {
      return json(503, { message: "Service Unavailable", code: 0 });
    }
    if (request.method !== "GET" || url.pathname !== GUILDS_PATH) {
      return json(404, { message: "404: Not Found", code: 0 });
    }
    if (token !== undefined && NO_GUILDS_SCOPE.has(token)) {
      return json(403, { message: "Missing Access", code: 50001 });
    }
    const servers = token === undefined ? undefined : SERVERS.get(token);
    if (servers === undefined) return json(401, { message: "401: Unauthorized", code: 0 });

    const limit = Number(url.searchParams.get("limit") ?? MAX_LIMIT);
    const after = url.searchParams.get("after");
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > MAX_LIMIT ||
      (after !== null && !/^\d+$/.test(after))
    ) {
      return json(400, { message: "Invalid Form Body", code: 50035 });
    }
    const page = servers
      .filter((server) => after === null || BigInt(server.id) > BigInt(after))
      .slice(0, limit);
    return json(200, page);
  };
}

/** `globalThis.fetch` with `handle` answering Discord, and every other address passed on. */
export function fakeFetch(
  handle: (request: Request) => Promise<Response>,
  passOn: typeof fetch,
): typeof fetch {
  return async (input, init) => {
    // Read without building a Request: one built from a Request would use up the body passed on.
    const address = input instanceof Request ? input.url : String(input);
    return new URL(address).hostname === DISCORD_HOST
      ? handle(new Request(input, init))
      : passOn(input, init);
  };
}
