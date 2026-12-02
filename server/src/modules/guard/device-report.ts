// A Device's report, as one Guard Scan of its Device (Guard Local spec #562, story 9; #823): the Scan covers the
// Device's Asset and every Device Rule, so a login put right is Fixed, and each agent signed in to an org outside the
// Laptop profile's allowed orgs is a High Observation. The report's hashes raise nothing yet: no list of known hashes
// exists to check them against.
import { randomUUID } from "node:crypto";
import type { Asset, DeviceReportBody, Observation } from "@warden/contracts";
import type { ScanCoverage } from "../../findings/index.ts";
import { DEVICE_LOGIN_OUTSIDE_ORG, DEVICE_RULE_IDS, DEVICE_RULES } from "./device-rules.ts";

/** A Device, as its token names it. */
export type ReportingDevice = { team: string; id: string };

const outsideOrg = DEVICE_RULES.find((rule) => rule.ruleId === DEVICE_LOGIN_OUTSIDE_ORG);

/**
 * The Scan a report makes: its coverage, with a fresh id and `startedAt` (when the report was received), and what it
 * saw. `allowedOrgs` are the Laptop profile's, stored in lower case; a report's org is compared in lower case too.
 */
export function deviceReportScan(
  device: ReportingDevice,
  report: DeviceReportBody,
  allowedOrgs: readonly string[],
  startedAt: string,
): { coverage: ScanCoverage & { id: string }; observations: Observation[] } {
  if (outsideOrg === undefined) throw new Error(`no Device Rule ${DEVICE_LOGIN_OUTSIDE_ORG}`);
  const asset: Asset = { kind: "device", ref: device.id };
  const allowed = new Set(allowedOrgs.map((org) => org.toLowerCase()));
  const observations: Observation[] = [];
  for (const { agent, login_org } of report.agents) {
    if (login_org === null) continue;
    const org = login_org.toLowerCase();
    if (allowed.has(org)) continue;
    observations.push({
      asset,
      rule_id: outsideOrg.ruleId,
      location: { kind: "setting", name: `${agent}.login-org` },
      severity: outsideOrg.severity,
      title: outsideOrg.title,
      evidence: {
        summary: `${agent} is signed in to org ${org}, which isn't one of the Laptop profile's allowed orgs. ${outsideOrg.fix}`,
      },
    });
  }
  return {
    coverage: {
      id: randomUUID(),
      started_at: startedAt,
      team: device.team,
      module: "guard",
      assets: [asset],
      rules: [...DEVICE_RULE_IDS],
    },
    observations,
  };
}
