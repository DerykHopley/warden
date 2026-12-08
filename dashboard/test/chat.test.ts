// Ask Warden's call (spec #1072, slice 2b-i): the question it posts, and how it reads the answer's NDJSON stream as it
// arrives: a line that isn't a ChatEvent skipped, and a body that ends or breaks before its end event kept as far as it
// got, then STOPPED. Story 6 (#1188): the latest conversation's read, New chat and Clear chat, each only after /api/me
// confirms the Team. What the panel shows for each end and each refusal is AskWardenPanel.test.tsx's.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NOT_ANSWERING, TEAM_NOT_OPENED, type GetToken } from "../src/api.ts";
import {
  ANSWER_REFUSED,
  askWarden,
  askWardenInTeam,
  CLEAR_CHAT_REFUSED,
  clearChat,
  loadConversation,
  NEW_CHAT_REFUSED,
  startNewChat,
  STOPPED,
} from "../src/chat.ts";
import {
  authorizations,
  callsTo,
  fetchMock,
  json,
  meIn,
  noContent,
  serve,
  TEAM_NOT_CREATED,
  type Routes,
} from "./fake-api.ts";

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const FINDING = "3f9a1c2e-0000-4000-8000-000000000001";
const getToken = async () => "session-token" as string | null;

/**
 * A 200 NDJSON answer whose body sends `chunks` as they are, one a read, then ends, or errors once they're read when
 * `error` is given.
 */
function ndjson(chunks: string[], { error }: { error?: Error } = {}) {
  const encoder = new TextEncoder();
  const left = [...chunks];
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = left.shift();
      if (chunk !== undefined) controller.enqueue(encoder.encode(chunk));
      else if (error === undefined) controller.close();
      else controller.error(error);
    },
  });
  return new Response(body, { status: 200, headers: { "Content-Type": "application/x-ndjson" } });
}

const line = (event: unknown) => `${JSON.stringify(event)}\n`;

/** Asks about FINDING, with every piece of text the answer streams kept in order. */
async function ask(question = "What is this?") {
  const texts: string[] = [];
  const result = await askWarden(
    getToken,
    { finding_id: FINDING, question },
    { signal: new AbortController().signal, onText: (text) => texts.push(text) },
  );
  return { result, texts };
}

describe("askWarden", () => {
  it("posts the Finding's id and the question as typed, and nothing else, as JSON with the bearer token", async () => {
    serve({ chatAnswer: () => ndjson([line({ type: "done" })]) });

    await ask("  What is this?  ");

    const [[, init]] = callsTo("/api/chat/answers") as [[string, RequestInit]];
    expect(init.method).toBe("POST");
    const headers = new Headers(init.headers);
    expect(headers.get("Authorization")).toBe("Bearer session-token");
    expect(headers.get("Content-Type")).toBe("application/json");
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["finding_id", "question"]);
    expect(body).toEqual({ finding_id: FINDING, question: "  What is this?  " });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("hands on each piece of text as it reads it, a line cut across two reads joined, and ends at done", async () => {
    const text = line({ type: "text", text: "A secret " });
    serve({
      chatAnswer: () =>
        ndjson(
          [text.slice(0, 9), text.slice(9), line({ type: "text", text: "is committed." })].concat(
            line({ type: "done" }),
          ),
        ),
    });

    expect(await ask()).toEqual({
      result: { kind: "answered", ending: null },
      texts: ["A secret ", "is committed."],
    });
  });

  it("shows the answer finished at its end event, then reads the body on to its close without cancelling it (#1136)", async () => {
    // After the end event the server sends the question's trace inside the request, then closes the body: cancelling
    // it would end the request and could cut that send short.
    const encoder = new TextEncoder();
    const chunks = [line({ type: "text", text: "A secret." }), line({ type: "done" })];
    const cancelled = vi.fn();
    /** Whether the body was asked for more after its end event, while the server holds it open. */
    let askedPastEnd = false;
    let closeBody!: () => void;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          const chunk = chunks.shift();
          if (chunk !== undefined) {
            controller.enqueue(encoder.encode(chunk));
            return;
          }
          askedPastEnd = true;
          return new Promise<void>((resolve) => {
            closeBody = () => {
              controller.close();
              resolve();
            };
          });
        },
        cancel: cancelled,
      },
      { highWaterMark: 0 },
    );
    serve({
      chatAnswer: () =>
        new Response(body, { status: 200, headers: { "Content-Type": "application/x-ndjson" } }),
    });

    // Finished at the end event, while the body is still open.
    expect(await ask()).toEqual({
      result: { kind: "answered", ending: null },
      texts: ["A secret."],
    });
    expect(cancelled).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(askedPastEnd).toBe(true));

    // The server closes it once the trace is sent: it ends as it was read, never cancelled.
    closeBody();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(cancelled).not.toHaveBeenCalled();
  });

  it("keeps the text so far and ends STOPPED when the body ends before an end event", async () => {
    serve({ chatAnswer: () => ndjson([line({ type: "text", text: "A secret is" })]) });

    expect(await ask()).toEqual({
      result: { kind: "answered", ending: STOPPED },
      texts: ["A secret is"],
    });
  });

  it("keeps the text so far and ends STOPPED when reading the body throws", async () => {
    serve({
      chatAnswer: () =>
        ndjson([line({ type: "text", text: "A secret is" })], {
          error: new TypeError("terminated"),
        }),
    });

    expect(await ask()).toEqual({
      result: { kind: "answered", ending: STOPPED },
      texts: ["A secret is"],
    });
  });

  it("skips a line that isn't a ChatEvent between two good ones", async () => {
    serve({
      chatAnswer: () =>
        ndjson([
          line({ type: "text", text: "A secret " }),
          "not json at all\n",
          line({ type: "text", text: 42 }),
          line({ type: "text", text: "is committed." }),
          line({ type: "done" }),
        ]),
    });

    expect(await ask()).toEqual({
      result: { kind: "answered", ending: null },
      texts: ["A secret ", "is committed."],
    });
  });

  it("ends STOPPED for a body of nothing but bad lines", async () => {
    serve({ chatAnswer: () => ndjson(["{}\n", "[1, 2]\n", "nope"]) });

    expect(await ask()).toEqual({ result: { kind: "answered", ending: STOPPED }, texts: [] });
  });

  it.each([
    [
      "only blank text",
      [
        line({ type: "text", text: "  " }),
        line({ type: "text", text: "\n" }),
        line({ type: "done" }),
      ],
      ["  ", "\n"],
    ],
  ])("ends with ANSWER_REFUSED's words for a done answer with %s", async (_why, chunks, texts) => {
    serve({ chatAnswer: () => ndjson(chunks) });

    expect(await ask()).toEqual({ result: { kind: "answered", ending: ANSWER_REFUSED }, texts });
  });
});

