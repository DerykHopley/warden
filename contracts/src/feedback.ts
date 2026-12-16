// Feedback (#1712): a signed-in person sends it from the page footer, with or without a Team; only an Operator reads
// and deletes it. A piece holds the text, the page's path, whether its sender may be contacted, and when it was sent:
// never a Finding, a Repo name or session content, so the page is a path alone, with no query or fragment.
import { z } from "zod";
import { DateTime } from "./finding.ts";

/** The most characters a piece of Feedback holds, after trimming. */
export const FEEDBACK_TEXT_MAX = 2000;

/** The most characters a piece of Feedback's page path holds. */
export const FEEDBACK_PAGE_MAX = 200;

/** The pieces of Feedback one person may send in an hour. */
export const FEEDBACK_PER_HOUR = 5;

/** `SendFeedbackBody`'s refusal for no text: missing, empty or spaces only. */
const NO_TEXT = "Write your Feedback before you send it";

/**
 * A page's path as Warden's own address bar has it: a slash, then no space, query or fragment, so no Finding id or
 * search a query could carry is kept.
 */
const FeedbackPage = z
  .string()
  .max(FEEDBACK_PAGE_MAX)
  .regex(/^\/[^\s?#]*$/, "The page is a path on Warden, such as /findings");

/**
 * `POST /api/feedback`'s body: the text (trimmed, then 1 to 2,000 characters), the page it was sent from, and the tick
 * box, "You can contact me about this". Each refusal of the text is one plain sentence the person reads as it is: the
 * route answers the first one. Answered 201 with no body.
 */
export const SendFeedbackBody = z.strictObject({
  text: z
    .string({ error: NO_TEXT })
    .trim()
    .min(1, NO_TEXT)
    .max(FEEDBACK_TEXT_MAX, "Feedback holds at most 2,000 characters; shorten it and send again"),
  page: FeedbackPage,
  contactOk: z.boolean(),
});
export type SendFeedbackBody = z.infer<typeof SendFeedbackBody>;

/**
 * One piece of Feedback on an Operator's page: its text, page and time, whether its sender ticked the box, and their
 * email, read from Clerk only when they did (null when they didn't, or when Clerk couldn't give it). Never the sender's
 * user id.
 */
export const FeedbackItem = z
  .strictObject({
    id: z.uuid(),
    text: z.string(),
    page: z.string(),
    sentAt: DateTime,
    contactOk: z.boolean(),
    email: z.string().min(1).nullable(),
  })
  .refine((item) => item.contactOk || item.email === null, {
    message: "An email shows only when its sender ticked the box",
    path: ["email"],
  });
export type FeedbackItem = z.infer<typeof FeedbackItem>;

/** `GET /api/feedback`, an Operator's: every piece of Feedback, newest first. Anyone else gets a 404. */
export const FeedbackListBody = z.strictObject({ feedback: z.array(FeedbackItem) });
export type FeedbackListBody = z.infer<typeof FeedbackListBody>;
