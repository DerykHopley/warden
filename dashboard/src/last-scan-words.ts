// A repo's last Scan in words, as Setup's Repo list says it beside the repo's ref (story 2). Pure, so its words are
// tested below the page.
import { startsScans, type Role, type ScanBody } from "@warden/contracts";
import { dayAndTimeWords } from "./date-words.ts";

/**
 * `scan` in words for a person with `role`. A failed Scan says Warden couldn't finish it, then what that person can do
 * next (#1538): Scan now for a Lead or an Admin, who start Scans, or who can for a Member. The server keeps no cause
 * (`scan_requests` holds only the state and times), so none is shown.
 */
export function lastScanWords(scan: ScanBody | null, role: Role | null): string {
  if (scan === null) return "Never scanned";
  switch (scan.state) {
    case "queued":
      return "Queued";
    case "running":
      return "Running";
    // A done or failed Scan always has an ended_at; its queued_at only stands in for the type.
    case "done":
      return `Done, ${dayAndTimeWords(scan.ended_at ?? scan.queued_at)}`;
    case "failed":
      return `Failed, ${dayAndTimeWords(scan.ended_at ?? scan.queued_at)}. Warden couldn't finish this Scan. ${
        startsScans(role) ? "Scan now to try again." : "A Lead or an Admin can scan again."
      }`;
  }
}
