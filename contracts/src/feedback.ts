// Feedback (#1712): a signed-in person sends it from the Feedback button, with or without a Team; only an Operator reads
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

/** `SendFeedbackBody`'s refusal for text over FEEDBACK_TEXT_MAX; the server's too-big body answers it too. */
export const FEEDBACK_TOO_LONG =
  "Feedback holds at most 2,000 characters; shorten it and send again";

/** `SendFeedbackBody`'s refusal for text holding a control character (`holdsControl`). */
const CONTROL_IN_TEXT =
  "Your Feedback holds a character Warden can't keep; take it out and send again";

/** `SendFeedbackBody`'s refusal for a page that isn't a path. */
const NOT_A_PAGE = "The page is a path on Warden, such as /findings";

/**
 * `SendFeedbackBody`'s one line for a body the Feedback form never sends: not an object, a page or tick box missing or
 * of the wrong type, or a field beyond the three.
 */
const UNREADABLE = "Warden couldn't read this Feedback; send it from the Feedback form";

/**
 * Whether `text` holds a control character (C0, DEL or C1) other than those `allowed`. Postgres can't store NUL, and
 * reads some others (U+001C to U+001F, U+0085) as spaces where JavaScript's trim doesn't, so text of those alone would
 * pass here as not blank and fail the table's check. Refusing them keeps every refusal a 400.
 */
function holdsControl(text: string, allowed: string): boolean {
  for (const char of text) {
    const code = char.charCodeAt(0);
    if ((code < 0x20 || (code >= 0x7f && code <= 0x9f)) && !allowed.includes(char)) return true;
  }
  return false;
}

/**
 * A page's path as Warden's own address bar has it: a slash, then no space, control character, query or fragment, so
 * no Finding id or search a query could carry is kept.
 */
const FeedbackPage = z
  .string({ error: UNREADABLE })
  .max(FEEDBACK_PAGE_MAX, NOT_A_PAGE)
  .regex(/^\/[^\s?#]*$/, NOT_A_PAGE)
  .refine((page) => !holdsControl(page, ""), NOT_A_PAGE);

/**
 * `POST /api/feedback`'s body: the text (trimmed, then 1 to 2,000 characters, with no control character but a tab or a
 * new line), the page it was sent from, and the tick box, "You can contact me about this". Each refusal is one plain
 * sentence the person reads as it is, never zod's own words: the route answers the first one. Answered 201 with no
 * body.
 */
export const SendFeedbackBody = z.strictObject(
  {
    text: z
      .string({ error: NO_TEXT })
      .trim()
      .refine((text) => !holdsControl(text, "\t\n\r"), CONTROL_IN_TEXT)
      .min(1, NO_TEXT)
      .max(FEEDBACK_TEXT_MAX, FEEDBACK_TOO_LONG),
    page: FeedbackPage,
    contactOk: z.boolean({ error: UNREADABLE }),
  },
  { error: UNREADABLE },
);
export type SendFeedbackBody = z.infer<typeof SendFeedbackBody>;

/**
 * One piece of Feedback on an Operator's page: its text, page and time, whether its sender ticked the box, and their
 * email, read from Clerk only when they did (null when they didn't, or when Clerk couldn't give it). Never the sender's
 * user id. `deletedAccount`: its sender deleted their account (#1725), so it names nobody and can't be ticked.
 */
export const FeedbackItem = z
  .strictObject({
    id: z.uuid(),
    text: z.string(),
    page: z.string(),
    sentAt: DateTime,
    contactOk: z.boolean(),
    email: z.string().min(1).nullable(),
    deletedAccount: z.boolean(),
  })
  .refine((item) => item.contactOk || item.email === null, {
    message: "An email shows only when its sender ticked the box",
    path: ["email"],
  })
  .refine((item) => !item.deletedAccount || !item.contactOk, {
    message: "A deleted account's Feedback isn't ticked",
    path: ["contactOk"],
  });
export type FeedbackItem = z.infer<typeof FeedbackItem>;

/** `GET /api/feedback`, an Operator's: every piece of Feedback, newest first. Anyone else gets a 404. */
export const FeedbackListBody = z.strictObject({ feedback: z.array(FeedbackItem) });
export type FeedbackListBody = z.infer<typeof FeedbackListBody>;
