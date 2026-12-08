// What a Device is, in a file of its own: the Device API (`device-api.ts`) and the Laptop profiles' Standing
// acceptances (`laptop-profiles.ts`) both take it, and `device-api.ts` imports `laptop-profiles.ts`, so either file
// holding it would make the two import each other.
import { z } from "zod";
import { contractsRegistry } from "./finding.ts";

/** What a Device is (GLOSSARY: Company device, Personal device). */
export const DeviceKind = z.enum(["company", "personal"]).register(contractsRegistry, {
  id: "DeviceKind",
  description: "A Company device or a Personal device.",
});
export type DeviceKind = z.infer<typeof DeviceKind>;
