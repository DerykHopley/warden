// Warden's own origin as a request reached it, which the managed-settings block and Guard Local's install script name.
import type { Context } from "hono";

/**
 * Warden's own origin, as the request reached it: its host, and `https` when the front end says TLS ended there
 * (Cloud Run sets `X-Forwarded-Proto`), else the request URL's own scheme. A forged header changes only the caller's
 * own answer. Throws when the request URL can't be read.
 */
export function ownOrigin(c: Context): string {
  const url = new URL(c.req.url);
  const scheme = c.req.header("X-Forwarded-Proto") === "https" ? "https:" : url.protocol;
  return `${scheme}//${url.host}`;
}
