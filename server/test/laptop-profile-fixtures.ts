// A Laptop profile's fields for a test to make one from (Guard Local spec #562, #809): the server's tests and the
// browser tests' global setup share them, so both make the same kind of profile. No Application key here is real.
import { randomUUID } from "node:crypto";
import type { LaptopProfileCreateBody } from "@warden/contracts";

/** A valid new profile with a name of its own, one allowed org and a fake Application key; `fields` replace any. */
export function laptopProfileInput(
  fields: Partial<LaptopProfileCreateBody> = {},
): LaptopProfileCreateBody {
  return {
    name: `Laptops ${randomUUID()}`,
    agents: ["claude-code"],
    mode: "flag",
    allowedOrgs: [randomUUID()],
    langfuseHost: "https://cloud.langfuse.com",
    applicationKey: { publicKey: "pk-lf-test", secretKey: "sk-lf-test" },
    ...fields,
  };
}
