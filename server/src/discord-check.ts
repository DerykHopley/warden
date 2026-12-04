// The Discord check (spec #845, stories 4, 5 and 6): whether a person is in the Discord server, read from their Discord
// token at Clerk and Discord's list of their servers. It decides only from those two answers, and fails closed: an
// answer it can't tell, Clerk's or Discord's, is `discord_unreachable`. It sets no timeout of its own (the route's
// bounds the whole check, and the Discord adapter times out each page) and logs nothing on a refusal (the route logs
// each one). The route's signal goes to Discord's server list, so a check the route gave up on stops there; Clerk's
// token read goes through `@clerk/backend`, which takes no signal (#908). It keeps nothing: the token and the server
// list are never logged, stored or put in an error.
import { isClerkAPIResponseError } from "@clerk/backend/errors";
import type { ClerkDiscordToken, DiscordTokens } from "./clerk-organizations.ts";
import { DiscordUnavailable, type DiscordServerAnswer, type DiscordServers } from "./discord.ts";
import type { Logger } from "./log.ts";
import type { DiscordCheck, DiscordChecker } from "./team-creation.ts";

/** The scope Discord's server list needs. */
const GUILDS_SCOPE = "guilds";

/** The step a failed Clerk read is logged under. */
const CLERK_STEP = "Clerk's Discord token read";

const UNREACHABLE: DiscordCheck = { kind: "discord_unreachable" };

export function createDiscordCheck({
  discordToken,
  discordServers,
  logger,
}: {
  discordToken: DiscordTokens;
  discordServers: DiscordServers;
  logger: Logger;
}): DiscordChecker {
  /** One error line for a step that didn't answer: its status and code, never the token or the error itself. */
  function unreachable(
    userId: string,
    step: string,
    status: number | undefined,
    code: string | undefined,
  ): DiscordCheck {
    logger.error(`${step} didn't answer, so the Discord check couldn't tell`, {
      userId,
      step,
      status,
      code,
    });
    return UNREACHABLE;
  }

  /** One error line for an answer outside its type, which fails closed. */
  function outsideItsType(userId: string, what: string, answer: unknown): DiscordCheck {
    logger.error(`${what} gave an answer outside its type, so the Discord check couldn't tell`, {
      userId,
      answer,
    });
    return UNREACHABLE;
  }

  return {
    async check(userId, serverId, signal) {
      let read: ClerkDiscordToken;
      try {
        read = await discordToken.read(userId);
      } catch (error) {
        const clerk = isClerkAPIResponseError(error);
        return unreachable(
          userId,
          CLERK_STEP,
          clerk ? error.status : undefined,
          clerk ? error.errors[0]?.code : undefined,
        );
      }

      let token: string;
      switch (read.kind) {
        case "none":
          return { kind: "not_signed_in_with_discord" };
        case "token":
          // Scopes Clerk doesn't list (or that aren't a list at run time) are left to Discord, which refuses a token
          // without `guilds` (403).
          if (Array.isArray(read.scopes) && !read.scopes.includes(GUILDS_SCOPE)) {
            return { kind: "discord_sign_in_again" };
          }
          token = read.token;
          break;
        default: {
          const outside: never = read;
          // Its `kind` alone is logged: the rest may hold the token.
          return outsideItsType(userId, CLERK_STEP, (outside as { kind?: unknown }).kind);
        }
      }

      // The route stopped the check while Clerk's token read ran (it takes no signal): Discord is never called, so no
      // Discord step is logged as not answering (#946). A warning: the route already logged its own error line.
      if (signal?.aborted) {
        logger.warn("the Discord check was stopped before it called Discord", { userId });
        return UNREACHABLE;
      }

      let answer: DiscordServerAnswer;
      try {
        answer = await discordServers.includes(token, serverId, signal);
      } catch (error) {
        if (!(error instanceof DiscordUnavailable)) throw error;
        return unreachable(userId, error.step, error.status, error.code);
      }
      switch (answer) {
        case "in_server":
          return { kind: "in_discord_server" };
        case "not_in_server":
          return { kind: "not_in_discord_server" };
        case "token_refused":
          return { kind: "discord_sign_in_again" };
        default:
          return outsideItsType(userId, "Discord's server list", answer satisfies never);
      }
    },
  };
}
