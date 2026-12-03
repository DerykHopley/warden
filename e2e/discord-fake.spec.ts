// The Discord fake (`fake-discord.ts`, spec #845, stories 4, 5 and 6) under the server's own Discord adapter: each
// staged person's token answers as staged, a token in the down file finds Discord unreachable while the others still
// answer, and the log never holds a token. Paging and its request counts are the adapter's unit tests' (discord.test.ts).
// These build the adapter over the fake's own handler, with their own log and down file, as fix-pr.spec.ts calls the
// GitHub fake directly: no page, no sign-in, and nothing the e2e server's own fake holds is changed. Each of the fakes'
// two casts is staged alike, and the Team creation API spec's is its own (#949).
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { discordServers, DiscordUnavailable } from "../server/src/discord.ts";
import { createFakeClerk } from "./fake-clerk.ts";
import {
  API_DISCORD_PEOPLE,
  createFakeDiscord,
  DISCORD_PEOPLE,
  DISCORD_SERVER,
  fakeFetch,
  type Logged,
} from "./fake-discord.ts";
import { expect, SIGNS_IN_ITSELF, test } from "./session.ts";

/** The fakes' two casts: the browser spec's, and the Team creation API spec's own. */
const CASTS = [
  { whose: "the browser spec's", cast: DISCORD_PEOPLE },
  { whose: "the Team creation API spec's", cast: API_DISCORD_PEOPLE },
] as const;

/** The adapter over a fake of its own, logging to and going down by files under the test's output folder. */
function adapterOverFake(log: string, down: string) {
  writeFileSync(log, "");
  const fetch = fakeFetch(createFakeDiscord({ log, down }), () => {
    throw new Error("the Discord fake passed a call on");
  });
  return discordServers({ fetch, timeoutMs: 1000 });
}

for (const { whose, cast } of CASTS) {
  test(
    `the Discord fake answers each of ${whose} people as staged, and is unreachable for a token in its down file`,
    SIGNS_IN_ITSELF,
    // eslint-disable-next-line no-empty-pattern
    async ({}, testInfo) => {
      const log = testInfo.outputPath("fake-discord.jsonl");
      const down = testInfo.outputPath("discord-down.txt");
      const adapter = adapterOverFake(log, down);
      const { inServer, outside, noGuildsScope, discordDown } = cast;

      await expect(adapter.includes(inServer.token, DISCORD_SERVER.id)).resolves.toBe("in_server");
      await expect(adapter.includes(outside.token, DISCORD_SERVER.id)).resolves.toBe(
        "not_in_server",
      );
      await expect(adapter.includes(noGuildsScope.token, DISCORD_SERVER.id)).resolves.toBe(
        "token_refused",
      );
      await expect(
        adapter.includes("a-token-discord-never-issued", DISCORD_SERVER.id),
      ).resolves.toBe("token_refused");
      // In the server while Discord is up for her.
      await expect(adapter.includes(discordDown.token, DISCORD_SERVER.id)).resolves.toBe(
        "in_server",
      );

      // Discord down for her token only: she can't be answered, and everyone else still is.
      writeFileSync(down, `${discordDown.token}\n`);
      const error = await adapter
        .includes(discordDown.token, DISCORD_SERVER.id)
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(DiscordUnavailable);
      expect(error).toMatchObject({ status: 503 });
      await expect(adapter.includes(inServer.token, DISCORD_SERVER.id)).resolves.toBe("in_server");
      await expect(adapter.includes(outside.token, DISCORD_SERVER.id)).resolves.toBe(
        "not_in_server",
      );

      const text = readFileSync(log, "utf8");
      expect(text).toContain("/api/v10/users/@me/guilds");
      expect(text).not.toMatch(/authorization|bearer/i);
      for (const person of [inServer, outside, noGuildsScope, discordDown])
        expect(text).not.toContain(person.token);
      // Each line names whose token it carried, and a token no one was staged with names no one.
      const userIds = new Set(
        text
          .split("\n")
          .filter((line) => line !== "")
          .map((line) => (JSON.parse(line) as Logged).userId),
      );
      expect(userIds).toEqual(
        new Set([inServer.userId, outside.userId, noGuildsScope.userId, discordDown.userId, null]),
      );
    },
  );

  test(
    `the Clerk fake answers each of ${whose} people's Discord token as staged`,
    SIGNS_IN_ITSELF,
    // eslint-disable-next-line no-empty-pattern
    async ({}) => {
      const clerk = createFakeClerk();
      for (const person of Object.values(cast)) {
        const res = await clerk(
          new Request(
            `https://api.clerk.com/v1/users/${person.userId}/oauth_access_tokens/oauth_discord?paginated=true`,
          ),
        );
        expect(res.status, person.userId).toBe(200);
        const { data } = (await res.json()) as { data: unknown[] };
        // Someone with no Discord sign-in gets an empty page, as Clerk answers them.
        expect(data, person.userId).toEqual(
          person.token === null
            ? []
            : [expect.objectContaining({ token: person.token, scopes: person.scopes })],
        );
      }
    },
  );
}

test(
  "the two casts share no person, and no spec but the Team creation API spec signs in as its cast (#949)",
  SIGNS_IN_ITSELF,
  async () => {
    // A user id or token in both casts would let a browser test's Clerk token read land in the API spec's count.
    const staged = CASTS.flatMap(({ cast }) => Object.values(cast));
    const userIds = staged.map((person) => person.userId);
    expect(new Set(userIds).size).toBe(userIds.length);
    const tokens = staged.flatMap((person) => (person.token === null ? [] : [person.token]));
    expect(new Set(tokens).size).toBe(tokens.length);

    const apiIds = Object.values(API_DISCORD_PEOPLE).map((person) => person.userId);
    const browserIds = Object.values(DISCORD_PEOPLE).map((person) => person.userId);
    const specs = readdirSync(import.meta.dirname).filter((file) => file.endsWith(".spec.ts"));
    expect(specs).toContain("team-creation-api.spec.ts");
    for (const spec of specs) {
      const text = readFileSync(join(import.meta.dirname, spec), "utf8");
      // Each a yes or no, so a failure names the spec and what it names, not the whole file.
      if (spec === "team-creation-api.spec.ts") {
        // `\b` doesn't split `API_DISCORD_PEOPLE`, so this finds the browser cast alone.
        expect(/\bDISCORD_PEOPLE\b/.test(text), `${spec} names DISCORD_PEOPLE`).toBe(false);
        for (const id of browserIds) expect(text.includes(id), `${spec} names ${id}`).toBe(false);
      } else if (spec !== "discord-fake.spec.ts") {
        // This file reads the casts to test the fakes over their own handlers, and signs in as no one.
        expect(text.includes("API_DISCORD_PEOPLE"), `${spec} names API_DISCORD_PEOPLE`).toBe(false);
        for (const id of apiIds) expect(text.includes(id), `${spec} names ${id}`).toBe(false);
      }
    }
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
