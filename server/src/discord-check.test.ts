// The Discord check (spec #845, stories 4, 5 and 6): whether a person is in the Discord server, from their Discord
// token at Clerk and Discord's list of their servers, or why it can't tell. Clerk's token read and Discord's list are
// stubs; the logger is the real one, writing to a list, so each case reads every line and checks no token is in it.
import { ClerkAPIResponseError } from "@clerk/backend/errors";
import { afterEach, describe, expect, it } from "vitest";
import type { ClerkDiscordToken, DiscordTokens } from "./clerk-organizations.ts";
import { createDiscordCheck } from "./discord-check.ts";
import { DiscordUnavailable, type DiscordServerAnswer, type DiscordServers } from "./discord.ts";
import { createLogger } from "./log.ts";

const USER = "user_2b_shafi";
const SERVER_ID = "1180000000000000001";
const TOKEN = "discord-token-never-logged";
const GUILDS = ["identify", "email", "guilds"];

/** Each case's log lines, parsed: every one is checked for the token after the case. */
let lines: string[] = [];
const entries = () => lines.map((line) => JSON.parse(line) as Record<string, unknown>);

afterEach(() => {
  expect(lines.join("")).not.toContain(TOKEN);
  lines = [];
});

/**
 * The check over a token read answering `token` (or throwing `error`) and a Discord answering `discord` (or throwing),
 * with `asked` holding each `includes` call's token and server id.
 */
function checkWith({
  token = { kind: "token", token: TOKEN, scopes: GUILDS },
  discord = "in_server",
}: {
  token?: ClerkDiscordToken | { throws: unknown };
  discord?: DiscordServerAnswer | { throws: unknown };
}) {
  const read: string[] = [];
  const asked: [string, string][] = [];
  const signals: (AbortSignal | undefined)[] = [];
  const discordToken: DiscordTokens = {
    read: async (userId) => {
      read.push(userId);
      if ("throws" in token) throw token.throws;
      return token;
    },
  };
  const discordServers: DiscordServers = {
    includes: async (sent, serverId, signal) => {
      asked.push([sent, serverId]);
      signals.push(signal);
      if (typeof discord === "object") throw discord.throws;
      return discord;
    },
  };
  const logger = createLogger((line) => lines.push(line));
  const check = createDiscordCheck({ discordToken, discordServers, logger });
  return {
    check: (signal?: AbortSignal) => check.check(USER, SERVER_ID, signal),
    read,
    asked,
    signals,
  };
}

describe("the Discord check's answers", () => {
  it("answers in_discord_server for someone in the server, asking Discord with their token (story 4)", async () => {
    const { check, read, asked } = checkWith({ discord: "in_server" });

    expect(await check()).toEqual({ kind: "in_discord_server" });
    expect(read).toEqual([USER]);
    expect(asked).toEqual([[TOKEN, SERVER_ID]]);
  });

  it("hands the route's signal to Discord's server list, so the route can stop it (#908)", async () => {
    const { check, signals } = checkWith({ discord: "in_server" });
    const stop = new AbortController();

    await check(stop.signal);

    expect(signals).toEqual([stop.signal]);
  });

  it("answers not_in_discord_server for someone outside it, logging nothing (story 5)", async () => {
    const { check } = checkWith({ discord: "not_in_server" });

    expect(await check()).toEqual({ kind: "not_in_discord_server" });
    expect(lines).toEqual([]);
  });

  it("answers not_signed_in_with_discord when Clerk holds no Discord token, without asking Discord (story 5)", async () => {
    const { check, asked } = checkWith({ token: { kind: "none" } });

    expect(await check()).toEqual({ kind: "not_signed_in_with_discord" });
    expect(asked).toEqual([]);
    expect(lines).toEqual([]);
  });

  it("answers discord_sign_in_again for a token whose scopes lack guilds, without asking Discord (story 6)", async () => {
    const { check, asked } = checkWith({
      token: { kind: "token", token: TOKEN, scopes: ["identify", "email"] },
    });

    expect(await check()).toEqual({ kind: "discord_sign_in_again" });
    expect(asked).toEqual([]);
    expect(lines).toEqual([]);
  });

  it("answers discord_sign_in_again when Discord refuses the token (story 6)", async () => {
    const { check } = checkWith({ discord: "token_refused" });

    expect(await check()).toEqual({ kind: "discord_sign_in_again" });
    expect(lines).toEqual([]);
  });

  it.each([
    // Answering a refusal is the refused-token test's; this row proves a token with no scopes is still sent.
    ["in_server", "in_discord_server"],
  ] as const)(
    "sends a token with no scopes listed to Discord, and answers its %s as %s",
    async (discord, kind) => {
      const { check, asked } = checkWith({
        token: { kind: "token", token: TOKEN, scopes: undefined },
        discord,
      });

      expect(await check()).toEqual({ kind });
      expect(asked).toEqual([[TOKEN, SERVER_ID]]);
    },
  );

  it("sends a token whose scopes aren't a list (null at run time) to Discord, as one with none listed", async () => {
    const { check, asked } = checkWith({
      token: { kind: "token", token: TOKEN, scopes: null } as unknown as ClerkDiscordToken,
      discord: "token_refused",
    });

    expect(await check()).toEqual({ kind: "discord_sign_in_again" });
    expect(asked).toEqual([[TOKEN, SERVER_ID]]);
  });
});