describe("askWardenInTeam", () => {
  const question = { finding_id: FINDING, question: "What is this?" };
  const asking = () => ({ signal: new AbortController().signal, onText: () => {} });

  it("posts with the token /api/me confirmed the Team with, not a later one", async () => {
    let tokens = 0;
    const freshTokens = async () => `token-${++tokens}` as string | null;
    serve({
      me: meIn("org_a"),
      chatAnswer: () => ndjson([line({ type: "text", text: "A secret." }), line({ type: "done" })]),
    });

    expect(await askWardenInTeam(freshTokens, "org_a", question, asking())).toEqual({
      kind: "answered",
      ending: null,
    });
    expect(authorizations("/api/chat/answers")).toEqual(["Bearer token-1"]);
  });

  it("posts nothing while /api/me names another Team, and says Warden's server isn't answering", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      serve({ me: meIn("org_left"), chatAnswer: () => ndjson([line({ type: "done" })]) });
      const answer = askWardenInTeam(getToken, "org_a", question, asking());
      await vi.runAllTimersAsync();

      expect(await answer).toEqual({ kind: "refused", words: NOT_ANSWERING });
      expect(callsTo("/api/chat/answers")).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ends the session when /api/me says it has ended, and posts nothing", async () => {
    serve({ me: () => json(401, {}), chatAnswer: () => ndjson([line({ type: "done" })]) });

    expect(await askWardenInTeam(getToken, "org_a", question, asking())).toEqual({
      kind: "session-ended",
    });
    expect(callsTo("/api/chat/answers")).toHaveLength(0);
  });

  it("posts nothing once the question was stopped during the Team check", async () => {
    serve({ me: meIn("org_a"), chatAnswer: () => ndjson([line({ type: "done" })]) });
    const stop = new AbortController();
    stop.abort();

    expect(
      await askWardenInTeam(getToken, "org_a", question, { signal: stop.signal, onText: () => {} }),
    ).toEqual({ kind: "aborted" });
    expect(callsTo("/api/chat/answers")).toHaveLength(0);
  });
});

/** A getToken that hands out a new token each time it's asked: token-1, token-2, … */
function freshTokens() {
  let tokens = 0;
  return async () => `token-${++tokens}` as string | null;
}

/** Runs `call` with the timers faked, so the Team check's tries for another Team pass at once. */
async function withFakeTimers<T>(call: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const result = call();
    await vi.runAllTimersAsync();
    return await result;
  } finally {
    vi.useRealTimers();
  }
}

