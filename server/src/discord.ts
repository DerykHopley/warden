// The Discord adapter (spec #845, the Discord check's Discord side): whether a person's Discord servers include one,
// read with their Discord OAuth token from Discord's `GET /users/@me/guilds`, 200 servers a page, paging on with
// `after` set to the last page's last id. It keeps nothing and logs nothing, and no error it throws holds the token:
// each names its step and Discord's status only. Docs: https://docs.discord.com/developers/resources/user (the list
// needs the `guilds` scope; `limit` is 1 to 200, 200 by default; ids are string snowflakes).
import { CallFailed, callJson, failureCode, type Fetch } from "./http-call.ts";

/** Discord's list of the token's person's servers. */
const GUILDS_URL = "https://discord.com/api/v10/users/@me/guilds";

/** Servers a page: Discord's most. A shorter page is the last. */
const PAGE_SIZE = 200;

/** The pages read before giving up: far past the 200 servers a person can join, so only a list that never ends hits it. */
export const MAX_PAGES = 25;

/** Each page's timeout by default. */
export const DISCORD_TIMEOUT_MS = 5000;

/**
 * What Discord says of a token and a server: its person is in the server, isn't, or Discord refused the token (401 or
 * 403: expired, revoked, or without the `guilds` scope).
 */
export type DiscordServerAnswer = "in_server" | "not_in_server" | "token_refused";

export interface DiscordServers {
  /**
   * Whether the servers of `token`'s person include `serverId`. Answers as soon as a page holds it, and reads no
   * further page. Throws DiscordUnavailable when Discord doesn't answer which, or when `signal` fires first: it stops
   * the page being read, and reads no further page (#908).
   */
  includes(token: string, serverId: string, signal?: AbortSignal): Promise<DiscordServerAnswer>;
}

/**
 * Discord didn't answer whether a person is in a server: a timeout, a lost connection, a status other than 2xx, 401
 * and 403 (429 and 5xx among them), a body that isn't a list of servers with snowflake string ids, a full page ending
 * at or before the id it was asked after, or a list past MAX_PAGES. It names its step and status (undefined when none came), and `code` the
 * failed call's (`timeout`, `stopped` by the caller's signal, `ECONNRESET`, ...), never the token. It carries no cause: fetch's own error can quote a
 * header it refused, the token's among them.
 */
export class DiscordUnavailable extends Error {
  override name = "DiscordUnavailable";
  readonly step: string;
  readonly status: number | undefined;
  readonly code: string | undefined;
  constructor(step: string, status: number | undefined, why: string, code?: string) {
    super(`${step} ${why}`);
    this.step = step;
    this.status = status;
    this.code = code;
  }
}

/** A Discord id: a snowflake, digits only, so pages can be compared by it. */
const SNOWFLAKE = /^\d+$/;

/** A page's server ids, or undefined when the body isn't a list of servers with snowflake string ids. */
function serverIds(body: unknown): string[] | undefined {
  if (!Array.isArray(body)) return undefined;
  const ids: string[] = [];
  for (const server of body) {
    const id: unknown =
      typeof server === "object" && server !== null ? (server as { id?: unknown }).id : undefined;
    if (typeof id !== "string" || !SNOWFLAKE.test(id)) return undefined;
    ids.push(id);
  }
  return ids;
}

export function discordServers({
  fetch = globalThis.fetch,
  timeoutMs = DISCORD_TIMEOUT_MS,
}: {
  fetch?: Fetch;
  timeoutMs?: number;
} = {}): DiscordServers {
  return {
    async includes(token, serverId, signal) {
      let after: string | undefined;
      for (let page = 1; page <= MAX_PAGES; page++) {
        const step = `Discord's server list, page ${page}`;
        const url = new URL(GUILDS_URL);
        url.searchParams.set("limit", String(PAGE_SIZE));
        if (after !== undefined) url.searchParams.set("after", after);
        let answer;
        try {
          answer = await callJson(fetch, {
            step,
            url: url.href,
            init: { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } },
            timeoutMs,
            signal,
          });
        } catch (error) {
          if (!(error instanceof CallFailed)) throw error;
          const code = failureCode(error);
          const why =
            code === "stopped"
              ? "was stopped by its caller"
              : code === "timeout"
                ? `timed out after ${timeoutMs} ms`
                : `failed (${code ?? "no code"})`;
          throw new DiscordUnavailable(step, error.status, why, code);
        }
        if (answer.status === 401 || answer.status === 403) return "token_refused";
        if (!answer.ok)
          throw new DiscordUnavailable(step, answer.status, `answered HTTP ${answer.status}`);
        const ids = serverIds(answer.body);
        if (ids === undefined) {
          throw new DiscordUnavailable(
            step,
            answer.status,
            `answered HTTP ${answer.status} with a body that isn't a list of servers with string ids`,
          );
        }
        if (ids.includes(serverId)) return "in_server";
        if (ids.length < PAGE_SIZE) return "not_in_server";
        const last = ids.at(-1)!;
        // A full page ends past the id it was asked after; one that doesn't would page on for ever.
        if (after !== undefined && BigInt(last) <= BigInt(after)) {
          throw new DiscordUnavailable(
            step,
            answer.status,
            "ended at or before the id it was asked after",
          );
        }
        after = last;
      }
      throw new DiscordUnavailable(
        "Discord's server list",
        undefined,
        `ran past ${MAX_PAGES} pages without an end`,
      );
    },
  };
}