describe("the Discord check when Clerk or Discord doesn't answer (story 6)", () => {
  it("answers discord_unreachable when Clerk's token read throws, with one error line naming Clerk's step, its status and the user id", async () => {
    const refusal = new ClerkAPIResponseError(`Clerk refused ${TOKEN}`, {
      data: [{ code: "internal_clerk_error", message: "down", long_message: "Clerk is down" }],
      status: 500,
    });
    const { check, asked } = checkWith({ token: { throws: refusal } });

    expect(await check()).toEqual({ kind: "discord_unreachable" });
    expect(asked).toEqual([]);
    expect(entries()).toEqual([
      {
        userId: USER,
        step: "Clerk's Discord token read",
        status: 500,
        code: "internal_clerk_error",
        severity: "ERROR",
        message: expect.stringMatching(/Clerk's Discord token read/),
        time: expect.any(String),
      },
    ]);
  });

  it("answers discord_unreachable when Clerk's token read fails without an answer, naming the step and the user id", async () => {
    const { check } = checkWith({ token: { throws: new TypeError(`fetch failed for ${TOKEN}`) } });

    expect(await check()).toEqual({ kind: "discord_unreachable" });
    expect(entries()).toEqual([
      expect.objectContaining({ userId: USER, step: "Clerk's Discord token read" }),
    ]);
    expect(lines.join("")).not.toContain("fetch failed");
  });

  it("answers discord_unreachable when Discord is unavailable, with one error line naming its step and status", async () => {
    const unavailable = new DiscordUnavailable(
      "Discord's server list, page 2",
      503,
      "answered HTTP 503",
    );
    const { check } = checkWith({ discord: { throws: unavailable } });

    expect(await check()).toEqual({ kind: "discord_unreachable" });
    expect(entries()).toEqual([
      {
        userId: USER,
        step: "Discord's server list, page 2",
        status: 503,
        severity: "ERROR",
        message: expect.stringMatching(/Discord's server list, page 2/),
        time: expect.any(String),
      },
    ]);
  });

  it("names the failed call's code when Discord timed out", async () => {
    const unavailable = new DiscordUnavailable(
      "Discord's server list, page 1",
      undefined,
      "timed out after 5000 ms",
      "timeout",
    );
    const { check } = checkWith({ discord: { throws: unavailable } });

    expect(await check()).toEqual({ kind: "discord_unreachable" });
    expect(entries()).toEqual([
      expect.objectContaining({ step: "Discord's server list, page 1", code: "timeout" }),
    ]);
  });

  it("logs that it was stopped before it called Discord, and no Discord step, when the token read answers after the route stopped it (#946)", async () => {
    let answerRead: (read: ClerkDiscordToken) => void = () => {};
    const asked: string[] = [];
    const discordToken: DiscordTokens = {
      read: () => new Promise((resolve) => (answerRead = resolve)),
    };
    // As the real adapter does: a stopped signal is a DiscordUnavailable naming the page, its code `stopped`.
    const discordServers: DiscordServers = {
      includes: async (_token, serverId, signal) => {
        asked.push(serverId);
        if (signal?.aborted) {
          throw new DiscordUnavailable(
            "Discord's server list, page 1",
            undefined,
            "was stopped",
            "stopped",
          );
        }
        return "in_server";
      },
    };
    const logger = createLogger((line) => lines.push(line));
    const stop = new AbortController();

    const checked = createDiscordCheck({ discordToken, discordServers, logger }).check(
      USER,
      SERVER_ID,
      stop.signal,
    );
    stop.abort();
    answerRead({ kind: "token", token: TOKEN, scopes: GUILDS });

    expect(await checked).toEqual({ kind: "discord_unreachable" });
    expect(asked).toEqual([]);
    expect(entries()).toEqual([
      {
        userId: USER,
        severity: "WARNING",
        message: "the Discord check was stopped before it called Discord",
        time: expect.any(String),
      },
    ]);
  });

  it("throws on any other throw from Discord's list: a bug, not an outage", async () => {
    const bug = new TypeError("Cannot read properties of undefined");
    const { check } = checkWith({ discord: { throws: bug } });

    await expect(check()).rejects.toBe(bug);
  });
});

describe("the Discord check fails closed on an answer outside its types", () => {
  it("answers discord_unreachable, never in_discord_server, for a Discord answer outside its three", async () => {
    const { check } = checkWith({ discord: "rate_limited" as DiscordServerAnswer });

    expect(await check()).toEqual({ kind: "discord_unreachable" });
    expect(entries()).toEqual([
      expect.objectContaining({ severity: "ERROR", userId: USER, answer: "rate_limited" }),
    ]);
  });

  it("answers discord_unreachable for a token read answer outside its two", async () => {
    const { check, asked } = checkWith({
      token: { kind: "expired" } as unknown as ClerkDiscordToken,
    });

    expect(await check()).toEqual({ kind: "discord_unreachable" });
    expect(asked).toEqual([]);
    expect(entries()).toEqual([
      expect.objectContaining({ severity: "ERROR", userId: USER, answer: "expired" }),
    ]);
  });
});
