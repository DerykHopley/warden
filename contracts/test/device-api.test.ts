import { describe, expect, it } from "vitest";
import {
  DeviceAgentEventBody,
  DeviceApiError,
  deviceApiV1Routes,
  DeviceBody,
  DeviceCodeStartBody,
  DeviceEventsBody,
  DeviceProfileBody,
  DeviceReportBody,
  DeviceTokenIssued,
  SafeAgentsCheckEvent,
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
  it("lists device-code login's start and poll, with no token, then the routes behind the token", () => {
    expect(
      deviceApiV1Routes.map(({ method, path, noToken }) => ({ method, path, noToken })),
    ).toEqual([
      { method: "post", path: "/device-codes", noToken: true },
      { method: "post", path: "/device-codes/token", noToken: true },
      { method: "get", path: "/device", noToken: undefined },
      { method: "get", path: "/device/profile", noToken: undefined },
      { method: "post", path: "/device/reports", noToken: undefined },
      { method: "post", path: "/device/heartbeat", noToken: undefined },
      { method: "post", path: "/device/events", noToken: undefined },
    ]);
  });

  it("gives the events route its body, a hook event or a SafeAgents check, and every answer it makes", () => {
    const route = deviceApiV1Routes.find((r) => r.path === "/device/events");
    expect(route?.body).toBe(DeviceEventsBody);
    expect(DeviceEventsBody.options).toEqual([SafeAgentsCheckEvent, DeviceAgentEventBody]);
    expect(route?.answers.map((answer) => answer.status)).toEqual([
      204, 400, 401, 403, 413, 429, 503,
    ]);
  });

  it("gives the report route its body and every answer it makes", () => {
    const route = deviceApiV1Routes.find((r) => r.path === "/device/reports");
    expect(route?.body).toBe(DeviceReportBody);
    expect(route?.answers.map((answer) => answer.status)).toEqual([
      204, 400, 401, 403, 413, 429, 503,
    ]);
  });

  it("gives the profile route no body, its answer's schema, and every answer it makes", () => {
    const route = deviceApiV1Routes.find((r) => r.path === "/device/profile");
    expect(route?.body).toBeUndefined();
    expect(route?.answers.map((answer) => answer.status)).toEqual([200, 401, 403, 429, 503]);
    expect(route?.answers[0]?.schema).toBe(DeviceProfileBody);
  });

  it("gives the heartbeat no body, and every answer it makes", () => {
    const route = deviceApiV1Routes.find((r) => r.path === "/device/heartbeat");
    expect(route?.body).toBeUndefined();
    expect(route?.answers.map((answer) => answer.status)).toEqual([204, 401, 403, 429, 503]);
  });
});

const SHA = "a".repeat(64);
const ORG = "0b5c3e1a-7d2f-4c8e-9a6b-1f2e3d4c5b6a";

/** A Company device's Langfuse target; `fields` replace any. */
const target = (fields: Record<string, unknown> = {}) => ({
  host: "https://cloud.langfuse.com",
  public_key: "pk-lf-1234",
  secret_key: "sk-lf-5678",
  ...fields,
});

describe("DeviceProfileBody", () => {
  it.each([
    ["allowed orgs in either case", { allowed_orgs: [ORG, ORG.toUpperCase()] }],
    ["no allowed orgs", { allowed_orgs: [] }],
    ["a Personal device's answer: no Langfuse target", { allowed_orgs: [ORG], langfuse: null }],
    ["a Company device's answer: its Langfuse target", { allowed_orgs: [ORG], langfuse: target() }],
    [
      "a self-hosted Langfuse on its own port",
      { allowed_orgs: [ORG], langfuse: target({ host: "https://langfuse.example.com:8443" }) },
    ],
  ])("accepts %s", (_name, body) => {
    expect(DeviceProfileBody.parse(body)).toEqual(body);
  });

  it.each([
    ["a missing list", {}],
    ["an org that isn't a UUID", { allowed_orgs: ["not-a-uuid"] }],
    ["a list that isn't one", { allowed_orgs: ORG }],
  ])("refuses %s", (_name, body) => {
    expect(DeviceProfileBody.safeParse(body).success).toBe(false);
  });

  it.each([
    ["a host over http", { langfuse: target({ host: "http://cloud.langfuse.com" }) }],
    ["a host with a path", { langfuse: target({ host: "https://cloud.langfuse.com/api" }) }],
    ["a host with a trailing slash", { langfuse: target({ host: "https://cloud.langfuse.com/" }) }],
    ["a host with a query", { langfuse: target({ host: "https://cloud.langfuse.com?a=1" }) }],
    ["a host with a user name", { langfuse: target({ host: "https://me@cloud.langfuse.com" }) }],
    ["a host that isn't a URL", { langfuse: target({ host: "cloud.langfuse.com" }) }],
    ["a public key not starting pk-lf-", { langfuse: target({ public_key: "lf-1234" }) }],
    ["a secret key not starting sk-lf-", { langfuse: target({ secret_key: "pk-lf-5678" }) }],
    ["a key with a space", { langfuse: target({ secret_key: "sk-lf-56 78" }) }],
    ["a key over 256 characters", { langfuse: target({ public_key: `pk-lf-${"a".repeat(251)}` }) }],
    [
      "a target missing its secret key",
      { langfuse: { host: target().host, public_key: "pk-lf-1" } },
    ],
  ])("refuses a Langfuse target with %s", (_name, fields) => {
    expect(DeviceProfileBody.safeParse({ allowed_orgs: [ORG], ...fields }).success).toBe(false);
  });
});

