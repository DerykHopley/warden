import { describe, expect, it } from "vitest";
import { Evidence, Finding, MaskedAgentEvent, SessionEvidence } from "../src/index.ts";
import {
  dependencyLocation,
  device,
  fileLocation,
  finding,
  findingOfEachAssetKind,
  maskedEvent,
  product,
  repo,
  sessionEvidence,
  sessionLocation,
  settingLocation,
} from "./fixtures.ts";
import { expectIssueAt, expectRefused } from "./refused.ts";
import { AWS_KEY } from "./secret-fixtures.ts";

describe("Finding", () => {
  it("parses a valid Finding of each Asset kind, each with its Location kind", () => {
    for (const value of Object.values(findingOfEachAssetKind)) {
      expect(Finding.parse(value)).toEqual(value);
    }
  });

  it.each([" \t\r\n "])("refuses a title of only whitespace (%j)", (title) => {
    expectRefused(Finding, finding({ title }), "title");
  });

  it("refuses a session Location on any Asset that isn't an Agent session", () => {
    for (const asset of [repo, product, device]) {
      expectRefused(Finding, finding({ asset, location: sessionLocation }), "location");
    }
  });

  it("refuses an Agent session Asset with any other Location", () => {
    for (const location of [fileLocation, dependencyLocation, settingLocation]) {
      expectRefused(
        Finding,
        {
          ...findingOfEachAssetKind.agent_session,
          location,
          fingerprint: "guard/agent-read-secret-file|session",
        },
        "location",
      );
    }
  });

  it("refuses a rule_id that doesn't start with its module and a slash", () => {
    expectRefused(Finding, finding({ rule_id: "patch/known-vulnerability" }), "rule_id");
    expectRefused(Finding, finding({ rule_id: "agent-can-read-env" }), "rule_id");
    expectRefused(Finding, finding({ rule_id: "guardian/agent-can-read-env" }), "rule_id");
  });

  it("refuses a fingerprint that isn't the one fingerprint() gives for its Rule and Location", () => {
    expectRefused(
      Finding,
      finding({ fingerprint: "guard/agent-can-read-env|file:other.json" }),
      "fingerprint",
    );
  });

  it("refuses an absolute path or a path with a .. part", () => {
    for (const path of [
      "/etc/passwd",
      "\\etc\\passwd",
      "C:/Users/dev/.env",
      "../outside",
      "a/../../b",
      "a\\..\\b",
    ]) {
      expectRefused(Finding, finding({ location: { kind: "file", path } }), "path");
    }
  });

  it("accepts a path with dots that aren't a .. part", () => {
    const location = { kind: "file", path: "config/..hidden/.env..bak" };
    const value = finding({
      location,
      fingerprint: "guard/agent-can-read-env|file:config/..hidden/.env..bak",
    });
    expect(Finding.safeParse(value).success).toBe(true);
  });

  // One file, one Fingerprint: a path has a single spelling, so no two spellings name the same file.
  it("refuses a backslash, a . part, an empty part or a trailing slash", () => {
    for (const path of [
      "config\\settings.json",
      "./settings.json",
      "config/./settings.json",
      "config/.",
      "config//settings.json",
      "config/",
    ]) {
      expectRefused(Finding, finding({ location: { kind: "file", path } }), "path");
    }
  });

  it("treats a drive letter as absolute only when a separator follows", () => {
    const location = { kind: "file", path: "C:notes.txt" };
    const value = finding({ location, fingerprint: "guard/agent-can-read-env|file:C:notes.txt" });
    expect(Finding.safeParse(value).success).toBe(true);
    expectRefused(Finding, finding({ location: { kind: "file", path: "c:/notes.txt" } }), "path");
  });

  it("refuses a | in a package, vulnerability or setting name, which the Fingerprint uses", () => {
    const patch = findingOfEachAssetKind.product;
    expectRefused(
      Finding,
      { ...patch, location: { ...dependencyLocation, package: "lodash|x" } },
      "package",
    );
    expectRefused(
      Finding,
      { ...patch, location: { ...dependencyLocation, vulnerability: "CVE-2021-23337|x" } },
      "vulnerability",
    );
    expectRefused(
      Finding,
      { ...findingOfEachAssetKind.device, location: { kind: "setting", name: "disk|encryption" } },
      "name",
    );
  });

  describe("lifecycle fields", () => {
    const accepted = {
      status: "accepted",
      accepted_reason: "Test fixtures only",
      accepted_until: "2027-03-01T00:00:00Z",
    };

    it("parses an Accepted Finding with a reason and an expiry", () => {
      expect(Finding.safeParse(finding(accepted)).success).toBe(true);
    });

    it("refuses an Accepted Finding without a reason or without an expiry", () => {
      expectRefused(Finding, finding({ ...accepted, accepted_reason: null }), "accepted_reason");
      expectRefused(Finding, finding({ ...accepted, accepted_reason: "" }), "accepted_reason");
      expectRefused(Finding, finding({ ...accepted, accepted_until: null }), "accepted_until");
      expectRefused(
        Finding,
        finding({ ...accepted, accepted_until: "next spring" }),
        "accepted_until",
      );
    });

    // An accepted_reason of only whitespace is json-schema.test.ts's, with the title's and a decision's reason.

    it("refuses accepted_reason or accepted_until on a Finding that isn't Accepted", () => {
      for (const status of ["open", "fixed", "false_positive"]) {
        expectRefused(
          Finding,
          finding({ status, accepted_reason: "Test fixtures only" }),
          "accepted_reason",
        );
        expectRefused(
          Finding,
          finding({ status, accepted_until: "2027-03-01T00:00:00Z" }),
          "accepted_until",
        );
      }
    });

    it("keeps an Unconfirmed fix only on a Fixed Finding", () => {
      const unconfirmed_fix = { candidates: ["f-2"] };
      expect(Finding.safeParse(finding({ status: "fixed", unconfirmed_fix })).success).toBe(true);
      for (const status of ["open", "false_positive"]) {
        expectRefused(Finding, finding({ status, unconfirmed_fix }), "unconfirmed_fix");
      }
      expectRefused(Finding, finding({ ...accepted, unconfirmed_fix }), "unconfirmed_fix");
    });

    it("keeps moved_to only on a Fixed Finding, pointing at another Finding", () => {
      expect(Finding.safeParse(finding({ status: "fixed", moved_to: "f-old" })).success).toBe(true);
      for (const status of ["open", "false_positive"]) {
        expectRefused(Finding, finding({ status, moved_to: "f-old" }), "moved_to");
      }
      expectRefused(Finding, finding({ ...accepted, moved_to: "f-old" }), "moved_to");
      expectRefused(Finding, finding({ status: "fixed", moved_to: "f-1" }), "moved_to");
    });
  });

  it("keeps session evidence only on an Agent session Finding", () => {
    expectRefused(
      Finding,
      { ...findingOfEachAssetKind.agent_session, evidence: { summary: "The agent printed .env" } },
      "session",
    );
    // A SafeAgents Finding cites the checks Warden found, not events the Judge relied on (#1445).
    expectIssueAt(
      Finding,
      { ...findingOfEachAssetKind.agent_session, evidence: { summary: "The agent printed .env" } },
      ["evidence", "session"],
      /^an Agent session's evidence keeps the masked events it cites: the ones the Judge relied on, or the ones Warden's own checks found$/,
    );
    for (const value of [
      findingOfEachAssetKind.repo,
      findingOfEachAssetKind.product,
      findingOfEachAssetKind.device,
    ]) {
      expectRefused(
        Finding,
        { ...value, evidence: { summary: "x", session: sessionEvidence() } },
        "session",
      );
    }
  });

  it("comes back read-only, all the way down", () => {
    const parsed = Finding.parse(findingOfEachAssetKind.agent_session);
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.isFrozen(parsed.asset)).toBe(true);
    expect(Object.isFrozen(parsed.location)).toBe(true);
    expect(Object.isFrozen(parsed.evidence)).toBe(true);
    expect(Object.isFrozen(parsed.evidence.session)).toBe(true);
    expect(Object.isFrozen(parsed.evidence.session?.events)).toBe(true);
    expect(Object.isFrozen(parsed.evidence.session?.events[0])).toBe(true);
    const fixed = Finding.parse(
      finding({ status: "fixed", unconfirmed_fix: { candidates: ["f-2"] } }),
    );
    expect(Object.isFrozen(fixed.unconfirmed_fix?.candidates)).toBe(true);
    // Never called: the assignments only have to fail `pnpm typecheck`.
    const assign = (value: Finding) => {
      // @ts-expect-error a Finding is read-only (ADR 0005)
      value.status = "fixed";
      // @ts-expect-error so is its Asset
      value.asset.ref = "elsewhere";
      // @ts-expect-error and its kept events
      value.evidence.session?.events.push(value.evidence.session.events[0]!);
    };
    expect(assign).toBeTypeOf("function");
  });
});

