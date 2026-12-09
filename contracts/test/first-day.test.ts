import { describe, expect, it } from "vitest";
import { FirstDayStartBody } from "../src/index.ts";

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
