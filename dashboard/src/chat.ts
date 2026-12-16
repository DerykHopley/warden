// Ask Warden's call (spec #1072, slice 2b-i; ADR 0012): a question about the Finding in focus, posted to
// `POST /api/chat/answers` with the Finding's id and nothing else of the page (Q11), and its answer read line by line
// as it streams in (`application/x-ndjson`, each line a `ChatEvent`). The panel shows each piece of text as it's handed
// on, then the line the answer ends with; a question refused before any answer gets its words in the answer's place.
// The panel asks through `askWardenInTeam`, so a question is only ever sent with a token /api/me confirmed the
// Finding's Team with. Story 6 (#1188): the person's latest conversation, read as the shell knows the Team, and New
// chat and Clear chat, each sent only with a token /api/me confirmed the Team with too.
import { ChatConversation, ChatEvent, ChatLimitedBody, type ChatQuestion } from "@warden/contracts";
import {
  askAboutTeam,
  callWarden,
  CHOOSE_A_TEAM,
  NOT_ANSWERING,
  parsed,
  retryAfterOf,
  sentence,
  serverError,
  TEAM_NOT_OPENED,
  tryAgainIn,
  type GetToken,
} from "./api.ts";
import { FINDING_GONE } from "./decisions.ts";
import { askInTeam, teamCheckWords, writeInTeam } from "./products.ts";

/** Warden's message until the first piece of the answer arrives. */
export const ASKING = "Warden is reading the Finding…";

/** The line after an answer that reached its length limit. */
export const ANSWER_CUT = "This answer reached its length limit, so it stops here.";

/** The line after whatever came before the model refused. */
export const ANSWER_REFUSED = "Warden can't answer that question.";

/** The line after an answer whose connection dropped before its end. */
export const STOPPED = "The answer stopped before the end. Try again.";

/** Warden's reply on a page with no Finding in focus: it makes no call. */
export const NO_FINDING =
  "Ask Warden answers about one Finding at a time for now. Open a Finding, then ask about it.";

/**
 * How a question ended. `answered`: the answer streamed, and `ending` is the line after its text (null when the text
 * stands as it is). `refused`: the server refused it before any answer, in `words`. `session-ended`: the session
 * ended, so nothing shows. `aborted`: the caller stopped it, so nothing more shows. `feedback`: it ended at the
 * asker's Total spending limit (#1710), so a Feedback button follows its words.
 */
export type AskResult =
  | { kind: "answered"; ending: string | null; feedback?: true }
  | { kind: "refused"; words: string; feedback?: true }
  | { kind: "session-ended" }
  | { kind: "aborted" };

const ANSWERS_PATH = "/api/chat/answers";

/**
 * The line after the text for each end event. A `done` answer with no words in it says Warden couldn't answer, so the
 * message is never an empty bubble.
 */
function endingOf(event: Exclude<ChatEvent, { type: "text" }>, said: string): string | null {
  switch (event.type) {
    case "done":
      if (event.truncated) return ANSWER_CUT;
      return said.trim() === "" ? ANSWER_REFUSED : null;
    case "refused":
      return ANSWER_REFUSED;
    case "failed":
      return event.error;
  }
}

/** The server's words as one sentence, or NOT_ANSWERING when it gave none. */
const wordsOf = async (res: Response) => {
  const error = await serverError(res);
  return error === null ? NOT_ANSWERING : sentence(error);
};

/** A question refused before any answer, worded by its status. */
async function refusalOf(res: Response): Promise<Extract<AskResult, { kind: "refused" }>> {
  const refused = (words: string) => ({ kind: "refused", words }) as const;
  switch (res.status) {
    case 400:
    case 413:
    case 502:
    case 503:
      return refused(await wordsOf(res));
    case 403:
      return refused(CHOOSE_A_TEAM);
    case 404:
      return refused(FINDING_GONE);
    case 409:
      return refused(TEAM_NOT_OPENED);
    case 429: {
      const retryAfter = retryAfterOf(res);
      const limited = ChatLimitedBody.safeParse(await res.json().catch(() => null));
      if (!limited.success) return refused(tryAgainIn(retryAfter));
      switch (limited.data.limit) {
        case "person_hourly":
          return refused(tryAgainIn(retryAfter, "questions this hour"));
        case "person_total":
          return { ...refused(sentence(limited.data.error)), feedback: true };
        default:
          return refused(sentence(limited.data.error));
      }
    }
    default:
      return refused(NOT_ANSWERING);
  }
}

