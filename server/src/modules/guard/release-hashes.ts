// The accepted release hashes (Guard Local spec #562, slice 9b; #824): per component a Device reports, the SHA-256s
// Warden accepts. A reported hash outside its component's list is a High `guard/device-hash-mismatch` Finding. A
// committed list in its own file, so each slice that fills one edits only this file, and no Rule change touches it.

/** The components a Device reports a hash for, each named as its Finding's Location (`<component>.sha256`). */
export type ReleaseComponent = "guard-local" | "safeagents" | "plugin";

/** Per component, the SHA-256s Warden accepts, as 64 lower-case hex digits (as a report sends them). */
export type AcceptedReleaseHashes = Readonly<Record<ReleaseComponent, readonly string[]>>;

/**
 * Every list is empty for now, so any hash reported is a mismatch. No real laptop reports before slice 10, so no one
 * sees one yet.
 */
export const ACCEPTED_RELEASE_HASHES: AcceptedReleaseHashes = {
  // Slice 10 fills this, with the release publishing its binary's SHA-256 (today's SHA256SUMS covers the archives).
  "guard-local": [],
  // Slice 15 fills this, with SafeAgents' release.
  safeagents: [],
  // Slice 16 fills this, with the plugin's release.
  plugin: [],
};
