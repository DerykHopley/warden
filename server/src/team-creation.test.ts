// `POST /api/teams` stopping the Discord check's call to Discord when its timeout fires (#908): the route, the real
// Discord check and the real Discord adapter, over a fetch that never answers and a stub of Clerk's token read. Nothing
// here reaches a database: a refused Discord check answers before the Team is written.
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { AppEnv } from "./app.ts";
import type { ClerkDiscordToken } from "./clerk-organizations.ts";
import { createDiscordCheck } from "./discord-check.ts";
import { discordServers } from "./discord.ts";
import type { Fetch } from "./http-call.ts";
import { createLogger } from "./log.ts";
import { createTeamCreation } from "./team-creation.ts";
import type { WithTeam } from "./with-team.ts";

const USER = "user_2b_shafi";
const SERVER_ID = "1180000000000000001";
const TOKEN: ClerkDiscordToken = { kind: "token", token: "discord-token", scopes: ["guilds"] };

/** A fetch that never answers, as a hung Discord, ending only when its signal fires (as fetch does). */
function hungDiscord() {
  const signals: AbortSignal[] = [];
  const fetch: Fetch = (_url, init) => {
    const signal = init.signal!;
    signals.push(signal);
    return new Promise((_, reject) => {
      if (signal.aborted) reject(signal.reason);
      signal.addEventListener("abort", () => reject(signal.reason));
    });
  };
  return { fetch, signals };
}

/** The route over `read` and that fetch, with a 20 ms timeout and Discord's own page timeout far past it. */
function creating(fetch: Fetch, read: () => Promise<ClerkDiscordToken>) {
  const logger = createLogger(() => {});
  const teamCreation = createTeamCreation({
    withTeam: (() => {
      throw new Error("a refused Team creation writes nothing");
    }) as WithTeam,
    logger,
    clerk: {
      create: () => Promise.reject(new Error("a refused Team creation asks Clerk for nothing")),
      delete: () => Promise.reject(new Error("a refused Team creation asks Clerk for nothing")),
    },
    teamCreators: [],
    limit: "discord",
    discordServerId: SERVER_ID,
    discordCheck: createDiscordCheck({
      discordToken: { read },
      discordServers: discordServers({ fetch, timeoutMs: 60_000 }),
      logger,
    }),
    clerkTimeoutMs: 20,
  });
  const app = new Hono<AppEnv>().post("/api/teams", (c) => teamCreation.answer(c, USER));
  return () =>
    app.request("/api/teams", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Shafi's Team" }),
    });
}

describe("POST /api/teams stops the Discord check's call to Discord at its timeout (#908)", () => {
  it("aborts Discord's server list it's still waiting on as it answers 503 discord_unreachable", async () => {
    const { fetch, signals } = hungDiscord();
    const post = creating(fetch, async () => TOKEN);

    const response = await post();

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: "discord_unreachable" });
    expect(signals.map((signal) => signal.aborted)).toEqual([true]);
  });

  it("sends Discord's list an aborted signal when Clerk's token read answers after the route gave up", async () => {
    const { fetch, signals } = hungDiscord();
    let answer!: (token: ClerkDiscordToken) => void;
    const post = creating(fetch, () => new Promise((resolve) => (answer = resolve)));

    expect((await post()).status).toBe(503);
    answer(TOKEN);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(signals.map((signal) => signal.aborted)).toEqual([true]);
  });
});