/** One line of the stream as a ChatEvent, or null for a line that isn't one. */
function eventOf(line: string): ChatEvent | null {
  if (line.trim() === "") return null;
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  const event = ChatEvent.safeParse(value);
  return event.success ? event.data : null;
}

/**
 * Reads what's left of a body after its end event, setting it aside, until the server closes it or it breaks. The
 * server sends the question's trace inside the request after the end event (#1136): cancelling the body would end the
 * request and could cut that send short.
 */
async function readToClose(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  try {
    while (!(await reader.read()).done);
  } catch {
    // The body broke, or its request was aborted: there's nothing more to wait for.
  }
}

/**
 * Reads the answer's body as it arrives, handing on each piece of text, until its end event; the answer is finished
 * then, and the rest of the body is read in the background until the server closes it. A body that ends or breaks
 * first ends STOPPED, keeping what was handed on; one aborted ends `aborted`, handing on nothing more.
 */
async function readAnswer(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onText: (text: string) => void,
): Promise<AskResult> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  /** The text handed on so far. */
  let said = "";
  /** The end the line gives, or undefined to read on; text is handed on. */
  const take = (line: string): AskResult | undefined => {
    const event = eventOf(line);
    if (event === null) return undefined;
    if (event.type === "text") {
      said += event.text;
      onText(event.text);
      return undefined;
    }
    const ending = endingOf(event, said);
    return event.type === "failed" && event.limit === "person_total"
      ? { kind: "answered", ending, feedback: true }
      : { kind: "answered", ending };
  };
  /** Whether the end event came while the body was still open. */
  let ended = false;
  try {
    for (;;) {
      let read: Awaited<ReturnType<typeof reader.read>>;
      try {
        read = await reader.read();
      } catch {
        return signal.aborted ? { kind: "aborted" } : { kind: "answered", ending: STOPPED };
      }
      if (signal.aborted) return { kind: "aborted" };
      if (read.done) {
        return take(buffered + decoder.decode()) ?? { kind: "answered", ending: STOPPED };
      }
      buffered += decoder.decode(read.value, { stream: true });
      const lines = buffered.split("\n");
      buffered = lines.pop()!;
      for (const line of lines) {
        const end = take(line);
        if (end !== undefined) {
          ended = true;
          return end;
        }
      }
    }
  } finally {
    if (ended) void readToClose(reader);
    else reader.cancel().catch(() => {});
  }
}

/**
 * Asks Warden `question` about one Finding, handing each piece of the answer to `onText` as it arrives. The route has
 * its own 429s (the person's hourly limit, the Team's daily one and the person's Total spending limit), so they come
 * back here to be worded apart from the sign-in check's. Aborting `signal` stops the request and its answer.
 */
export async function askWarden(
  getToken: GetToken,
  question: ChatQuestion,
  { signal, onText }: { signal: AbortSignal; onText: (text: string) => void },
): Promise<AskResult> {
  const res = await callWarden(getToken, ANSWERS_PATH, {
    method: "POST",
    body: { finding_id: question.finding_id, question: question.question },
    ownLimit: true,
    signal,
  });
  if (signal.aborted) return { kind: "aborted" };
  if (!(res instanceof Response)) {
    if (res.kind === "session-ended") return res;
    // `ownLimit` sends every 429 back as the Response, so only no answer at all is left.
    return { kind: "refused", words: NOT_ANSWERING };
  }
  if (res.status !== 200) return refusalOf(res);
  if (res.body === null) return { kind: "answered", ending: STOPPED };
  return readAnswer(res.body, signal, onText);
}

/**
 * Asks as `askWarden` does, but only once /api/me says the session is in `team`, the Team of the Finding asked about,
 * and with the token that answer was asked with (`writeInTeam`): right after a Team switch Clerk can still hand out a
 * token for the Team just left, and the server reads the Team from the token, so a question sent with a later token
 * could be answered about the other Team's Finding. While /api/me names another Team, or gives no answer, nothing is
 * sent and the Team check's refusal is worded in the answer's place.
 */
export async function askWardenInTeam(
  getToken: GetToken,
  team: string | null,
  question: ChatQuestion,
  asking: { signal: AbortSignal; onText: (text: string) => void },
): Promise<AskResult> {
  const result = await writeInTeam(getToken, team, (confirmed) =>
    asking.signal.aborted
      ? Promise.resolve({ kind: "aborted" } as const)
      : askWarden(confirmed, question, asking),
  );
  if (asking.signal.aborted) return { kind: "aborted" };
  switch (result.kind) {
    case "too-many-sign-ins":
    case "team-not-opened":
    case "not-answering":
      return { kind: "refused", words: teamCheckWords(result) };
    default:
      return result;
  }
}

