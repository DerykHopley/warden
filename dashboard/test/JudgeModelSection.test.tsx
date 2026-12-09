// Setup's Judge's model section (spec #225, story 10), hidden from Setup until a desktop app needs it (spec #1072, Q16),
// rendered alone over the fake API: how it shows a refused save (#1232). A 400 reads as one plain sentence by URL or
// Model name, or the line under Save; every other refusal keeps its words.
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tryAgainIn } from "../src/api.ts";
import { JudgeModelSection } from "../src/JudgeModelSection.tsx";
import { deferred, fetchMock, json, meIn, serve, type Routes } from "./fake-api.ts";

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Renders an Admin's section in Kauri, on OpenRouter, over the fake API. */
function renderSection(routes: Routes = {}) {
  serve({
    me: meIn("org_kauri", "admin"),
    judgeModel: () => json(200, { local_model: null }),
    ...routes,
  });
  const given = {
    getToken: vi.fn(async () => "session-token" as string | null),
    me: {
      userId: "user_1",
      team: "org_kauri",
      role: "admin" as const,
      level: "quick" as const,
      firstVisit: false,
    },
    onSessionEnded: vi.fn(),
    refreshMe: vi.fn(),
    roleChanged: vi.fn(),
    onAnswered: vi.fn(),
    panel: { setContext: vi.fn(), open: vi.fn(), uncover: vi.fn() },
  };
  render(<JudgeModelSection {...given} />);
  return given;
}

const form = () => screen.getByRole("form", { name: "The Team's own model" });
const urlField = () => within(form()).getByRole("textbox", { name: "URL" });
const modelField = () => within(form()).getByRole("textbox", { name: "Model name" });

/** Types a model in and presses Save. */
async function save() {
  await screen.findByText("The Judge calls OpenRouter (the default).");
  await userEvent.type(urlField(), "http://models.example.com/v1");
  await userEvent.type(modelField(), "llama-3");
  await userEvent.click(within(form()).getByRole("button", { name: "Save" }));
}

describe("JudgeModelSection: a refused save", () => {
  it("shows the URL rule's reason under URL, with no code name, and focus on URL", async () => {
    renderSection({
      setJudgeModel: () => json(400, { error: "local_model.url: its scheme isn't https" }),
    });

    await save();

    const sentence = await within(form()).findByText("its scheme isn't https");
    expect(sentence).toHaveClass("field-problem");
    expect(urlField()).toHaveAttribute("aria-invalid", "true");
    expect(urlField()).toHaveAttribute("aria-describedby", sentence.id);
    expect(urlField()).toHaveFocus();
    expect(modelField()).not.toHaveAttribute("aria-invalid");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(document.body.textContent).not.toMatch(/local_model/);
  });

  it("shows a schema 400 naming the model name as its sentence under Model name", async () => {
    renderSection({
      setJudgeModel: () => json(400, { error: "local_model.model: holds a control character" }),
    });

    await save();

    const sentence = await within(form()).findByText(
      "A model name can't hold a control character, such as a tab or a line break.",
    );
    expect(modelField()).toHaveAttribute("aria-invalid", "true");
    expect(modelField()).toHaveAttribute("aria-describedby", sentence.id);
    expect(modelField()).toHaveFocus();
    expect(urlField()).not.toHaveAttribute("aria-invalid");
    expect(document.body.textContent).not.toMatch(/local_model/);
  });

  // A sentence says what was sent, and its focus lands in the field: neither may change under the Admin's typing.
  it("keeps URL and Model name waiting, disabled, while a save runs, with Enter's focus on Save", async () => {
    const answer = deferred<Response>();
    renderSection({ setJudgeModel: () => answer.promise });

    await screen.findByText("The Judge calls OpenRouter (the default).");
    await userEvent.type(urlField(), "http://models.example.com/v1");
    await userEvent.type(modelField(), "llama-3{Enter}");

    const saveButton = within(form()).getByRole("button", { name: "Save" });
    await vi.waitFor(() => expect(urlField()).toBeDisabled());
    expect(modelField()).toBeDisabled();
    expect(saveButton).toHaveAttribute("aria-disabled", "true");
    expect(saveButton).toHaveFocus();

    answer.resolve(json(400, { error: "local_model.url: its scheme isn't https" }));

    await within(form()).findByText("its scheme isn't https");
    expect(urlField()).toBeEnabled();
    expect(modelField()).toBeEnabled();
    expect(urlField()).toHaveFocus();
    expect(urlField()).toHaveValue("http://models.example.com/v1");
  });

  it("takes URL's sentence away when URL is edited, leaving Model name's", async () => {
    renderSection({
      setJudgeModel: () =>
        json(400, {
          error: "local_model.url: its scheme isn't https; local_model.model: is empty",
        }),
    });

    await save();
    await within(form()).findByText("its scheme isn't https");
    await userEvent.type(urlField(), "x");

    expect(within(form()).queryByText("its scheme isn't https")).toBeNull();
    expect(urlField()).not.toHaveAttribute("aria-invalid");
    expect(within(form()).getByText("Add a model name.")).toBeInTheDocument();
    expect(modelField()).toHaveAttribute("aria-invalid", "true");
  });

  it.each([
    [
      "a 403",
      () => json(403, { error: "Only an Admin can do this" }),
      "Only an Admin sets the Judge's model.",
    ],
    ["a 429", () => json(429, {}, { "Retry-After": "30" }), tryAgainIn(30)],
    ["a 500", () => json(500, { error: "Internal error" }), "Internal error"],
  ] as const)("on %s, keeps its words under Save", async (_case, answer, words) => {
    renderSection({ setJudgeModel: answer });

    await save();

    expect((await within(form()).findByRole("alert")).textContent).toBe(words);
    expect(urlField()).not.toHaveAttribute("aria-invalid");
  });
});
