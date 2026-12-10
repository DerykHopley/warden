// The dashboard's page with Warden's own origin written in (#1566): its preview-card tags (`og:image`, `og:url`) must be
// absolute, and Warden has no fixed public address in its config, so index.html holds @WARDEN_ORIGIN@ and each answer
// that serves the page writes the origin the request reached over it, as Guard Local's install script is filled in.
// The origin comes from the request's Host, so only a plain origin is written, HTML-escaped as well; any other leaves
// the addresses root-relative.
//
// The page is always answered whole, as a 200: a Range request (some link-preview crawlers send one) would otherwise
// get a part of the template, its placeholder unfilled, so the byte-range headers go. A HEAD gets the filled page's
// length, the same as its GET. It says `Vary: Host` and `Cache-Control: no-cache`, as its content depends on the Host
// (#1584). Every other header stays as `serveStatic` made it.
import { readFile } from "node:fs/promises";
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

/** The file `serveStatic` found for each request, noted by its `onFound`. */
const servedFiles = new WeakMap<Context, string>();

/** `serveStatic`'s `onFound`: notes the file it serves, so `fillOwnOrigin` can read the whole page whatever was asked. */
export function noteServedFile(path: string, c: Context): void {
  servedFiles.set(c, path);
}

/** Writes the request's origin over the placeholder in each HTML page served after it: the dashboard's index.html. */
export function fillOwnOrigin(): MiddlewareHandler {
  return async (c, next) => {
    await next();
    const file = servedFiles.get(c);
    const res = c.res;
    if (file === undefined || !res.headers.get("Content-Type")?.startsWith("text/html")) return;
    // The whole file, not the answer's body, which a Range made a part of the file and a HEAD left empty.
    await res.body?.cancel();
    const filled = (await readFile(file, "utf8")).split(OWN_ORIGIN_PLACEHOLDER).join(pageOrigin(c));
    const headers = new Headers(res.headers);
    headers.delete("Content-Range");
    headers.delete("Accept-Ranges");
    headers.set("Content-Length", String(Buffer.byteLength(filled)));
    // The page differs by Host, so a shared cache keyed on the path alone must not hand one Host's page to another
    // (#1584), and must check back before reusing it. Every answer that serves the page gets both, whatever the Host.
    headers.append("Vary", "Host");
    headers.set("Cache-Control", "no-cache");
    // Cleared first: Hono's setter copies the old answer's headers over a new one, its old length too.
    c.res = undefined;
    c.res = new Response(c.req.method === "HEAD" ? null : filled, { status: 200, headers });
  };
}