/** A valid report; `fields` replace any. */
const report = (fields: Record<string, unknown> = {}) => ({
  agents: [{ agent: "claude-code", login_org: ORG }],
  guard_local: { version: "0.1.1", sha256: SHA },
  safeagents: { sha256: SHA },
  plugin: { sha256: SHA },
  ...fields,
});

/** `body` without its field `key`. */
const without = (body: Record<string, unknown>, key: string) =>
  Object.fromEntries(Object.entries(body).filter(([field]) => field !== key));

describe("DeviceBody", () => {
  const body = (lastSeenAt: unknown) => ({
    device_id: "3f2a1b0c-0000-4000-8000-000000000001",
    kind: "company",
    last_seen_at: lastSeenAt,
  });

  it.each([
    ["a Device never seen", body(null)],
    [
      "a Device last seen at a UTC time, as toISOString writes it",
      body("2026-12-01T09:00:00.000Z"),
    ],
  ])("accepts %s", (_name, value) => {
    expect(DeviceBody.parse(value)).toEqual(value);
  });

  it.each([
    ["a missing last_seen_at (always sent)", without(body(null), "last_seen_at")],
    ["a date with no time", body("2026-12-01")],
    ["a time with an offset, not UTC", body("2026-12-01T09:00:00.000+01:00")],
    ["a time with no milliseconds", body("2026-12-01T09:00:00Z")],
    ["a number", body(1_764_579_600_000)],
  ])("refuses %s", (_name, value) => {
    expect(DeviceBody.safeParse(value).success).toBe(false);
  });
});

describe("DeviceReportBody", () => {
  it.each([
    ["a full report", report()],
    ["a signed-out agent", report({ agents: [{ agent: "claude-code", login_org: null }] })],
    ["no agents", report({ agents: [] })],
    [
      "an org in upper case",
      report({ agents: [{ agent: "claude-code", login_org: ORG.toUpperCase() }] }),
    ],
    ["neither SafeAgents nor the plugin installed", report({ safeagents: null, plugin: null })],
    [
      "a version with several digits per part",
      report({ guard_local: { version: "10.0.123", sha256: SHA } }),
    ],
    ["no other Claude settings folders", report({ other_claude_folders: 0 })],
    ["100 other Claude settings folders", report({ other_claude_folders: 100 })],
  ])("accepts %s", (_name, body) => {
    expect(DeviceReportBody.parse(body)).toEqual(body);
  });

  it.each([
    ["a missing guard_local", without(report(), "guard_local")],
    ["a missing safeagents (null is not installed)", without(report(), "safeagents")],
    ["a field it doesn't read", report({ team: "org_x" })],
    ["a device_id, which comes from the token", report({ device_id: "x" })],
    [
      "an agent's field it doesn't read",
      report({ agents: [{ agent: "claude-code", login_org: null, name: "x" }] }),
    ],
    [
      "an agent Guard Local doesn't watch",
      report({ agents: [{ agent: "cursor", login_org: null }] }),
    ],
    [
      "a login_org that isn't a UUID",
      report({ agents: [{ agent: "claude-code", login_org: "acme" }] }),
    ],
    ["a missing login_org", report({ agents: [{ agent: "claude-code" }] })],
    [
      "an agent listed twice",
      report({
        agents: [
          { agent: "claude-code", login_org: null },
          { agent: "claude-code", login_org: ORG },
        ],
      }),
    ],
    [
      "11 agents",
      report({
        agents: Array.from({ length: 11 }, () => ({ agent: "claude-code", login_org: null })),
      }),
    ],
    ["a sha256 in upper case", report({ plugin: { sha256: "A".repeat(64) } })],
    ["a sha256 of 63 digits", report({ safeagents: { sha256: "a".repeat(63) } })],
    [
      "a sha256 that isn't hex",
      report({ guard_local: { version: "0.1.1", sha256: "g".repeat(64) } }),
    ],
    ["a version of two parts", report({ guard_local: { version: "0.1", sha256: SHA } })],
    ["a version with a v", report({ guard_local: { version: "v0.1.1", sha256: SHA } })],
    ["a version with a suffix", report({ guard_local: { version: "0.1.1-rc1", sha256: SHA } })],
    ["other_claude_folders of -1", report({ other_claude_folders: -1 })],
    ["other_claude_folders of 101", report({ other_claude_folders: 101 })],
    ["other_claude_folders of 1.5", report({ other_claude_folders: 1.5 })],
    ['other_claude_folders of "2"', report({ other_claude_folders: "2" })],
  ])("refuses %s", (_name, body) => {
    expect(DeviceReportBody.safeParse(body).success).toBe(false);
  });
});