const turns = [
  { question: "Is this key live?", answer: "Yes. Revoke it." },
  { question: "And then?", answer: "Remove it from the file." },
];

describe("loadConversation", () => {
  const load = (getToken: GetToken = freshTokens(), team = "org_a") =>
    loadConversation(getToken, team, new AbortController().signal);

  it("reads the person's latest conversation with the token /api/me confirmed the Team with, not a later one", async () => {
    serve({ me: meIn("org_a"), chatConversation: () => json(200, { team: "org_a", turns }) });

    expect(await load()).toEqual({ kind: "loaded", turns });
    expect(authorizations("/api/chat/conversation")).toEqual(["Bearer token-1"]);
  });

  it("reads nothing while /api/me names another Team, and fails", async () => {
    serve({ me: meIn("org_left"), chatConversation: () => json(200, { team: "org_a", turns }) });

    expect(await withFakeTimers(() => load())).toEqual({ kind: "failed" });
    expect(callsTo("/api/chat/conversation")).toHaveLength(0);
  });

  it("asks again when the conversation is about another Team, and fails rather than show it", async () => {
    serve({ me: meIn("org_a"), chatConversation: () => json(200, { team: "org_left", turns }) });

    expect(await withFakeTimers(() => load())).toEqual({ kind: "failed" });
    expect(callsTo("/api/chat/conversation").length).toBeGreaterThan(1);
  });

  it.each<[string, () => Response]>([
    ["a 500", () => json(500, { error: "boom" })],
    ["a body that isn't a conversation", () => json(200, { team: "org_a", turns: [{}] })],
    ["a body that isn't JSON", () => new Response("<html>", { status: 200 })],
    [
      "a fetch that throws",
      () => {
        throw new TypeError("Failed to fetch");
      },
    ],
  ])("fails on %s", async (_why, answer) => {
    serve({ me: meIn("org_a"), chatConversation: answer });

    expect(await load()).toEqual({ kind: "failed" });
  });

  it.each<[string, Routes]>([
    ["/api/me", { me: () => json(401, {}) }],
    ["the read", { me: meIn("org_a"), chatConversation: () => json(401, {}) }],
  ])("ends the session when %s says it has ended", async (_where, routes) => {
    serve(routes);

    expect(await load()).toEqual({ kind: "session-ended" });
  });
});

describe.each([
  ["startNewChat", startNewChat, "POST", NEW_CHAT_REFUSED],
  ["clearChat", clearChat, "DELETE", CLEAR_CHAT_REFUSED],
] as const)("%s", (_name, change, method, refusedWords) => {
  const answering = (answer: () => Response): Routes =>
    method === "POST" ? { newChat: answer } : { clearChat: answer };
  const sent = () =>
    callsTo("/api/chat/conversations").filter(([, init]) => init?.method === method);

  it(`sends ${method} /api/chat/conversations with the token /api/me confirmed the Team with`, async () => {
    serve({ me: meIn("org_a"), ...answering(noContent) });

    expect(await change(freshTokens(), "org_a")).toEqual({ kind: "done" });
    expect(sent()).toHaveLength(1);
    expect(authorizations("/api/chat/conversations")).toEqual(["Bearer token-1"]);
  });

  // Both share changeConversations: the Team check and each refusal run once, through startNewChat. clearChat keeps one
  // refusal, the only test of its own words.
  if (method === "POST") {
    it("sends nothing while /api/me names another Team, and says the Team check's words", async () => {
      serve({ me: meIn("org_left"), ...answering(noContent) });

      expect(await withFakeTimers(() => change(freshTokens(), "org_a"))).toEqual({
        kind: "refused",
        words: NOT_ANSWERING,
      });
      expect(sent()).toHaveLength(0);
    });

    it("says the Team check's words for a Team not opened on Warden", async () => {
      serve({ me: () => json(409, TEAM_NOT_CREATED), ...answering(noContent) });

      expect(await change(getToken, "org_a")).toEqual({
        kind: "refused",
        words: TEAM_NOT_OPENED,
      });
      expect(sent()).toHaveLength(0);
    });
  }

  it.each(
    (
      [
        ["a 500", () => json(500, { error: "boom" })],
        ["a 200", () => json(200, {})],
        [
          "a fetch that throws",
          () => {
            throw new TypeError("Failed to fetch");
          },
        ],
      ] satisfies [string, () => Response][]
    ).filter(([why]) => method === "POST" || why === "a 500"),
  )("is refused in its own words on %s", async (_why, answer) => {
    serve({ me: meIn("org_a"), ...answering(answer) });

    expect(await change(getToken, "org_a")).toEqual({ kind: "refused", words: refusedWords });
  });
});
