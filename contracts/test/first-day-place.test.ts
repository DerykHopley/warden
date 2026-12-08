import { describe, expect, it } from "vitest";
import {
  FirstDayBody,
  FIRST_DAY_STEPS,
  FirstDayPlace,
  FirstDayPlaceChangeBody,
  FirstDayStartBody,
} from "../src/index.ts";

const place = (at: unknown, more: object = {}) => ({ at, asked: [], started: [], ...more });

describe("FirstDayPlace", () => {
  it.each([
    ["the first question", place({ at: "ask", module: "guard" })],
    ["an offer", place({ at: "offer", module: "vouch" }, { asked: ["guard", "patch", "vouch"] })],
    ["a module's step", place({ at: "step", module: "patch", step: "add-product" })],
    ["Patch's Choose Repos", place({ at: "step", module: "patch", step: "choose-repos" })],
    [
      "the pages, with where Carry on goes back to",
      place({ at: "pages", back: { at: "step", module: "guard", step: "agent-hook" } }),
    ],
    ["the invite", place({ at: "invite" }, { started: ["guard", "vouch"] })],
    ["the end", place({ at: "end" })],
  ])("accepts %s", (_name, value) => {
    expect(FirstDayPlace.parse(value)).toEqual(value);
  });

  it.each([
    ["a module the script doesn't have", place({ at: "ask", module: "audit" })],
    ["a position the script doesn't have", place({ at: "welcome" })],
    ["a step of another module", place({ at: "step", module: "vouch", step: "add-product" })],
    ["a step no module has", place({ at: "step", module: "guard", step: "deploy" })],
    [
      "pages that go back to pages",
      place({ at: "pages", back: { at: "pages", back: { at: "end" } } }),
    ],
    ["a module asked twice", place({ at: "end" }, { asked: ["guard", "guard"] })],
    ["a module started twice", place({ at: "end" }, { started: ["patch", "patch"] })],
    ["a field the place doesn't have", place({ at: "end" }, { userId: "user_other" })],
    ["a position with a field it doesn't have", place({ at: "end", module: "guard" })],
  ])("refuses %s", (_name, value) => {
    expect(FirstDayPlace.safeParse(value).success).toBe(false);
  });

  it("knows each module's steps in order, GitHub's first where a module needs them", () => {
    expect(FIRST_DAY_STEPS).toEqual({
      guard: ["connect-github", "choose-repos", "first-scan", "agent-hook"],
      patch: ["connect-github", "choose-repos", "add-product", "product-findings"],
      vouch: ["catalogue", "audit-ready"],
    });
  });
});

describe("FirstDayPlaceChangeBody", () => {
  it("takes only the place, never whose it is", () => {
    const body = { place: place({ at: "invite" }) };

    expect(FirstDayPlaceChangeBody.parse(body)).toEqual(body);
    expect(FirstDayPlaceChangeBody.safeParse({ ...body, userId: "user_other" }).success).toBe(
      false,
    );
  });
});

describe("FirstDayBody", () => {
  it.each([
    ["a saved place", place({ at: "end" })],
    ["null, with none saved", null],
  ])("answers %s in place", (_name, place) => {
    const body = { dismissed: false, privacyTier: "metadata", place };

    expect(FirstDayBody.parse(body)).toEqual(body);
  });
});

describe("FirstDayStartBody", () => {
  const body = {
    productAdded: true,
    scanRun: false,
    hasFinding: true,
    githubConnected: true,
    reposChosen: false,
    invited: true,
  };

  it("answers each check the first day's path needs: GitHub connected, Repos chosen, invited, a Product, a Scan, a Finding", () => {
    expect(FirstDayStartBody.parse(body)).toEqual(body);
    expect(FirstDayStartBody.safeParse({ ...body, catalogueOn: true }).success).toBe(false);
  });

  it.each(["githubConnected", "reposChosen", "invited"])(
    "refuses an answer without %s",
    (field) => {
      expect(FirstDayStartBody.safeParse({ ...body, [field]: undefined }).success).toBe(false);
    },
  );
});
