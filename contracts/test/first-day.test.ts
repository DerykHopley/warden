import { describe, expect, it } from "vitest";
import { FirstDayStartBody } from "../src/index.ts";

describe("FirstDayStartBody", () => {
  // The first-day-start API tests parse the answer before they compare it, which would strip an extra key,
  // so this is the one test that the answer holds each check and no more (#1336).
  it("refuses a key outside the first day's checks", () => {
    const body = {
      productAdded: true,
      scanRun: false,
      hasFinding: true,
      githubConnected: true,
      reposChosen: false,
      invited: true,
      findingsSeen: false,
      inviteSkipped: false,
    };
    expect(FirstDayStartBody.parse(body)).toEqual(body);
    expect(FirstDayStartBody.safeParse({ ...body, catalogueOn: true }).success).toBe(false);
  });
});
