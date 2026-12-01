import { describe, expect, it } from "vitest";
import { DeviceApiError, deviceApiV1Routes } from "../src/index.ts";

describe("DeviceApiError", () => {
  it.each([
    ["the server's API 404", { error: "Not found" }],
    ["a refusal with a code", { error: "x", code: "y" }],
  ])("accepts %s", (_name, body) => {
    expect(DeviceApiError.parse(body)).toEqual(body);
  });

  it("tolerates a field it doesn't know, as an answer from a newer server", () => {
    expect(DeviceApiError.safeParse({ error: "x", later: 1 }).success).toBe(true);
  });

  it.each([
    ["a missing error", {}],
    ["an empty error", { error: "" }],
    ["a whitespace-only error", { error: " \t\n ﻿" }],
    ["a code that isn't a string", { error: "x", code: 1 }],
  ])("refuses %s", (_name, body) => {
    expect(DeviceApiError.safeParse(body).success).toBe(false);
  });
});

describe("deviceApiV1Routes", () => {
  it("is empty until the first route lands", () => {
    expect(deviceApiV1Routes).toEqual([]);
  });
});
