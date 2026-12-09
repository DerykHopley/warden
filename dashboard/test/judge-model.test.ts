// The Judge's model's change (spec #225, story 10) and its reading of the server's 400 (#1232): a 400 is told apart
// from every other refusal, and read into one plain sentence by URL or Model name, or the line under Save. What each
// refusal shows is JudgeModelSection.test.tsx's.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { judgeModelRefusal, REFUSED_MODEL, setJudgeModel } from "../src/judge-model.ts";
import { fetchMock, json, meIn, serve } from "./fake-api.ts";

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const getToken = async () => "session-token" as string | null;
const OWN = { url: "http://models.example.com/v1", model: "llama-3" };
const URL_REFUSED = "Warden doesn't take this URL. Check it and try again.";

describe("setJudgeModel", () => {
  it.each([
    [
      "a 400 as invalid, with the server's words",
      () => json(400, { error: "local_model.url: its scheme isn't https" }),
      { kind: "invalid", words: "local_model.url: its scheme isn't https" },
    ],
    ["a 403", () => json(403, {}), { kind: "forbidden" }],
  ] as const)("reads %s", async (_case, answer, expected) => {
    serve({ me: meIn("org_kauri", "admin"), setJudgeModel: answer });
    expect(await setJudgeModel(getToken, "org_kauri", OWN)).toEqual(expected);
  });
});

/** Every sentence a reading shows, by field and under Save, as one text to search for code names. */
const shown = (read: ReturnType<typeof judgeModelRefusal>) =>
  [...Object.values(read.fields), read.general].join(" ");

describe("judgeModelRefusal", () => {
  // Every reason the server's URL rule gives (`checkJudgeUrl`, `checkTarget`), each kind of address it names included.
  it.each([
    "it's over 2048 characters",
    "it isn't a URL",
    "it holds a user name or password",
    "it holds a query",
    "it holds a fragment",
    "its scheme isn't https",
    "its host doesn't resolve",
    "its host is an unspecified address",
    "its host is a private address",
    "its host is a loopback address",
    "its host is a link-local address",
    "its host is a local-use NAT64 address",
    "its host is a 6to4 address",
    "its host is a unique local address",
    "its host is an unreadable address",
  ])("keeps the URL rule's reason (%s) as the sentence under URL, with no code name", (reason) => {
    const read = judgeModelRefusal(`local_model.url: ${reason}`);

    expect(read).toEqual({ fields: { url: reason }, general: null });
    expect(shown(read)).not.toMatch(/local_model/);
  });

  // The schema's refusals and anything else are the server's words, not written for people: a plain sentence instead.
  it.each([
    ["the schema's wrong type", "isn't text"],
    ["the schema's missing field", "is missing"],
    ["words the URL rule never gives", "its host is somewhere else"],
  ])("reads a URL refused in %s as a plain sentence under URL", (_case, words) => {
    const read = judgeModelRefusal(`local_model.url: ${words}`);

    expect(read).toEqual({ fields: { url: URL_REFUSED }, general: null });
    expect(shown(read)).not.toMatch(/local_model/);
    expect(shown(read)).not.toContain(words);
  });

  it.each([
    ["empty", "is empty", "Add a model name."],
    ["only spaces", "is only spaces", "A model name can't be only spaces."],
    ["too long", "is over 200 characters", "A model name can be at most 200 characters."],
    [
      "holding a control character",
      "holds a control character",
      "A model name can't hold a control character, such as a tab or a line break.",
    ],
    [
      "in other words",
      "isn't text",
      "Warden doesn't take this model name. Check it and try again.",
    ],
  ])("reads a model name %s as its sentence under Model name", (_case, words, sentence) => {
    const read = judgeModelRefusal(`local_model.model: ${words}`);

    expect(read).toEqual({ fields: { model: sentence }, general: null });
    expect(shown(read)).not.toMatch(/local_model/);
  });

  it("reads both fields of a schema 400, each under its own", () => {
    expect(judgeModelRefusal("local_model.url: isn't text; local_model.model: is empty")).toEqual({
      fields: { url: URL_REFUSED, model: "Add a model name." },
      general: null,
    });
  });

  it.each([
    ["the body", "body: isn't a JSON object"],
    ["the model as a whole", "local_model: isn't an object"],
    ["a field the form doesn't show", "local_model: holds a field Warden doesn't take: key"],
    ["a field outside the model", "url: is missing"],
    ["no <path>: shape", "Something went wrong"],
    ["no words", ""],
  ])(
    "reads a 400 naming %s as only the line under Save, never the server's words",
    (_case, words) => {
      expect(judgeModelRefusal(words)).toEqual({ fields: {}, general: REFUSED_MODEL });
      expect(REFUSED_MODEL).toBe("Warden refused this model. Check each field and try again.");
    },
  );
});
