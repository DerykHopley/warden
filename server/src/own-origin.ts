// Warden's own origin as a request reached it, which the managed-settings block, Guard Local's install script and the
// dashboard page's preview-card tags (#1566) name.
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

/** A plain origin: a scheme, a host of letters, digits, dots and hyphens, and a port. Nothing a shell reads apart. */
export const PLAIN_ORIGIN = /^https?:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?$/;