describe("SafeAgentsCheckEvent", () => {
  const signal = {
    id: "secrets/aws-key",
    severity: "medium",
    title: "An AWS key in the arguments",
  };
  const check = (fields: Record<string, unknown> = {}) => ({
    session_id: "s-1",
    hook_event_name: "SafeAgentsCheck",
    tool_name: "Bash",
    tool_use_id: "toolu_1",
    safeagents_check: "flagged",
    safeagents_reason: "atif-scan: secrets/aws-key",
    safeagents_signals: [signal],
    ...fields,
  });

  it.each([
    ["a flagged check", check()],
    [
      "a suspicious check, with no reason",
      check({ safeagents_check: "suspicious", safeagents_reason: null }),
    ],
    ["no tool_use_id", without(check(), "tool_use_id")],
    ["no signals", check({ safeagents_signals: [] })],
    ["20 signals", check({ safeagents_signals: Array.from({ length: 20 }, () => signal) })],
    ["a reason of 1,000 characters", check({ safeagents_reason: "r".repeat(1000) })],
    [
      "a signal's fields of 256 characters",
      check({
        safeagents_signals: [
          { id: "i".repeat(256), severity: "s".repeat(256), title: "t".repeat(256) },
        ],
      }),
    ],
    // An emoji is two UTF-16 units and one code point: the lengths count code points, as the OpenAPI document's
    // maxLength and the Rust types do, so what the laptop's types take the server takes too.
    ["a reason of 1,000 emoji", check({ safeagents_reason: "🔑".repeat(1000) })],
    [
      "a signal's fields of 256 emoji",
      check({
        safeagents_signals: [
          { id: "🔑".repeat(256), severity: "🔥".repeat(256), title: "🚨".repeat(256) },
        ],
      }),
    ],
  ])("accepts %s", (_name, body) => {
    expect(SafeAgentsCheckEvent.parse(body)).toEqual(body);
  });

  it.each([
    ["a reason of 1,001 emoji", check({ safeagents_reason: "🔑".repeat(1001) })],
    [
      "a signal's id of 257 emoji",
      check({ safeagents_signals: [{ ...signal, id: "🔑".repeat(257) }] }),
    ],
    [
      "a signal's severity of 257 emoji",
      check({ safeagents_signals: [{ ...signal, severity: "🔥".repeat(257) }] }),
    ],
  ])("refuses %s, over its length in code points", (_name, body) => {
    expect(SafeAgentsCheckEvent.safeParse(body).success).toBe(false);
  });

  it.each([
    ["a check that's neither flagged nor suspicious", check({ safeagents_check: "passed" })],
    ["a blocked check", check({ safeagents_check: "blocked" })],
    ["another hook event's name", check({ hook_event_name: "PreToolUse" })],
    ["no session_id", without(check(), "session_id")],
    ["a session_id outside the pattern", check({ session_id: "a b" })],
    ["no tool_name", without(check(), "tool_name")],
    ["no reason (null is no reason)", without(check(), "safeagents_reason")],
    ["a reason of 1,001 characters", check({ safeagents_reason: "r".repeat(1001) })],
    ["no signals list", without(check(), "safeagents_signals")],
    ["21 signals", check({ safeagents_signals: Array.from({ length: 21 }, () => signal) })],
    ["a signal missing its id", check({ safeagents_signals: [without(signal, "id")] })],
    [
      "a signal's title of 257 characters",
      check({ safeagents_signals: [{ ...signal, title: "t".repeat(257) }] }),
    ],
    [
      "a signal's field it doesn't read",
      check({ safeagents_signals: [{ ...signal, extra: "x" }] }),
    ],
    ["a field it doesn't read", check({ arguments: "{}" })],
  ])("refuses %s", (_name, body) => {
    expect(SafeAgentsCheckEvent.safeParse(body).success).toBe(false);
  });
});