describe("Evidence", () => {
  const secret = { type: "aws_access_key", path: ".env", line: 4, mask: "AKIA****************" };

  it("keeps a secret's type, path, line and mask, and has no field for its value", () => {
    expect(Evidence.safeParse({ summary: "An AWS key in .env", secret }).success).toBe(true);
    expectRefused(Evidence, { summary: "x", secret: { ...secret, value: AWS_KEY } }, "value");
    expectRefused(Evidence, { summary: "x", secret, value: AWS_KEY }, "value");
  });

  it("refuses a mask that shows 5 or more characters, or hides none", () => {
    expectRefused(
      Evidence,
      { summary: "x", secret: { ...secret, mask: "AKIAB***************" } },
      "mask",
    );
    expectRefused(Evidence, { summary: "x", secret: { ...secret, mask: "A*K*I*A*B" } }, "mask");
    expectRefused(Evidence, { summary: "x", secret: { ...secret, mask: "AKIA" } }, "mask");
    expect(Evidence.safeParse({ summary: "x", secret: { ...secret, mask: "****" } }).success).toBe(
      true,
    );
  });
});

describe("SessionEvidence", () => {
  it("refuses a repeated or decreasing seq", () => {
    expectRefused(
      SessionEvidence,
      sessionEvidence({ events: [maskedEvent(3), maskedEvent(3)] }),
      "seq",
    );
    expectRefused(
      SessionEvidence,
      sessionEvidence({ events: [maskedEvent(5), maskedEvent(2)] }),
      "seq",
    );
  });

  it("refuses an events_read below the number kept, or not above the last seq", () => {
    expectRefused(
      SessionEvidence,
      sessionEvidence({ events: [maskedEvent(0), maskedEvent(1)], events_read: 1 }),
      "events_read",
    );
    expectRefused(
      SessionEvidence,
      sessionEvidence({ events: [maskedEvent(2), maskedEvent(5)], events_read: 5 }),
      "events_read",
    );
    expect(
      SessionEvidence.safeParse(
        sessionEvidence({ events: [maskedEvent(2), maskedEvent(5)], events_read: 6 }),
      ).success,
    ).toBe(true);
  });

  it("refuses an events_hash that isn't sha256: and 64 lower-case hex digits", () => {
    for (const events_hash of [
      "ab".repeat(32),
      `sha256:${"AB".repeat(32)}`,
      `sha256:${"ab".repeat(31)}`,
      `sha256:${"ab".repeat(33)}`,
      `sha1:${"ab".repeat(32)}`,
      `sha256:${"zz".repeat(32)}`,
    ]) {
      expectRefused(SessionEvidence, sessionEvidence({ events_hash }), "events_hash");
    }
  });

  it("has no other key", () => {
    expectRefused(SessionEvidence, sessionEvidence({ raw_events: [] }), "raw_events");
  });
});

describe("MaskedAgentEvent", () => {
  it("has no field for an event's raw content", () => {
    expectRefused(MaskedAgentEvent, maskedEvent(0, { raw: "cat .env → AWS_SECRET=…" }), "raw");
    expectRefused(
      MaskedAgentEvent,
      maskedEvent(0, { content: "cat .env → AWS_SECRET=…" }),
      "content",
    );
  });
});
