import { describe, expect, it } from "vitest";
import {
  FindingFixPrBody,
  FixPrBody,
  GitHubAppBody,
  LinkedInstallationBody,
  ReadInstallationsBody,
  WriteGrantBody,
  WriteGrantsBody,
} from "../src/index.ts";
import { expectRefused } from "./refused.ts";

const web = {
  asset: { kind: "repo", ref: "https://github.com/acme/web" },
  installation_id: 42,
  listed_at: "2026-11-25T09:00:00.000Z",
} as const;

describe("LinkedInstallationBody", () => {
  it("takes each repo without a last_scan: a link's repos are listed, not read with their Scans", () => {
    const body = { installation_id: 42, repos: [web], scan: null };

    expect(LinkedInstallationBody.parse(body)).toEqual(body);
  });
});

const app = { slug: "warden-reader", client_id: "Iv23li-the-client-id" };

describe("GitHubAppBody", () => {
  // The dashboard builds the install link from the slug and starts sign-in from the client id, so an empty one must
  // read as not answering.
  it.each([
    ["an empty slug", { ...app, slug: "" }, "slug"],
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
  it("refuses an unknown key", () => {
    expectRefused(WriteGrantBody, { ...grant, token: "ghs_x" }, "token");
  });
});

describe("WriteGrantsBody", () => {
  it("refuses an unknown key", () => {
    expectRefused(WriteGrantsBody, { installations: [], repos: [] }, "repos");
  });
});

const readInstallation = { installation_id: 42, linked_at: "2026-11-27T09:14:00.000Z" };

describe("ReadInstallationsBody (#413)", () => {
  it("refuses an unknown key", () => {
    expectRefused(
      ReadInstallationsBody,
      { installations: [{ ...readInstallation, linked_by: "user_a" }] },
      "linked_by",
    );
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
  it.each([
    ["an unknown key", { ...fixPr, token: "ghs_x" }, "token"],
    ["a URL off GitHub", { ...fixPr, url: "https://evil.example/acme/web/pull/7" }, "url"],
    ["a GitHub URL over http", { ...fixPr, url: "http://github.com/acme/web/pull/7" }, "url"],
  ])("refuses %s", (_name, body, field) => {
    expectRefused(FixPrBody, body, field);
  });
});

describe("FindingFixPrBody", () => {
  it("refuses an unknown key", () => {
    expectRefused(FindingFixPrBody, { fixable: true, fix_pr: null, branch: "x" }, "branch");
  });
});
