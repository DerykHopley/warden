// The dashboard's page with Warden's own origin written in (#1566): its preview-card tags (`og:image`, `og:url`) must be
// absolute, and Warden has no fixed public address in its config, so index.html holds @WARDEN_ORIGIN@ and each answer
// that serves the page writes the origin the request reached over it, as Guard Local's install script is filled in.
// The origin comes from the request's Host, so only a plain origin is written, HTML-escaped as well; any other leaves
// the addresses root-relative. Everything else about the answer stays as `serveStatic` made it: its status and
// headers, with Content-Length set to the filled page's length.
import type { Context, MiddlewareHandler } from "hono";
import { ownOrigin, PLAIN_ORIGIN } from "./own-origin.ts";

/** What index.html holds wherever Warden's own origin belongs. */
export const OWN_ORIGIN_PLACEHOLDER = "@WARDEN_ORIGIN@";

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => ESCAPES[char]!);

/** The origin to write into the page: the request's own when it's a plain origin, else none (root-relative). */
function pageOrigin(c: Context): string {
  let origin: string;
  try {
    origin = ownOrigin(c);
  } catch {
    return "";
  }
  return PLAIN_ORIGIN.test(origin) ? escapeHtml(origin) : "";
}

/** Writes the request's origin over the placeholder in each HTML page served after it: the dashboard's index.html. */
export function fillOwnOrigin(): MiddlewareHandler {
  return async (c, next) => {
    await next();
    const res = c.res;
    if (c.req.method !== "GET" || res.status !== 200) return;
    if (!res.headers.get("Content-Type")?.startsWith("text/html")) return;
    const page = await res.text();
    const filled = page.split(OWN_ORIGIN_PLACEHOLDER).join(pageOrigin(c));
    const headers = new Headers(res.headers);
    headers.set("Content-Length", String(Buffer.byteLength(filled)));
    // Cleared first: Hono's setter copies the old answer's headers over a new one, its old length too.
    c.res = undefined;
    c.res = new Response(filled, { status: res.status, statusText: res.statusText, headers });
  };
}
