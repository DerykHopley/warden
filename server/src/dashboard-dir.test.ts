// The built dashboard's folder the server serves: `dashboard/dist`, unless WARDEN_DASHBOARD_DIR names another, where
// none, empty or whitespace only counts as unset (#1123, #1354).
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { dashboardDirFor } from "./dashboard-dir.ts";

const DIST = fileURLToPath(new URL("../../dashboard/dist", import.meta.url));

describe("dashboardDirFor", () => {
  it.each([
    ["unset", {}],
    ["empty, as .envrc exports a missing one", { WARDEN_DASHBOARD_DIR: "" }],
    ["whitespace only", { WARDEN_DASHBOARD_DIR: " " }],
  ])("is dashboard/dist with WARDEN_DASHBOARD_DIR %s", (_name, env) => {
    expect(dashboardDirFor(env)).toBe(DIST);
  });

  it("is the folder WARDEN_DASHBOARD_DIR names, as given", () => {
    expect(dashboardDirFor({ WARDEN_DASHBOARD_DIR: "/tmp/e2e dashboard " })).toBe(
      "/tmp/e2e dashboard ",
    );
  });
});
