// A Device's report, as one Guard Scan of its Device (Guard Local spec #562, stories 9 and 10; #823, #824): the Scan
// covers the Device's Asset and every Device Rule, so a login put right, or a component reinstalled or removed, is
// Fixed. Each agent signed in to an org outside the Laptop profile's allowed orgs is a High Observation, and so is
// each component (Guard Local, SafeAgents, the plugin) reported with a hash outside its accepted releases. A count of
// other Claude settings folders of 1 or more is one Medium Observation (#1053).
import { randomUUID } from "node:crypto";
import type { Asset, DeviceReportBody, Observation } from "@warden/contracts";
import type { ScanCoverage } from "../../findings/index.ts";
import {
  DEVICE_HASH_MISMATCH_RULE as HASH_MISMATCH,
  DEVICE_LOGIN_OUTSIDE_ORG_RULE as OUTSIDE_ORG,
  DEVICE_RULE_IDS,
  DEVICE_UNROUTED_CLAUDE_FOLDER_RULE as UNROUTED_FOLDER,
} from "./device-rules.ts";
import type { ReportingDevice } from "./devices.ts";
import type { AcceptedReleaseHashes, ReleaseComponent } from "./release-hashes.ts";

const deviceAsset = (device: ReportingDevice): Asset => ({ kind: "device", ref: device.id });

/** How many of a hash's hex digits a Finding's evidence shows: enough to tell builds apart, not the whole hash. */
const HASH_DIGITS_SHOWN = 12;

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
 * stored in lower case; a report's org is compared in lower case too), then one per component reported with a hash
 * outside its list in `acceptedHashes`. A component reported as null is none. Then one for other Claude settings
 * folders, when the report counts 1 or more; a count of 0, or none sent, is none.
 */
export function deviceReportObservations(
  device: ReportingDevice,
  report: DeviceReportBody,
  allowedOrgs: readonly string[],
  acceptedHashes: AcceptedReleaseHashes,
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
  const components: { component: ReleaseComponent; named: string; sha256: string | undefined }[] = [
    {
      component: "guard-local",
      named: `Guard Local ${report.guard_local.version}`,
      sha256: report.guard_local.sha256,
    },
    { component: "safeagents", named: "SafeAgents", sha256: report.safeagents?.sha256 },
    { component: "plugin", named: "The plugin", sha256: report.plugin?.sha256 },
  ];
  for (const { component, named, sha256 } of components) {
    if (sha256 === undefined || acceptedHashes[component].includes(sha256)) continue;
    observations.push({
      asset,
      rule_id: HASH_MISMATCH.ruleId,
      location: { kind: "setting", name: `${component}.sha256` },
      severity: HASH_MISMATCH.severity,
      title: HASH_MISMATCH.title,
      evidence: {
        summary: `${named} has hash ${sha256.slice(0, HASH_DIGITS_SHOWN)}…, which isn't an accepted release's. ${HASH_MISMATCH.fix}`,
      },
    });
  }
  const otherFolders = report.other_claude_folders ?? 0;
  if (otherFolders > 0) {
    const folders = otherFolders === 1 ? "folder" : "folders";
    observations.push({
      asset,
      rule_id: UNROUTED_FOLDER.ruleId,
      location: { kind: "setting", name: "claude-code.settings-folders" },
      severity: UNROUTED_FOLDER.severity,
      title: UNROUTED_FOLDER.title,
      evidence: {
        summary: `Found ${otherFolders} other Claude settings ${folders} besides the routed one. ${UNROUTED_FOLDER.fix}`,
      },
    });
  }
  return observations;
}
