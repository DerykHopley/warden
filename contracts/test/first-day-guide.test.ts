import { describe, expect, it } from "vitest";
import { FirstDayBody, GUIDE_STEPS, GuidePlace, GuidePlaceChangeBody } from "../src/index.ts";

const place = (at: unknown, more: object = {}) => ({ at, asked: [], started: [], ...more });

describe("GuidePlace", () => {
  it.each([
    ["the first question", place({ at: "ask", module: "guard" })],
    ["an offer", place({ at: "offer", module: "vouch" }, { asked: ["guard", "patch", "vouch"] })],
    ["a module's step", place({ at: "step", module: "patch", step: "add-product" })],
    [
      "the tour, with where Carry on goes back to",
      place({ at: "tour", back: { at: "step", module: "guard", step: "agent-hook" } }),
    ],
    ["the invite", place({ at: "invite" }, { started: ["guard", "vouch"] })],
    ["the end", place({ at: "end" })],
  ])("accepts %s", (_name, value) => {
    expect(GuidePlace.parse(value)).toEqual(value);
  });

  it.each([
    ["a module the script doesn't have", place({ at: "ask", module: "audit" })],
    ["a position the script doesn't have", place({ at: "welcome" })],
    ["a step of another module", place({ at: "step", module: "vouch", step: "add-product" })],
    ["a step no module has", place({ at: "step", module: "guard", step: "deploy" })],
    [
      "a tour that goes back to a tour",
      place({ at: "tour", back: { at: "tour", back: { at: "end" } } }),
    ],
    ["a module asked twice", place({ at: "end" }, { asked: ["guard", "guard"] })],
    ["a module started twice", place({ at: "end" }, { started: ["patch", "patch"] })],
    ["a field the place doesn't have", place({ at: "end" }, { userId: "user_other" })],
    ["a position with a field it doesn't have", place({ at: "end", module: "guard" })],
  ])("refuses %s", (_name, value) => {
    expect(GuidePlace.safeParse(value).success).toBe(false);
  });

  it("knows each module's steps in order, Connect GitHub first where a module needs it", () => {
    expect(GUIDE_STEPS).toEqual({
      guard: ["connect-github", "choose-repos", "first-scan", "agent-hook"],
      patch: ["connect-github", "add-product", "product-findings"],
      vouch: ["catalogue", "audit-ready"],
    });
  });
});

describe("GuidePlaceChangeBody", () => {
  it("takes only the place, never whose it is", () => {
    const body = { place: place({ at: "invite" }) };

    expect(GuidePlaceChangeBody.parse(body)).toEqual(body);
    expect(GuidePlaceChangeBody.safeParse({ ...body, userId: "user_other" }).success).toBe(false);
  });
});

describe("FirstDayBody", () => {
  it.each([
    ["a saved place", place({ at: "end" })],
    ["null, with none saved", null],
  ])("answers %s in guidePlace", (_name, guidePlace) => {
    const body = { dismissed: false, privacyTier: "metadata", guidePlace };

    expect(FirstDayBody.parse(body)).toEqual(body);
  });
});
