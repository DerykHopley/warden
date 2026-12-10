// The return path (#892): where a finished sign-in sends a signed-out person, the address the signed-out page opened
// at, so a deep link (GitHub's Setup URL, a Findings filter, the page a session ended on) survives signing in. Only a
// path on Warden's own origin is ever one: it's never read from a query anyone could write, and every kept or read
// value goes through `safeReturnPath`.

/** Where Clerk's Discord sign-in comes back to when a session wasn't made at once (Clerk's `redirectCallbackUrl`). */
export const SSO_CALLBACK_PATH = "/sso-callback";

/**
 * Where the Discord start keeps the return path for `/sso-callback`: this tab's `sessionStorage`, beside
 * `warden.githubSignIn`, gone when the tab closes.
 */
export const RETURN_PATH_KEY = "warden.returnPath";

/**
 * The query keys that are the sign-in's own, not the page's: the email form's, an invitation's (#636), and Clerk's
 * redirect keys (@clerk/shared 4.48.3's `RedirectUrls`). A search-param force key wins over the email form's
 * `forceRedirectUrl` prop, so none of them is carried on into the email link or the Discord callback.
 */
const SIGN_IN_KEYS = [
  "sign-in",
  "__clerk_ticket",
  "__clerk_status",
  "redirect_url",
  "sign_in_force_redirect_url",
  "sign_up_force_redirect_url",
  "sign_in_fallback_redirect_url",
  "sign_up_fallback_redirect_url",
];

/** A path without its trailing slashes; `/` stays `/`. */
export const withoutTrailingSlash = (path: string) => path.replace(/\/+$/, "") || "/";

/**
 * The return path of the address a signed-out page opened at: its path and query, without the sign-in's own keys. The
 * hash isn't part of it, as Clerk's `<SignIn>` routes by it. `/sso-callback` is never one.
 */
export function returnPathOf(pathname: string, search: string): string {
  const query = new URLSearchParams(search);
  for (const key of SIGN_IN_KEYS) query.delete(key);
  const rest = query.toString();
  return safeReturnPath(withoutTrailingSlash(pathname) + (rest === "" ? "" : `?${rest}`));
}

/** GitHub's Setup URL, where it sends an Admin back after an install (`/setup/github?installation_id=…`). */
const GITHUB_SETUP_PATH = "/setup/github";

/**
 * The signed-out overview's line saying why a deep link asks for a sign-in (#1536): what the sign-in finishes for
 * GitHub's Setup URL and anything under it, a plain one for any other path, and none for `/`.
 */
export function returnLineOf(returnPath: string): string | null {
  if (returnPath === "/") return null;
  const path = withoutTrailingSlash(returnPath.split("?")[0]!);
  return path === GITHUB_SETUP_PATH || path.startsWith(`${GITHUB_SETUP_PATH}/`)
    ? "Sign in to finish linking GitHub."
    : "Sign in to go on to the page you opened.";
}

/**
 * `value` when it is a path on Warden's own origin, otherwise `/`: it starts with one `/` (not `//` or `/\`, which a
 * browser reads as another host), it keeps `location.origin` once resolved, and it isn't `/sso-callback`.
 */
export function safeReturnPath(value: unknown): string {
  if (typeof value !== "string" || !value.startsWith("/")) return "/";
  if (value.startsWith("//") || value.startsWith("/\\")) return "/";
  let url: URL;
  try {
    url = new URL(value, location.origin);
  } catch {
    return "/";
  }
  if (url.origin !== location.origin) return "/";
  if (withoutTrailingSlash(url.pathname) === SSO_CALLBACK_PATH) return "/";
  return value;
}

/** The email form's address at a return path: the path with `sign-in=email` added, so a reload keeps Clerk's form. */
export function emailSignInAt(path: string): string {
  return `${path}${path.includes("?") ? "&" : "?"}sign-in=email`;
}

/** Keeps the return path for `/sso-callback`. A blocked `sessionStorage` keeps nothing, and the callback uses `/`. */
export function keepReturnPath(path: string): void {
  try {
    sessionStorage.setItem(RETURN_PATH_KEY, path);
  } catch {
    // Nothing kept: signing in still works, and comes back to `/`.
  }
}

/**
 * The kept return path, or `/` with none, one off Warden's origin, or a blocked `sessionStorage`. Reading leaves it:
 * Clerk may sign the person in before its navigation runs, so the callback page and the shell both read it, and each
 * forgets it once it has used it.
 */
export function keptReturnPath(): string {
  try {
    return safeReturnPath(sessionStorage.getItem(RETURN_PATH_KEY));
  } catch {
    return "/";
  }
}

/** Forgets the kept return path, once a sign-in has come back to it. */
export function forgetReturnPath(): void {
  try {
    sessionStorage.removeItem(RETURN_PATH_KEY);
  } catch {
    // Nothing to forget.
  }
}
