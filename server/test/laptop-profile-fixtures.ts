// A Laptop profile's fields for a test to make one from (Guard Local spec #562, #809): the server's tests and the
// browser tests' global setup share them, so both make the same kind of profile. No Application key here is real.
import { randomUUID } from "node:crypto";
import type { LaptopProfileCreateBody, LaptopProfileLangfuse } from "@warden/contracts";

/**
 * Fields to replace a test profile's with: any of its own, and its Langfuse target whole (a host and a key, or
 * neither), as a create takes no half (#1221).
 */
export type LaptopProfileInputFields = Partial<
  Omit<LaptopProfileCreateBody, keyof LaptopProfileLangfuse>
> &
  (LaptopProfileLangfuse | { langfuseHost?: never; applicationKey?: never });

/** A valid new profile with a name of its own, one allowed org and a fake Application key; `fields` replace any. */
export function laptopProfileInput(fields: LaptopProfileInputFields = {}): LaptopProfileCreateBody {
  const profile = {
    name: fields.name ?? `Laptops ${randomUUID()}`,
    agents: fields.agents ?? ["claude-code"],
    mode: fields.mode ?? "flag",
    allowedOrgs: fields.allowedOrgs ?? [randomUUID()],
  };
  if (fields.langfuseHost === null) return { ...profile, langfuseHost: null };
  if (fields.langfuseHost !== undefined) {
    return { ...profile, langfuseHost: fields.langfuseHost, applicationKey: fields.applicationKey };
  }
  return {
    ...profile,
    langfuseHost: "https://cloud.langfuse.com",
    applicationKey: { publicKey: "pk-lf-test", secretKey: "sk-lf-test" },
  };
}
