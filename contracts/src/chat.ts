// Ask Warden's answers over the API (spec #1072, slice 2a; ADR 0012): the question a person sends about the Finding in
// focus, the events its answer streams back, and the body of a question refused at one of the chat's limits. The Team
// and the person come from the session, and the Finding's record is read by the server, so the question names only
// the Finding's id.
import { z } from "zod";
import { Id } from "./finding.ts";

/**
 * `POST /api/chat/answers`: a question about one of the Team's Findings, by its id, and nothing else (no Team, no
 * Finding text). How long a question may be is the server's check, in words (`QUESTION_MAX_LENGTH`).
 */
export const ChatQuestion = z.strictObject({
  finding_id: Id,
  question: z.string(),
});
export type ChatQuestion = z.infer<typeof ChatQuestion>;

/**
 * One line of an answer's stream (`application/x-ndjson`): each piece of the answer's text as the model sends it, then
 * exactly one end: `done` (with `truncated` when the answer reached its length cap, so it ends mid-way), `refused` (the
 * model refused), or `failed` with words a person reads (the call failed after the stream began), marked `person_total`
 * when a later call reached the asker's Total spending limit (#1710), so the panel offers the Feedback form.
 */
export const ChatEvent = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("text"), text: z.string() }),
  z.strictObject({ type: z.literal("done"), truncated: z.literal(true).optional() }),
  z.strictObject({ type: z.literal("refused") }),
  z.strictObject({
    type: z.literal("failed"),
    error: z.string(),
    limit: z.literal("person_total").optional(),
  }),
]);
export type ChatEvent = z.infer<typeof ChatEvent>;

/**
 * `GET /api/chat/conversation` (story 6): the asking person's latest conversation in the Team, as its stored turns'
 * questions and answers, oldest first; `turns` is empty with none. No turn names its Finding, as the panel doesn't show
 * it, and nothing names the conversation or the person: no route takes either.
 */
export const ChatConversation = z.strictObject({
  team: z.string(),
  turns: z.array(z.strictObject({ question: z.string(), answer: z.string() })),
});
export type ChatConversation = z.infer<typeof ChatConversation>;

/**
 * Which limit refused a question: the person's questions this hour, the Team's chat spending today (UTC), or the
 * person's Total spending limit across every Team (#1710), so the panel words them apart.
 */
export const ChatLimit = z.enum(["person_hourly", "team_daily", "person_total"]);
export type ChatLimit = z.infer<typeof ChatLimit>;

/** A question refused at a limit (429): the words, and which limit. */
export const ChatLimitedBody = z.strictObject({ error: z.string(), limit: ChatLimit });
export type ChatLimitedBody = z.infer<typeof ChatLimitedBody>;
