// The built dashboard's folder the server serves, pulled out of server start so the choice can be tested.
import { fileURLToPath } from "node:url";
import { setting } from "./config.ts";

/**
 * `dashboard/dist` unless WARDEN_DASHBOARD_DIR names another build (the browser tests' own). None, empty or whitespace
 * only counts as unset (#1123); a named folder is used as given.
 */
export function dashboardDirFor(env: Record<string, string | undefined>): string {
  return (
    setting(env.WARDEN_DASHBOARD_DIR) ??
    fileURLToPath(new URL("../../dashboard/dist", import.meta.url))
  );
}
