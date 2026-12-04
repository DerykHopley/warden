// The one pattern for a GitHub repo's `owner/name`, as the settings, a repo's URL and GitHub's `full_name` take it.
import { describe, expect, it } from "vitest";
import { REPO_FULL_NAME, REPO_URL } from "./repo-name.ts";

describe("REPO_FULL_NAME and REPO_URL", () => {
  it.each(["octo-org/warden", "a_b/c.d", "acme/.github", "acme/..x", "A1/x-y_z"])(
    "take %s, its owner and name apart",
    (fullName) => {
      const [owner, name] = fullName.split("/");
      expect(REPO_FULL_NAME.exec(fullName)?.slice(1)).toEqual([owner, name]);
      expect(REPO_URL.exec(`https://github.com/${fullName}`)?.slice(1)).toEqual([owner, name]);
    },
  );

  it.each([
    "acme/.",
    "acme/..",
    "../warden",
    "acme",
    "acme/warden/x",
    "acme/war den",
    "acme/warden/",
    "acme/warden?x=1",
    `${"a".repeat(101)}/warden`,
  ])("refuse %s, which would step out of or past one repo's path", (fullName) => {
    expect(REPO_FULL_NAME.test(fullName)).toBe(false);
    expect(REPO_URL.test(`https://github.com/${fullName}`)).toBe(false);
  });

  it.each(["http://github.com/acme/warden", "https://gitlab.com/acme/warden"])(
    "refuse the URL %s, which isn't GitHub's",
    (url) => {
      expect(REPO_URL.test(url)).toBe(false);
    },
  );
});