describe("DeviceEventsBody", () => {
  const event = (fields: Record<string, unknown> = {}) => ({
    session_id: "s-1",
    hook_event_name: "PostToolUse",
    tool_name: "Bash",
    ...fields,
  });
  const check = {
    session_id: "s-1",
    hook_event_name: "SafeAgentsCheck",
    tool_name: "Bash",
    safeagents_check: "flagged",
    safeagents_reason: null,
    safeagents_signals: [],
  };

  it.each([
    ["a hook event, with fields it doesn't name", event({ tool_response: { ok: true } })],
    [
      "a hook event whose name starts SafeAgentsCheck",
      event({ hook_event_name: "SafeAgentsCheckX" }),
    ],
    ["a SafeAgents check", check],
  ])("accepts %s", (_name, body) => {
    expect(DeviceEventsBody.parse(body)).toEqual(body);
  });

  // The server answers 400 to these; the hook event's schema leaves SafeAgentsCheck to the check's, so the document
  // and the Rust types refuse them too (#1068).
  it.each([
    ["a check that's neither flagged nor suspicious", { ...check, safeagents_check: "passed" }],
    ["a check with no signals list", without(check, "safeagents_signals")],
    ["a check with a field it doesn't read", { ...check, arguments: "{}" }],
  ])("refuses %s, which the hook event's schema doesn't take either", (_name, body) => {
    expect(DeviceAgentEventBody.safeParse(body).success).toBe(false);
    expect(DeviceEventsBody.safeParse(body).success).toBe(false);
  });
});

describe("DeviceCodeStartBody", () => {
  it.each([
    ["a company device", { team: "org_2abc", kind: "company" }],
    ["a personal device", { team: "org_2abc", kind: "personal" }],
    // #804: the laptop user, optional, so a laptop from before it still starts.
    ["a laptop user", { team: "org_2abc", kind: "company", user_name: "ada" }],
    // The server stores no pseudonym for it, as the hook stores no developer for an empty header.
    ["an empty laptop user", { team: "org_2abc", kind: "company", user_name: "" }],
    // #875: the laptop's earlier Device, which the login replaces; optional, so a laptop from before it still starts.
    [
      "the Device it replaces",
      {
        team: "org_2abc",
        kind: "company",
        replaces_device_id: "0b6c3f1e-8d2a-4c5b-9e7f-1a2b3c4d5e6f",
      },
    ],
    [
      "the Device it replaces, in capitals",
      {
        team: "org_2abc",
        kind: "personal",
        user_name: "ada",
        replaces_device_id: "0B6C3F1E-8D2A-4C5B-9E7F-1A2B3C4D5E6F",
      },
    ],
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
    ["a laptop user that isn't a string", { team: "org_2abc", kind: "company", user_name: 1 }],
    ["a null laptop user", { team: "org_2abc", kind: "company", user_name: null }],
    [
      "a replaced Device that isn't a UUID",
      { team: "org_2abc", kind: "company", replaces_device_id: "laptop-1" },
    ],
    [
      "a replaced Device with a UUID inside it",
      {
        team: "org_2abc",
        kind: "company",
        replaces_device_id: " 0b6c3f1e-8d2a-4c5b-9e7f-1a2b3c4d5e6f",
      },
    ],
    ["an empty replaced Device", { team: "org_2abc", kind: "company", replaces_device_id: "" }],
    ["a null replaced Device", { team: "org_2abc", kind: "company", replaces_device_id: null }],
  ])("refuses %s", (_name, body) => {
    expect(DeviceCodeStartBody.safeParse(body).success).toBe(false);
  });
});

describe("DeviceTokenIssued", () => {
  const issued = { device_id: "d", device_token: "t" };

  it.each(["verified", "pending", "none"])("accepts link %s (#804)", (link) => {
    expect(DeviceTokenIssued.parse({ ...issued, link })).toEqual({ ...issued, link });
  });

  it("accepts an answer with no link, as an older Warden sends", () => {
    expect(DeviceTokenIssued.parse(issued)).toEqual(issued);
  });

  it.each([
    ["an unknown link", { ...issued, link: "taken" }],
    ["a null link", { ...issued, link: null }],
    ["a missing device token", { device_id: "d", link: "none" }],
  ])("refuses %s", (_name, body) => {
    expect(DeviceTokenIssued.safeParse(body).success).toBe(false);
  });
});
