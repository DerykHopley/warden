// The release reader's choice of the newest Guard Local release (#660), against the fake GitHub: published
// `guard-local-v<x.y.z>` releases only, never a draft, a pre-release or another tag in the repo. And whether the
// start-up file builds a reader at all.
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  fakeGitHubReleases,
  RELEASE_REPO,
  type FakeRelease,
} from "../../../test/fake-github-releases.ts";
import { createGuardLocalReleases, guardLocalReleasesFor } from "./guard-local-releases.ts";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const reader = (releases: FakeRelease[]) =>
  createGuardLocalReleases({
    clientId: "Iv23li-fake-client",
    privateKey,
    ...RELEASE_REPO,
    fetch: fakeGitHubReleases(releases).fetch,
  });

/** The releases the ticket names: two published, a draft, a pre-release and an app release. */
const RELEASES: FakeRelease[] = [
  { tag: "v9.9.9" },
  { tag: "guard-local-v0.4.0-rc.1", prerelease: true },
  { tag: "guard-local-v0.3.0", draft: true },
  { tag: "guard-local-v0.2.0" },
  { tag: "guard-local-v0.1.0" },
];

describe("createGuardLocalReleases's newest()", () => {
  it("answers the newest published guard-local-v<x.y.z> release", async () => {
    expect(await reader(RELEASES).newest()).toBe("guard-local-v0.2.0");
  });

  it("answers none for a repo holding only drafts, pre-releases and an app release", async () => {
    const releases = RELEASES.filter(({ tag }) => !/^guard-local-v0\.[12]\.0$/.test(tag));
    expect(await reader(releases).newest()).toBeUndefined();
  });

  it("orders by version, not by the list's order or as text", async () => {
    const releases = [
      { tag: "guard-local-v0.9.0" },
      { tag: "guard-local-v0.10.0" },
      { tag: "guard-local-v0.2.0" },
    ];
    expect(await reader(releases).newest()).toBe("guard-local-v0.10.0");
  });

  it("never picks a pre-release GitHub marks under a plain x.y.z tag", async () => {
    const releases = [
      { tag: "guard-local-v1.0.0", prerelease: true },
      { tag: "guard-local-v0.2.0" },
    ];
    expect(await reader(releases).newest()).toBe("guard-local-v0.2.0");
  });
});

describe("guardLocalReleasesFor (the start-up file's choice)", () => {
  const app = { clientId: "Iv23li-fake-client", clientSecret: "fake-secret", privateKey };
  const release = { ...RELEASE_REPO };

  it("reads nothing with the settings unset, or with no read-only App", () => {
    expect(guardLocalReleasesFor({ github: app, guardLocalRelease: undefined })).toBeUndefined();
    expect(
      guardLocalReleasesFor({ github: undefined, guardLocalRelease: release }),
    ).toBeUndefined();
  });

  it("reads the release repo with both", () => {
    expect(guardLocalReleasesFor({ github: app, guardLocalRelease: release })).toBeDefined();
  });
});
