// The OpenRouter fake (`fake-openrouter.ts`, spec #1072, slice 2b-i): a streamed request gets the canned answer's
// pieces, OpenRouter's usage chunk and `[DONE]`, which Ask Warden's own streaming model reads whole; any other request
// gets a 400; and the log holds each request's body, never its key. These call the fake's own handler, with their own
// log, as discord-fake.spec.ts tests its fake: no page, no sign-in, and nothing the e2e server's own fake holds changes.
import { readFileSync, writeFileSync } from "node:fs";
import { chatStreamingModel } from "../server/src/modules/chat/answers.ts";
import {
  ANSWER,
  ANSWER_PIECES,
  ANSWER_USAGE,
  createFakeOpenRouter,
  fakeFetch,
  type Logged,
} from "./fake-openrouter.ts";
import { expect, SIGNS_IN_ITSELF, test } from "./session.ts";

const COMPLETIONS = "https://openrouter.ai/api/v1/chat/completions";
const KEY = "e2e-openrouter-key-unused";

/** The fake's fetch, logging to `log`, and failing any call it would pass on. */
function fetchOverFake(log: string) {
  writeFileSync(log, "");
  return fakeFetch(createFakeOpenRouter({ log }), () => {
    throw new Error("the OpenRouter fake passed a call on");
  });
}

const post = (fetch: typeof globalThis.fetch, body: unknown) =>
  fetch(COMPLETIONS, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${KEY}` },
    body: JSON.stringify(body),
  });

/** Each `data:` field of a server-sent events body, in order. */
const dataOf = (text: string) =>
  text
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => line.slice("data: ".length));

test(
  "the OpenRouter fake streams a streamed request's answer in pieces, then the usage chunk and [DONE]",
  SIGNS_IN_ITSELF,
  // eslint-disable-next-line no-empty-pattern
  async ({}, testInfo) => {
    const fetch = fetchOverFake(testInfo.outputPath("fake-openrouter.jsonl"));

    const res = await post(fetch, {
      model: "anthropic/claude-haiku-5.5",
      messages: [{ role: "user", content: "What is this?" }],
      stream: true,
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/event-stream");
    const data = dataOf(await res.text());
    expect(data.at(-1)).toBe("[DONE]");
    const chunks = data.slice(0, -1).map(
      (field) =>
        JSON.parse(field) as {
          choices: { delta: { content: string }; finish_reason: string | null }[];
          usage?: { cost?: number };
        },
    );
    expect(ANSWER_PIECES.length).toBeGreaterThanOrEqual(2);
    expect(chunks.slice(0, -1).map((chunk) => chunk.choices[0]!.delta.content)).toEqual([
      ...ANSWER_PIECES,
    ]);
    const usage = chunks.at(-1)!;
    expect(usage.choices[0]!.finish_reason).toBe("stop");
    expect(usage.usage).toMatchObject(ANSWER_USAGE);
  },
);

test(
  "Ask Warden's streaming model reads the fake's answer whole, each piece as it comes, with its stated cost",
  SIGNS_IN_ITSELF,
  // eslint-disable-next-line no-empty-pattern
  async ({}, testInfo) => {
    const log = testInfo.outputPath("fake-openrouter.jsonl");
    const model = chatStreamingModel({ apiKey: KEY, fetch: fetchOverFake(log) });

    const pieces: string[] = [];
    const stream = await model.stream([{ role: "user", content: "What is this?" }]);
    const answer = await stream.read((text) => pieces.push(text));

    expect(pieces).toEqual([...ANSWER_PIECES]);
    expect(answer).toMatchObject({ refusal: false, content: ANSWER });
    expect(answer).not.toHaveProperty("truncated");
    expect(answer.usage).toMatchObject({ costUsd: ANSWER_USAGE.cost });
    // The log holds the request's body, as the server sent it, and never its key.
    const text = readFileSync(log, "utf8");
    expect(text).not.toContain(KEY);
    const [logged] = text
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as Logged);
    expect(logged).toMatchObject({
      method: "POST",
      path: "/api/v1/chat/completions",
      body: { stream: true, provider: { zdr: true } },
    });
  },
);

test(
  "the OpenRouter fake answers a request that doesn't stream, as the Judge's, with a 400",
  SIGNS_IN_ITSELF,
  // eslint-disable-next-line no-empty-pattern
  async ({}, testInfo) => {
    const log = testInfo.outputPath("fake-openrouter.jsonl");
    const fetch = fetchOverFake(log);

    const unstreamed = await post(fetch, {
      model: "anthropic/claude-haiku-5.5",
      messages: [{ role: "user", content: "Judge this session" }],
    });
    const otherPath = await fetch("https://openrouter.ai/api/v1/models");

    expect(unstreamed.status).toBe(400);
    expect(otherPath.status).toBe(400);
    expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(2);
  },
);

test(
  "the OpenRouter fake's fetch passes every other address on",
  SIGNS_IN_ITSELF,
  // eslint-disable-next-line no-empty-pattern
  async ({}) => {
    const passedOn: string[] = [];
    const fetch = fakeFetch(createFakeOpenRouter(), async (input) => {
      passedOn.push(String(input));
      return new Response(null, { status: 204 });
    });
    await fetch("https://api.github.com/app");
    expect(passedOn).toEqual(["https://api.github.com/app"]);
  },
);
