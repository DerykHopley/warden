import { describe, expect, it } from "vitest";
import { FirstDayBody, FirstDayStartBody } from "../src/index.ts";

describe("FirstDayBody", () => {
  it("answers whether the first day is hidden and the Team's Privacy tier, and no place (spec #1275)", () => {
    const body = { dismissed: false, privacyTier: "metadata" };

    expect(FirstDayBody.parse(body)).toEqual(body);
    // An answer from before the place went still reads: the key it no longer has is dropped.
    expect(FirstDayBody.parse({ ...body, place: null })).toEqual(body);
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
});
