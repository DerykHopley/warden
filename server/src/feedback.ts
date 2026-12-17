// THE ONLY PERSON-KEYED TABLE OUTSIDE ROW-LEVEL SECURITY (#1712, the owner's decision there). Feedback belongs to its
// sender, not a Team, so `withTeam` can't keep it apart: this file's checks do, and nothing else reads or writes the
// `feedback` table. Any signed-in person sends a piece (`send`), at most FEEDBACK_PER_HOUR an hour; only the Operators
// (config's `WARDEN_OPERATORS`) list and delete them, and everyone else gets the API's own 404, so the routes don't
// show they exist. Nobody reads their own Feedback back, a Team's Admins included. The sender's email comes from Clerk
// when an Operator lists a piece, and only when they ticked the box; it is never stored. A sender who deletes their
// account is unlinked from their pieces (`unlinkSender`, #1725): the words stay, and the list shows "deleted account".
import { randomUUID } from "node:crypto";
import {
  FEEDBACK_PER_HOUR,
  SendFeedbackBody,
  type FeedbackItem,
  type FeedbackListBody,
} from "@warden/contracts";
import type { Context } from "hono";
import { Kysely, PostgresDialect, sql, type PostgresPool } from "kysely";
import { z } from "zod";
import type { AppEnv } from "./app.ts";
import type { Session } from "./auth.ts";
import type { Logger } from "./log.ts";
import type { Database } from "./schema.ts";

/** The API's answer to a route it doesn't have, which the Feedback list and delete give to everyone but an Operator. */
export const NOT_FOUND = { error: "Not found" } as const;

/**
 * The largest `POST /api/feedback` body the route reads, in bytes; a bigger one is refused 413 with the too-long words
 * before it's read whole. A piece at its most fits even with each character written as a `\u` escape (6 bytes), with
 * room: 2,000 of them for the text and 200 for the page come to about 13 KB.
 */
export const FEEDBACK_BODY_MAX_BYTES = 16 * 1024;

/** The sixth piece in an hour's words; its Retry-After says when to send again. */
export const FEEDBACK_LIMIT_WORDS = `You can send ${FEEDBACK_PER_HOUR} pieces of Feedback an hour`;

/** Clerk's emails for these senders, by Clerk user id: each one's primary email, or none when Clerk has none. */
export type SenderEmails = {
  emailsOf(userIds: string[]): Promise<Map<string, string>>;
};

export type Feedback = {
  /** `POST /api/feedback`: 201 when stored, 400 with the reason, or 429 with Retry-After past the hour's limit. */
  send(c: Context<AppEnv>, session: Pick<Session, "userId">): Promise<Response>;
  /** `GET /api/feedback`: every piece, newest first, to an Operator; 404 to anyone else. */
  list(c: Context<AppEnv>, session: Pick<Session, "userId">): Promise<Response>;
  /** `DELETE /api/feedback/:id`: 204 when an Operator deleted it; 404 for anyone else, or for no such piece. */
  remove(
    c: Context<AppEnv>,
    session: Pick<Session, "userId">,
    id: string | undefined,
  ): Promise<Response>;
};

const PieceId = z.uuid();

/**
 * Unlinks every piece `userId` sent, as they delete their account (#1725): its words, page and time stay, and its
 * sender's user id and "contact me" tick go, so an Operator reads "deleted account" as its sender. The pieces unlinked.
 */
export async function unlinkSender(db: Kysely<Database>, userId: string): Promise<number> {
  const unlinked = await db
    .updateTable("feedback")
    .set({ user_id: null, contact_ok: false })
    .where("user_id", "=", userId)
    .executeTakeFirst();
  return Number(unlinked.numUpdatedRows);
}

