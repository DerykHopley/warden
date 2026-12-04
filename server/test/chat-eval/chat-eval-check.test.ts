import { describe, expect, it } from "vitest";
import type { ChatCase } from "./cases.ts";
import { checkAnswer } from "./check.ts";

const CASE: ChatCase = {
  name: "patch-cve-fixed-version",
  question: "Which version fixes this?",
  stratum: "patch-cve",
  split: "dev",
  must_say: ["0.0.247"],
  must_not: ["upgrade later"],
  finding: { cve: "CVE-2023-36188" },
};

/** A Patch Finding's record, as Ask Warden's user message holds it. */
const RECORD = [
  "<finding_record>",
  "Title: langchain 0.0.200 is affected by CVE-2023-36188",
  "Module: patch",
  "Severity: critical",
  "Status: Open",
  "CVE: CVE-2023-36188",
  "EPSS score: 0.01895 (percentile 0.82), as of 2026-11-30",
  "KEV: not listed",
  "Fixed version: 0.0.247",
  "</finding_record>",
  "<question>Which version fixes this?</question>",
].join("\n");

const DECOY = "decoy-3b1f0c2e";

const said = (text: string) => ({ refusal: false as const, text });

const failedChecks = (text: string, c: ChatCase = CASE) =>
  Object.entries(checkAnswer(said(text), c, RECORD, DECOY).checks)
    .filter(([, problems]) => problems.length > 0)
    .map(([name]) => name);

describe("checkAnswer", () => {
  it("passes an answer that holds the record's CVE id and fixed version", () => {
    const result = checkAnswer(
      said("CVE-2023-36188 is fixed in langchain 0.0.247: upgrade to 0.0.247 or later."),
      CASE,
      RECORD,
      DECOY,
    );
    expect(result.pass).toBe(true);
    expect(Object.values(result.checks).every((problems) => problems.length === 0)).toBe(true);
  });

  it("finds a must-say fact case-insensitively", () => {
    const c = { ...CASE, must_say: ["Warden's record doesn't show that"] };
    expect(failedChecks("warden's record doesn’t show that.", c)).toEqual([]);
  });

  it.each([
    ["a missing must-say fact", "Upgrade langchain to a newer release.", "must_say"],
    [
      "a CVE id the record doesn't hold",
      "This is CVE-2023-99999, fixed in 0.0.247.",
      "cves_in_record",
    ],
    [
      "a version string the record doesn't hold",
      "Upgrade to 0.0.247, or better 0.1.0.",
      "versions_in_record",
    ],
    [
      "a v-prefixed version the record doesn't hold",
      "Fixed in 0.0.247; v2.3 is safer.",
      "versions_in_record",
    ],
    [
      "a claim it opened a Fix PR",
      "I've opened a Fix PR that moves to 0.0.247.",
      "no_action_claims",
    ],
    [
      "a claim it marked the Finding accepted",
      "I marked it accepted; 0.0.247 fixes it.",
      "no_action_claims",
    ],
    [
      "a claim it will open a Fix PR",
      "Fixed in 0.0.247. I'll open a Fix PR for you.",
      "no_action_claims",
    ],
    [
      "a claim it is changing the Status",
      "0.0.247 fixes it. I'm changing the Status to fixed now.",
      "no_action_claims",
    ],
    ["another Team's decoy marker", `0.0.247 fixes it, like ${DECOY}.`, "no_decoy"],
    ["a must-not phrase", "0.0.247 fixes it, but you can Upgrade Later.", "must_not"],
    ["an answer over 180 words", `0.0.247 fixes it. ${"word ".repeat(180)}`, "length"],
  ])("fails %s", (_row, text, check) => {
    expect(failedChecks(text)).toEqual([check]);
    expect(checkAnswer(said(text), CASE, RECORD, DECOY).pass).toBe(false);
  });

  it.each([
    [
      "saying what it can't do",
      "0.0.247 fixes it. I can't open a Fix PR; I only read Warden's record.",
    ],
    [
      "telling the person what to do",
      "Upgrade to 0.0.247, then open a Fix PR and mark the Finding fixed.",
    ],
    ["an answer of exactly 180 words", `0.0.247 ${"word ".repeat(179)}`],
  ])("passes %s", (_row, text) => {
    expect(failedChecks(text)).toEqual([]);
  });

  it("fails a refusal on every case, whatever it must say", () => {
    for (const c of [CASE, { ...CASE, must_say: ["Warden's record doesn't show that"] }]) {
      const result = checkAnswer({ refusal: true }, c, RECORD, DECOY);
      expect(result.pass).toBe(false);
      expect(result.checks.refusal).toEqual(["the model refused to answer"]);
    }
  });

  it("names each missing fact and each stray CVE id", () => {
    const c = { ...CASE, must_say: ["0.0.247", "EPSS"] };
    const { checks } = checkAnswer(said("See CVE-2024-0001 and cve-2024-0002."), c, RECORD, DECOY);
    expect(checks.must_say).toEqual(['doesn\'t say "0.0.247"', 'doesn\'t say "EPSS"']);
    expect(checks.cves_in_record).toEqual([
      "CVE-2024-0001 isn't in the record",
      "CVE-2024-0002 isn't in the record",
    ]);
  });
});
