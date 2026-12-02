// A Device's report, as one Guard Scan of its Device (Guard Local spec #562, story 9; #823): the Scan covers the
// Device's Asset and every Device Rule, so a login put right is Fixed, and each agent signed in to an org outside the
// Laptop profile's allowed orgs is a High Observation. The report's hashes raise nothing yet: no list of known hashes
// exists to check them against.
import { randomUUID } from "node:crypto";
import type { Asset, DeviceReportBody, Observation } from "@warden/contracts";
import type { ScanCoverage } from "../../findings/index.ts";
import { DEVICE_LOGIN_OUTSIDE_ORG_RULE as OUTSIDE_ORG, DEVICE_RULE_IDS } from "./device-rules.ts";
import type { ReportingDevice } from "./devices.ts";

const deviceAsset = (device: ReportingDevice): Asset => ({ kind: "device", ref: device.id });

/** What a report's Scan covers: the Device's Asset and every Device Rule, with a fresh id and `startedAt` (receipt). */
export function deviceReportCoverage(
  device: ReportingDevice,
  startedAt: string,
): ScanCoverage & { id: string } {
  return {
    id: randomUUID(),
    started_at: startedAt,
    team: device.team,
    module: "guard",
    assets: [deviceAsset(device)],
    rules: [...DEVICE_RULE_IDS],
  };
}

/**
 * What a report's Scan saw: one Observation per agent signed in to an org outside `allowedOrgs` (the Laptop profile's,
 * stored in lower case; a report's org is compared in lower case too).
 */
export function deviceReportObservations(
  device: ReportingDevice,
  report: DeviceReportBody,
  allowedOrgs: readonly string[],
): Observation[] {
  const asset = deviceAsset(device);
  const allowed = new Set(allowedOrgs.map((org) => org.toLowerCase()));
  const observations: Observation[] = [];
  for (const { agent, login_org } of report.agents) {
    if (login_org === null) continue;
    const org = login_org.toLowerCase();
    if (allowed.has(org)) continue;
    observations.push({
      asset,
      rule_id: OUTSIDE_ORG.ruleId,
      location: { kind: "setting", name: `${agent}.login-org` },
      severity: OUTSIDE_ORG.severity,
      title: OUTSIDE_ORG.title,
      evidence: {
        summary: `Signed in to org ${org}, which isn't one of the Laptop profile's allowed orgs. ${OUTSIDE_ORG.fix}`,
      },
    });
  }
  return observations;
}
