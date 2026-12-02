// The Discord fake (`fake-discord.ts`, spec #845, stories 4, 5 and 6) under the server's own Discord adapter: each
// staged person's token answers as staged, the down file makes Discord unreachable, and the log never holds a token.
// These build the adapter over the fake's own handler, with their own log and down file, as fix-pr.spec.ts calls the
// GitHub fake directly: no page, no sign-in, and nothing the e2e server's own fake holds is changed.
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { discordServers, DiscordUnavailable } from "../server/src/discord.ts";
import { createFakeDiscord, DISCORD_PEOPLE, DISCORD_SERVER, fakeFetch } from "./fake-discord.ts";
import { expect, SIGNS_IN_ITSELF, test } from "./session.ts";

/** The adapter over a fake of its own, logging to and going down by files under the test's output folder. */
function adapterOverFake(log: string, down: string) {
  writeFileSync(log, "");
  const fetch = fakeFetch(createFakeDiscord({ log, down }), () => {
    throw new Error("the Discord fake passed a call on");
  });
  return discordServers({ fetch, timeoutMs: 1000 });
}

test(
  "the Discord fake answers each staged person as staged, and is unreachable while its down file exists",
  SIGNS_IN_ITSELF,
  // eslint-disable-next-line no-empty-pattern
  async ({}, testInfo) => {
    const log = testInfo.outputPath("fake-discord.jsonl");
    const down = testInfo.outputPath("discord-down");
    const adapter = adapterOverFake(log, down);
    const { inServer, outside, noGuildsScope, noDiscord } = DISCORD_PEOPLE;

    await expect(adapter.includes(inServer.token, DISCORD_SERVER.id)).resolves.toBe("in_server");
    await expect(adapter.includes(outside.token, DISCORD_SERVER.id)).resolves.toBe("not_in_server");
    await expect(adapter.includes(noGuildsScope.token, DISCORD_SERVER.id)).resolves.toBe(
      "token_refused",
    );
    expect(noDiscord.token).toBeNull();
    await expect(adapter.includes("a-token-discord-never-issued", DISCORD_SERVER.id)).resolves.toBe(
      "token_refused",
    );

    writeFileSync(down, "");
    try {
      const error = await adapter
        .includes(inServer.token, DISCORD_SERVER.id)
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(DiscordUnavailable);
      expect(error).toMatchObject({ status: 503 });
    } finally {
      rmSync(down, { force: true });
    }

    // The person in the server is found on the second page: two calls, then one each for the rest, then the down one.
    const text = readFileSync(log, "utf8");
    const calls = text
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method: string; path: string });
    expect(calls.map(({ method, path }) => `${method} ${path.split("?")[0]}`)).toEqual(
      Array(6).fill("GET /api/v10/users/@me/guilds"),
    );
    expect(new URL(calls[1]!.path, "https://discord.com").searchParams.has("after")).toBe(true);
    expect(text).not.toMatch(/authorization|bearer/i);
    for (const person of [inServer, outside, noGuildsScope])
      expect(text).not.toContain(person.token);
  },
);

test(
  "the Discord fake's fetch passes every other address on",
  SIGNS_IN_ITSELF,
  // eslint-disable-next-line no-empty-pattern
  async ({}) => {
    const passedOn: string[] = [];
    const fetch = fakeFetch(createFakeDiscord(), async (input) => {
      passedOn.push(String(input));
      return new Response(null, { status: 204 });
    });
    await fetch("https://api.github.com/app");
    expect(passedOn).toEqual(["https://api.github.com/app"]);
  },
);
