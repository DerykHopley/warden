// @vitest-environment node
// A repo's last Scan in words, as Setup's Repo list says it beside the repo's ref (story 2). A failed Scan says Warden
// couldn't finish it and what the reader can do next (#1538): the server keeps no cause, so none is shown.
import type { Role, ScanBody, ScanState } from "@warden/contracts";
import { describe, expect, it } from "vitest";
import { dayAndTimeWords } from "../src/date-words.ts";
import { lastScanWords } from "../src/last-scan-words.ts";

const QUEUED = "2026-12-10T09:00:00.000Z";
const ENDED = "2026-12-10T09:14:00.000Z";
const scan = (state: ScanState): ScanBody => ({
  id: "0b6f1e9c-2d1f-4c55-9a3e-7f1d2c3b4a5e",
  module: "guard",
  state,
  assets: [{ kind: "repo", ref: "https://github.com/acme/web" }],
  rules: ["guard/secret-in-repo"],
  queued_at: QUEUED,
  started_at: state === "queued" ? null : "2026-12-10T09:00:20.000Z",
  ended_at: state === "done" || state === "failed" ? ENDED : null,
  progress: { current: null, done: [] },
});

describe("lastScanWords", () => {
  it.each<Role>(["admin", "lead", "member"])("says the same as %s before a Scan fails", (role) => {
    expect(lastScanWords(null, role)).toBe("Never scanned");
    expect(lastScanWords(scan("queued"), role)).toBe("Queued");
    expect(lastScanWords(scan("running"), role)).toBe("Running");
    expect(lastScanWords(scan("done"), role)).toBe(`Done, ${dayAndTimeWords(ENDED)}`);
  });

  it.each<[Role | null, string]>([
    ["admin", "Scan now to try again."],
    ["lead", "Scan now to try again."],
    ["member", "A Lead or an Admin can scan again."],
    [null, "A Lead or an Admin can scan again."],
  ])("says a failed Scan ended, that Warden couldn't finish it, and as %s, %j", (role, next) => {
    expect(lastScanWords(scan("failed"), role)).toBe(
      `Failed, ${dayAndTimeWords(ENDED)}. Warden couldn't finish this Scan. ${next}`,
    );
  });
});