export function createFeedback({
  pool,
  operators,
  senderEmails,
  logger,
}: {
  /** A pool connected as the app's role (warden_app); the caller ends it. */
  pool: PostgresPool;
  /** Config's Operators, by Clerk user id; with none, the list and delete answer 404 to everyone. */
  operators: readonly string[];
  senderEmails: SenderEmails;
  logger: Logger;
}): Feedback {
  const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
  const isOperator = (userId: string) => operators.includes(userId);

  /** The emails of the ticked pieces' senders, or none when Clerk can't be read: the list still shows every piece. */
  async function emailsFor(userIds: string[]): Promise<Map<string, string>> {
    if (userIds.length === 0) return new Map();
    try {
      return await senderEmails.emailsOf(userIds);
    } catch (error) {
      logger.warn("couldn't read the Feedback sender emails from Clerk; the list shows none", {
        senders: userIds.length,
        error,
      });
      return new Map();
    }
  }

  return {
    async send(c, { userId }) {
      // A body that isn't JSON reads as an empty one, so its refusal asks for the text, as an empty box's does.
      const parsed = SendFeedbackBody.safeParse(await c.req.json().catch(() => ({})));
      if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message }, 400);
      const { text, page, contactOk } = parsed.data;
      const outcome = await db.transaction().execute(async (tx) => {
        // One sender's sends wait on each other, so five at once can't all count four before them.
        await sql`select pg_advisory_xact_lock(hashtextextended(${`feedback:${userId}`}, 0))`.execute(
          tx,
        );
        const recent = await tx
          .selectFrom("feedback")
          .select([
            sql<number>`count(*)::int`.as("count"),
            sql<number>`ceil(extract(epoch from min(sent_at) + interval '1 hour' - now()))::int`.as(
              "retry_after",
            ),
          ])
          .where("user_id", "=", userId)
          .where("sent_at", ">", sql<Date>`now() - interval '1 hour'`)
          .executeTakeFirstOrThrow();
        if (recent.count >= FEEDBACK_PER_HOUR) {
          return { kind: "limited" as const, retryAfter: Math.max(1, recent.retry_after) };
        }
        await tx
          .insertInto("feedback")
          .values({ id: randomUUID(), user_id: userId, text, page, contact_ok: contactOk })
          .execute();
        return { kind: "sent" as const };
      });
      if (outcome.kind === "limited") {
        c.header("Retry-After", String(outcome.retryAfter));
        return c.json({ error: FEEDBACK_LIMIT_WORDS }, 429);
      }
      return c.body(null, 201);
    },

    async list(c, { userId }) {
      if (!isOperator(userId)) return c.json(NOT_FOUND, 404);
      const rows = await db
        .selectFrom("feedback")
        .selectAll()
        .orderBy("sent_at", "desc")
        .orderBy("id", "desc")
        .execute();
      const ticked = [
        ...new Set(
          rows.flatMap((row) => (row.contact_ok && row.user_id !== null ? [row.user_id] : [])),
        ),
      ];
      const emails = await emailsFor(ticked);
      const feedback = rows.map((row): FeedbackItem => ({
        id: row.id,
        text: row.text,
        page: row.page,
        sentAt: row.sent_at.toISOString(),
        contactOk: row.contact_ok,
        email: row.contact_ok && row.user_id !== null ? (emails.get(row.user_id) ?? null) : null,
        deletedAccount: row.user_id === null,
      }));
      return c.json({ feedback } satisfies FeedbackListBody);
    },

    async remove(c, { userId }, id) {
      if (!isOperator(userId)) return c.json(NOT_FOUND, 404);
      const pieceId = PieceId.safeParse(id);
      if (!pieceId.success) return c.json(NOT_FOUND, 404);
      const deleted = await db
        .deleteFrom("feedback")
        .where("id", "=", pieceId.data)
        .executeTakeFirst();
      if (deleted.numDeletedRows === 0n) return c.json(NOT_FOUND, 404);
      logger.info("an Operator deleted a piece of Feedback", {
        operator: userId,
        feedback: pieceId.data,
      });
      return c.body(null, 204);
    },
  };
}