/** The muted line in the chat when the person's latest conversation couldn't be read. */
export const LOAD_FAILED = "Warden couldn't load your last conversation.";

/** The line under the header when New chat is refused. */
export const NEW_CHAT_REFUSED = "Warden couldn't start a new chat. Try again.";

/** The line under the header when Clear chat is refused. */
export const CLEAR_CHAT_REFUSED = "Warden couldn't clear your chat. Try again.";

/**
 * The person's latest conversation (story 6): `loaded` with its turns, oldest first; `failed` for any answer but one
 * (not answering, a 5xx, a body that isn't a conversation, or one about another Team); `session-ended` when the
 * session ended.
 */
export type LoadResult =
  | { kind: "loaded"; turns: ChatConversation["turns"] }
  | { kind: "failed" }
  | { kind: "session-ended" };

const CONVERSATION_PATH = "/api/chat/conversation";
const CONVERSATIONS_PATH = "/api/chat/conversations";

async function fetchConversation(
  getToken: GetToken,
  signal: AbortSignal,
): Promise<
  | { kind: "conversation"; conversation: ChatConversation }
  | { kind: "failed" }
  | { kind: "session-ended" }
> {
  const res = await callWarden(getToken, CONVERSATION_PATH, { signal });
  if (!(res instanceof Response)) return res.kind === "session-ended" ? res : { kind: "failed" };
  const conversation = await parsed(res, ChatConversation);
  return conversation === undefined ? { kind: "failed" } : { kind: "conversation", conversation };
}

/**
 * Reads the person's latest conversation in `team`, only once /api/me says the session is in it and with the token
 * that answer was asked with (`askInTeam`); a conversation about another Team is asked again (`askAboutTeam`), then
 * fails, so one Team's turns never show in another's chat. Aborting `signal` stops the read.
 */
export async function loadConversation(
  getToken: GetToken,
  team: string,
  signal: AbortSignal,
): Promise<LoadResult> {
  const result = await askAboutTeam(
    () => askInTeam(getToken, team, (confirmed) => fetchConversation(confirmed, signal)),
    (answer) => (answer.kind === "conversation" ? answer.conversation.team : undefined),
    team,
    signal,
  );
  if (result.kind === "conversation") return { kind: "loaded", turns: result.conversation.turns };
  return result.kind === "session-ended" ? result : { kind: "failed" };
}

/** How New chat or Clear chat ended: `done` (204), `refused` in `words`, or the session ended. */
export type ChangeResult =
  { kind: "done" } | { kind: "refused"; words: string } | { kind: "session-ended" };

/**
 * Sends `method` to `/api/chat/conversations` only once /api/me says the session is in `team`, with that answer's token
 * (`writeInTeam`). Any answer but a 204 is refused in `refusedWords`; a Team check that refused says its own words.
 */
async function changeConversations(
  getToken: GetToken,
  team: string | null,
  method: "POST" | "DELETE",
  refusedWords: string,
): Promise<ChangeResult> {
  const result = await writeInTeam(getToken, team, async (confirmed): Promise<ChangeResult> => {
    const res = await callWarden(confirmed, CONVERSATIONS_PATH, { method });
    if (!(res instanceof Response)) {
      return res.kind === "session-ended" ? res : { kind: "refused", words: refusedWords };
    }
    return res.status === 204 ? { kind: "done" } : { kind: "refused", words: refusedWords };
  });
  switch (result.kind) {
    case "too-many-sign-ins":
    case "team-not-opened":
    case "not-answering":
      return { kind: "refused", words: teamCheckWords(result) };
    default:
      return result;
  }
}

/** New chat: the person's next question starts a new conversation (`POST /api/chat/conversations`). */
export const startNewChat = (getToken: GetToken, team: string | null) =>
  changeConversations(getToken, team, "POST", NEW_CHAT_REFUSED);

/** Clear chat: every conversation of the person's in the Team is deleted (`DELETE /api/chat/conversations`). */
export const clearChat = (getToken: GetToken, team: string | null) =>
  changeConversations(getToken, team, "DELETE", CLEAR_CHAT_REFUSED);
