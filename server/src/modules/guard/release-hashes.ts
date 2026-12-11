// The accepted release hashes (Guard Local spec #562, slice 9b; #824): per component a Device reports, the SHA-256s
// Warden accepts. A reported hash outside its component's list is a High `guard/device-hash-mismatch` Finding. A
// committed list in its own file, so each slice that fills one edits only this file, and no Rule change touches it.

/** The components a Device reports a hash for, each named as its Finding's Location (`<component>.sha256`). */
export type ReleaseComponent = "guard-local" | "safeagents" | "plugin";

/** Per component, the SHA-256s Warden accepts, as 64 lower-case hex digits (as a report sends them). */
export type AcceptedReleaseHashes = Readonly<Record<ReleaseComponent, readonly string[]>>;

/**
 * A component's list holds the hashes of its releases a laptop may still run, so any other hash reported is a
 * mismatch; an empty list accepts nothing.
 */
export const ACCEPTED_RELEASE_HASHES: AcceptedReleaseHashes = {
  // Filled by `guard-local/scripts/accept-release-hashes.sh <tag>` from the release's BINARY_SHA256SUMS: one comment
  // ("<tag> <target>") and hash per binary, sorted by release then target. Keep its shape, so the script can read it.
  "guard-local": [
    // guard-local-v0.2.0 aarch64-apple-darwin
    "c895a720a8746f25326784b62ccc1edd4502a843137437ecd5be78c7dc03ee42",
    // guard-local-v0.2.0 aarch64-unknown-linux-musl
    "9268f782143923e2f841dc029cbfba94dc563f1bbca67e96206c23eb63adcfbc",
    // guard-local-v0.2.0 x86_64-apple-darwin
    "232ab9834f4b5d15b3f08511965c2edf076fe519b7915548fdce65211a6015cf",
    // guard-local-v0.2.0 x86_64-unknown-linux-musl
    "905390a463541bb58cd05cd55f1ad10ca75737cd6feb3fb91d39ae629a859924",
    // guard-local-v0.3.0 aarch64-apple-darwin
    "498c7b35f5bac537ef3d1d9c948c168f8c59b1dbe810956769ca34d930edd27c",
    // guard-local-v0.3.0 aarch64-unknown-linux-musl
    "879328844f30ffdf24acc2e3ecf2de256ad55227ed093c4ceb4f9a825c7cc8f1",
    // guard-local-v0.3.0 x86_64-apple-darwin
    "03c07e0fea1a34f6a88efdf846c92065b8571c1912de271c14242043363a6ea4",
    // guard-local-v0.3.0 x86_64-unknown-linux-musl
    "14044ddaf4754ab454cbed7d078857c2b9a5e2abe39ceeeea41da4640a397fd2",
  ],
  // The manifest hash of SafeAgents as `guard-local run` installs it (`SAFEAGENTS_PIN` with the crate's
  // constraints.txt; #923): `safeagents::manifest_hash` in guard-local. Measured from a pinned install's
  // site-packages folder (`<state dir>/safeagents/tools/safeagents/lib/python3.*/site-packages`) with:
  //   { find safeagents atif_scan -type f -not -path '*/__pycache__/*' -not -name '*.pyc' -exec sha256sum {} + \
  //       | awk '{print $2"  "$1}'
  //     printf 'frozen-packages.txt  %s\n' "$(ls -d *.dist-info | sed 's/\.dist-info$//; s/-/==/' \
  //       | LC_ALL=C sort | sha256sum | cut -d' ' -f1)"; } | LC_ALL=C sort | sha256sum
  // The same on a Fedora host and in Guard Local's Debian test container, each with uv's own Python 3.14.8
  // (`SAFEAGENTS_PYTHON`, which the install asks for) and `UV_NO_CONFIG=1`. A new pin, new constraints or a new
  // Python needs a new hash. Only Linux x86_64 is measured: no macOS hash is here yet, so a Mac's SafeAgents reads as
  // a mismatch until a later slice (20 or 21) measures and adds it.
  safeagents: [
    // be292e11965d866756029c875be31fcceef04be4 x86_64-unknown-linux
    "4d54fd05f76673e639dda05146a38fafe688eda174675dd33e8dbc5515d4ba37",
  ],
  // Slice 16 fills this, with the plugin's release.
  plugin: [],
};
