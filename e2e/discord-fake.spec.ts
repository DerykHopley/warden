// The Discord fake (`fake-discord.ts`, spec #845, stories 4, 5 and 6) under the server's own Discord adapter: each
// staged person's token answers as staged, a token in the down file finds Discord unreachable while the others still
// answer, and the log never holds a token. Paging and its request counts are the adapter's unit tests' (discord.test.ts).
// These build the adapter over the fake's own handler, with their own log and down file, as fix-pr.spec.ts calls the
// GitHub fake directly: no page, no sign-in, and nothing the e2e server's own fake holds is changed.
import { readFileSync, writeFileSync } from "node:fs";
import { discordServers, DiscordUnavailable } from "../server/src/discord.ts";
import {
  createFakeDiscord,
  DISCORD_PEOPLE,
  DISCORD_SERVER,
  fakeFetch,
  type Logged,
} from "./fake-discord.ts";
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
  "the Discord fake answers each staged person as staged, and is unreachable for a token in its down file",
  SIGNS_IN_ITSELF,
  // eslint-disable-next-line no-empty-pattern
  async ({}, testInfo) => {
    const log = testInfo.outputPath("fake-discord.jsonl");
    const down = testInfo.outputPath("discord-down.txt");
    const adapter = adapterOverFake(log, down);
    const { inServer, outside, noGuildsScope } = DISCORD_PEOPLE;

    await expect(adapter.includes(inServer.token, DISCORD_SERVER.id)).resolves.toBe("in_server");
    await expect(adapter.includes(outside.token, DISCORD_SERVER.id)).resolves.toBe("not_in_server");
    await expect(adapter.includes(noGuildsScope.token, DISCORD_SERVER.id)).resolves.toBe(
      "token_refused",
    );
    await expect(adapter.includes("a-token-discord-never-issued", DISCORD_SERVER.id)).resolves.toBe(
      "token_refused",
    );

    // Discord down for the person in the server only: she can't be answered, and everyone else still is.
    writeFileSync(down, `${inServer.token}\n`);
    const error = await adapter
      .includes(inServer.token, DISCORD_SERVER.id)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DiscordUnavailable);
    expect(error).toMatchObject({ status: 503 });
    await expect(adapter.includes(outside.token, DISCORD_SERVER.id)).resolves.toBe("not_in_server");

    const text = readFileSync(log, "utf8");
    expect(text).toContain("/api/v10/users/@me/guilds");
    expect(text).not.toMatch(/authorization|bearer/i);
    for (const person of [inServer, outside, noGuildsScope])
      expect(text).not.toContain(person.token);
    // Each line names whose token it carried, and a token no one was staged with names no one.
    const userIds = new Set(
      text
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => (JSON.parse(line) as Logged).userId),
    );
    expect(userIds).toEqual(new Set([inServer.userId, outside.userId, noGuildsScope.userId, null]));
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
