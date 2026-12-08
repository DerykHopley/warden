// The return path (#892): where a finished sign-in sends a signed-out person, the address they opened, and only ever a
// path on Warden's own origin.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  emailSignInAt,
  forgetReturnPath,
  keepReturnPath,
  keptReturnPath,
  RETURN_PATH_KEY,
  returnPathOf,
  safeReturnPath,
} from "../src/return-path.ts";

afterEach(() => {
  vi.restoreAllMocks();
  sessionStorage.clear();
});

describe("returnPathOf", () => {
  it.each([
    ["/setup/github?installation_id=1", "/setup/github?installation_id=1"],
    ["/findings?severity=high&sign-in=email", "/findings?severity=high"],
    ["/?__clerk_ticket=t&__clerk_status=sign_up", "/"],
    ["/people#/factor-one", "/people"],
    ["/sso-callback", "/"],
    ["/people/", "/people"],
    // The address `guard-local login` prints (Guard Local spec #562, story 6).
    ["/device", "/device"],
    ["/", "/"],
  ])("at %s gives %s", (address, path) => {
    const url = new URL(address, location.origin);
    expect(returnPathOf(url.pathname, url.search)).toBe(path);
  });

  // Clerk's own redirect keys: a search-param force key wins over the email form's `forceRedirectUrl` prop, so one
  // carried on into the email link or the Discord callback would choose where the sign-in goes.
  it.each([
    "redirect_url",
    "sign_in_force_redirect_url",
    "sign_up_force_redirect_url",
    "sign_in_fallback_redirect_url",
    "sign_up_fallback_redirect_url",
  ])("drops Clerk's own redirect key %s", (key) => {
    const url = new URL(
      `/setup/github?installation_id=1&${key}=${encodeURIComponent("https://evil.example/x")}`,
      location.origin,
    );
    expect(returnPathOf(url.pathname, url.search)).toBe("/setup/github?installation_id=1");
  });

  it("gives / for an address whose path names another origin", () => {
    expect(returnPathOf("//evil.example/x", "")).toBe("/");
  });
});

describe("safeReturnPath", () => {
  it.each(["/setup/github?installation_id=1", "/people", "/"])("keeps %s", (value) => {
    expect(safeReturnPath(value)).toBe(value);
  });

  it.each([
    ["a full URL", "https://evil.example/x"],
    ["a scheme-relative URL", "//evil.example/x"],
    ["a backslash after the slash", "/\\evil.example"],
    ["a tab that the URL parser drops", "/\t/evil.example"],
    ["a script URL", "javascript:alert(1)"],
    ["an empty string", ""],
    ["nothing kept", null],
    ["a number", 1],
    ["the Discord callback", "/sso-callback"],
    ["the Discord callback with a query", "/sso-callback?x=1"],
  ])("gives / for %s", (_what, value) => {
    expect(safeReturnPath(value)).toBe("/");
  });
});

describe("emailSignInAt", () => {
  it.each([
    ["/", "/?sign-in=email"],
    ["/setup/github?installation_id=1", "/setup/github?installation_id=1&sign-in=email"],
    ["/people", "/people?sign-in=email"],
  ])("at %s is %s", (path, href) => {
    expect(emailSignInAt(path)).toBe(href);
  });
});

describe("the kept return path", () => {
  it("is kept under warden.returnPath, read as kept, and gone once forgotten", () => {
    expect(RETURN_PATH_KEY).toBe("warden.returnPath");
    keepReturnPath("/setup/github?installation_id=1");
    expect(sessionStorage.getItem(RETURN_PATH_KEY)).toBe("/setup/github?installation_id=1");
    expect(keptReturnPath()).toBe("/setup/github?installation_id=1");
    // A read leaves it: Clerk may sign the person in before its navigation runs, and both read it.
    expect(keptReturnPath()).toBe("/setup/github?installation_id=1");

    forgetReturnPath();
    expect(sessionStorage.getItem(RETURN_PATH_KEY)).toBeNull();
    expect(keptReturnPath()).toBe("/");
  });

  it("reads / for a kept path on another origin", () => {
    sessionStorage.setItem(RETURN_PATH_KEY, "//evil.example");
    expect(keptReturnPath()).toBe("/");
  });

  it("reads / and keeps nothing, without throwing, when sessionStorage is blocked", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    expect(() => keepReturnPath("/people")).not.toThrow();
    expect(keptReturnPath()).toBe("/");
    expect(() => forgetReturnPath()).not.toThrow();
  });
});
