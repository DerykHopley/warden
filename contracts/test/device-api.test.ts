import { describe, expect, it } from "vitest";
import {
  DeviceApiError,
  deviceApiV1Routes,
  DeviceCodeApproveBody,
  DeviceCodeStartBody,
  DeviceCodeStarted,
} from "../src/index.ts";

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
  it("lists device-code login's start and poll, with no token, and the token check's first route", () => {
    expect(
      deviceApiV1Routes.map(({ method, path, noToken }) => ({ method, path, noToken })),
    ).toEqual([
      { method: "post", path: "/device-codes", noToken: true },
      { method: "post", path: "/device-codes/token", noToken: true },
      { method: "get", path: "/device", noToken: undefined },
    ]);
  });
});

describe("DeviceCodeStartBody", () => {
  it.each([
    ["a company device", { team: "org_2abc", kind: "company" }],
    ["a personal device", { team: "org_2abc", kind: "personal" }],
  ])("accepts %s", (_name, body) => {
    expect(DeviceCodeStartBody.parse(body)).toEqual(body);
  });

  it.each([
    ["an unknown kind", { team: "org_2abc", kind: "work" }],
    ["a team with a dot, which the codes use to part it", { team: "org.2abc", kind: "company" }],
    ["a team with a space", { team: "org 2abc", kind: "company" }],
    ["an empty team", { team: "", kind: "company" }],
    ["a missing kind", { team: "org_2abc" }],
    ["a field it doesn't read", { team: "org_2abc", kind: "company", extra: 1 }],
  ])("refuses %s", (_name, body) => {
    expect(DeviceCodeStartBody.safeParse(body).success).toBe(false);
  });
});

describe("DeviceCodeStarted", () => {
  it("reads a user code shown as XXXX-XXXX", () => {
    const started = {
      device_code: "org_2abc.x",
      user_code: "BCDF-GH23",
      expires_in: 600,
      interval: 5,
    };
    expect(DeviceCodeStarted.parse(started)).toEqual(started);
  });
});

describe("DeviceCodeApproveBody", () => {
  it("reads the user code as the person typed it", () => {
    expect(DeviceCodeApproveBody.parse({ userCode: "bcdfgh23" })).toEqual({
      userCode: "bcdfgh23",
    });
  });
});
