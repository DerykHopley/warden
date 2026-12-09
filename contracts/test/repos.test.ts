import { describe, expect, it } from "vitest";
import {
  FindingFixPrBody,
  FixPrBody,
  GitHubAppBody,
  LinkedInstallationBody,
  ReadInstallationsBody,
  ReposBody,
  WriteGrantBody,
  WriteGrantsBody,
} from "../src/index.ts";
import { expectRefused } from "./refused.ts";

const web = {
  asset: { kind: "repo", ref: "https://github.com/acme/web" },
  installation_id: 42,
  listed_at: "2026-11-25T09:00:00.000Z",
} as const;

const scan = {
  id: "0b6f1e9c-2d1f-4c55-9a3e-7f1d2c3b4a5e",
  module: "guard",
  state: "queued",
  assets: [web.asset],
  rules: ["guard/secret-in-repo"],
  queued_at: "2026-11-25T09:00:01.000Z",
  started_at: null,
  ended_at: null,
  progress: { current: null, done: [] },
} as const;

describe("LinkedInstallationBody", () => {
  it.each([
    ["the first Scan the link started", scan],
    ["null, when the link started none", null],
  ])("accepts %s in scan", (_name, value) => {
    const body = { installation_id: 42, repos: [web], scan: value };

    expect(LinkedInstallationBody.parse(body)).toEqual(body);
  });

  it.each([
    ["no scan", { installation_id: 42, repos: [web] }],
    ["a scan that isn't a Scan", { installation_id: 42, repos: [web], scan: { id: "x" } }],
  ])("refuses %s", (_name, body) => {
    expectRefused(LinkedInstallationBody, body, "scan");
  });

  it("takes each repo without a last_scan: a link's repos are listed, not read with their Scans", () => {
    const body = { installation_id: 42, repos: [web], scan: null };

    expect(LinkedInstallationBody.parse(body)).toEqual(body);
  });
});

describe("ReposBody", () => {
  it.each([
    ["its last Scan", scan],
    ["null, when no Scan names it", null],
  ])("accepts a repo with %s in last_scan", (_name, value) => {
    const body = { repos: [{ ...web, last_scan: value }] };

    expect(ReposBody.parse(body)).toEqual(body);
  });

  it.each([
    ["no last_scan", { repos: [web] }],
    ["a last_scan that isn't a Scan", { repos: [{ ...web, last_scan: { id: "x" } }] }],
  ])("refuses a repo with %s", (_name, body) => {
    expectRefused(ReposBody, body, "last_scan");
  });
});

const app = { slug: "warden-reader", client_id: "Iv23li-the-client-id" };

describe("GitHubAppBody", () => {
  it("accepts the App's slug and client id", () => {
    expect(GitHubAppBody.parse(app)).toEqual(app);
  });

  it.each([
    ["no slug", { client_id: app.client_id }, "slug"],
    ["an empty slug", { ...app, slug: "" }, "slug"],
    ["no client id", { slug: app.slug }, "client_id"],
    ["an empty client id", { ...app, client_id: "" }, "client_id"],
    ["a field outside the two", { ...app, secret: "x" }, "secret"],
  ])("refuses %s", (_name, body, field) => {
    expectRefused(GitHubAppBody, body, field);
  });
});

const grant = {
  installation_id: 42,
  granted_by: "user_admin",
  granted_at: "2026-11-26T09:00:00.000Z",
};

describe("WriteGrantBody", () => {
  it("accepts the installation, who granted it and when", () => {
    expect(WriteGrantBody.parse(grant)).toEqual(grant);
  });

  it.each([
    ["an unknown key", { ...grant, token: "ghs_x" }, "token"],
    ["an installation id of 0", { ...grant, installation_id: 0 }, "installation_id"],
  ])("refuses %s", (_name, body, field) => {
    expectRefused(WriteGrantBody, body, field);
  });
});

describe("WriteGrantsBody", () => {
  it.each([
    ["a Team's grants", { installations: [grant] }],
    ["none, for a Team with no grant", { installations: [] }],
  ])("accepts %s", (_name, body) => {
    expect(WriteGrantsBody.parse(body)).toEqual(body);
  });

  it("refuses an unknown key", () => {
    expectRefused(WriteGrantsBody, { installations: [], repos: [] }, "repos");
  });
});

const readInstallation = { installation_id: 42, linked_at: "2026-11-27T09:14:00.000Z" };

describe("ReadInstallationsBody (#413)", () => {
  it.each([
    ["a Team's linked installations", { installations: [readInstallation] }],
    ["none, for a Team with no installation", { installations: [] }],
  ])("accepts %s", (_name, body) => {
    expect(ReadInstallationsBody.parse(body)).toEqual(body);
  });

  it.each([
    [
      "an unknown key",
      { installations: [{ ...readInstallation, linked_by: "user_a" }] },
      "linked_by",
    ],
    [
      "an installation id of 0",
      { installations: [{ ...readInstallation, installation_id: 0 }] },
      "installation_id",
    ],
    [
      "a linked_at that isn't a time",
      { installations: [{ ...readInstallation, linked_at: "today" }] },
      "linked_at",
    ],
  ])("refuses %s", (_name, body, field) => {
    expectRefused(ReadInstallationsBody, body, field);
  });
});

const fixPr = {
  url: "https://github.com/acme/web/pull/7",
  number: 7,
  branch: "warden/fix-0b6f1e9c-2d1f-4c55-9a3e-7f1d2c3b4a5e",
  opened_by: "user_member",
  opened_at: "2026-11-26T09:00:00.000Z",
};

describe("FixPrBody", () => {
  it("accepts a Fix PR's URL, number, branch, who opened it and when", () => {
    expect(FixPrBody.parse(fixPr)).toEqual(fixPr);
  });

  it.each([
    ["an unknown key", { ...fixPr, token: "ghs_x" }, "token"],
    ["a number of 0", { ...fixPr, number: 0 }, "number"],
    ["a URL off GitHub", { ...fixPr, url: "https://evil.example/acme/web/pull/7" }, "url"],
    ["a GitHub URL over http", { ...fixPr, url: "http://github.com/acme/web/pull/7" }, "url"],
    ["an empty opener", { ...fixPr, opened_by: "" }, "opened_by"],
  ])("refuses %s", (_name, body, field) => {
    expectRefused(FixPrBody, body, field);
  });
});

describe("FindingFixPrBody", () => {
  it.each([
    ["a fixable Finding with a Fix PR", { fixable: true, fix_pr: fixPr }],
    ["a Finding with none", { fixable: false, fix_pr: null }],
  ])("accepts %s", (_name, body) => {
    expect(FindingFixPrBody.parse(body)).toEqual(body);
  });

  it("refuses an unknown key", () => {
    expectRefused(FindingFixPrBody, { fixable: true, fix_pr: null, branch: "x" }, "branch");
  });
});
