// The preview card for shared links (#1566): `/` answers the dashboard's own index.html with its `og:` and `twitter:`
// tags, `og:image` and `og:url` made absolute from the origin the request reached, and the image is a 1200×630 PNG
// served from that origin. The dashboard's real index.html and committed image, in a throwaway folder as a build has
// them, so a tag dropped from the page fails here.
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { FRONTEND_API_HOST, testApp, testKey } from "./helpers.ts";

const DASHBOARD = fileURLToPath(new URL("../../dashboard/", import.meta.url));
const ORIGIN = "https://preview.warden.test";
const LEDE =
  "Warden scans your Repos and Agent sessions for risky configuration, leaked secrets and vulnerable Dependencies, " +
  "then turns Findings into audit-ready evidence.";

let publicPem: string;
beforeAll(async () => {
  ({ publicPem } = await testKey());
});

/** A built dashboard's folder: the real index.html and preview card, as `vite build` lays them out. */
function builtDashboard(): string {
  const dir = mkdtempSync(join(tmpdir(), "warden-dashboard-"));
  copyFileSync(join(DASHBOARD, "index.html"), join(dir, "index.html"));
  copyFileSync(join(DASHBOARD, "public", "preview-card.png"), join(dir, "preview-card.png"));
  return dir;
}

/** Each `<meta>` in the page by its `property` or `name`, to its `content`. */
function metaTags(page: string): Map<string, string> {
  const tags = new Map<string, string>();
  for (const [tag] of page.matchAll(/<meta\b[^>]*>/g)) {
    const key = /\b(?:property|name)="([^"]+)"/.exec(tag)?.[1];
    const content = /\bcontent="([^"]*)"/.exec(tag)?.[1];
    if (key !== undefined && content !== undefined) tags.set(key, content);
  }
  return tags;
}

describe("the preview card for shared links", () => {
  it.each(["/", "/findings"])(
    "%s carries the og: and twitter: tags, og:image and og:url absolute from the request's origin",
    async (path) => {
      const { app } = testApp({ publicPem, dashboardDir: builtDashboard() });
      const res = await app.request(`${ORIGIN}${path}`);
      expect(res.status).toBe(200);
      const page = await res.text();
      const tags = metaTags(page);
      expect(Object.fromEntries(tags)).toMatchObject({
        description: LEDE,
        "og:title": "Warden: Secure agents. Secure business.",
        "og:description": LEDE,
        "og:type": "website",
        "og:url": `${ORIGIN}/`,
        "og:image": `${ORIGIN}/preview-card.png`,
        "og:image:width": "1200",
        "og:image:height": "630",
        "og:image:alt": expect.stringMatching(/\S/),
        "twitter:card": "summary_large_image",
      });
      expect(page).not.toContain("@WARDEN_ORIGIN@");
      // The page's own headers are serveStatic's, with the length of the page as filled in.
      expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(res.headers.get("last-modified")).toMatch(/GMT$/);
      expect(res.headers.get("content-length")).toBe(String(Buffer.byteLength(page)));
      expect(res.headers.get("content-security-policy")).toMatch(/default-src 'self'/);
    },
  );

  // The server fills in every placeholder in the page, so one anywhere else (a comment's wording) would get the origin.
  it("index.html holds the origin placeholder only in og:url and og:image", () => {
    const page = readFileSync(join(DASHBOARD, "index.html"), "utf8");
    const holders = page.split("\n").filter((line) => line.includes("@WARDEN_ORIGIN@"));
    expect(holders.map((line) => line.trim())).toEqual([
      '<meta property="og:url" content="@WARDEN_ORIGIN@/" />',
      '<meta property="og:image" content="@WARDEN_ORIGIN@/preview-card.png" />',
    ]);
  });

  it("takes https from X-Forwarded-Proto, as the Guard Local install script does", async () => {
    const { app } = testApp({ publicPem, dashboardDir: builtDashboard() });
    const res = await app.request("http://warden.test:8443/", {
      headers: { "X-Forwarded-Proto": "https" },
    });
    expect(metaTags(await res.text()).get("og:url")).toBe("https://warden.test:8443/");
  });

  it("leaves the image's and the page's addresses relative when the request's origin isn't a plain one", async () => {
    const { app } = testApp({ publicPem, dashboardDir: builtDashboard() });
    const res = await app.request("http://not_plain.warden.test/");
    expect(res.status).toBe(200);
    const page = await res.text();
    const tags = metaTags(page);
    expect(tags.get("og:image")).toBe("/preview-card.png");
    expect(tags.get("og:url")).toBe("/");
    expect(page).not.toContain("not_plain");
    expect(page).not.toContain("@WARDEN_ORIGIN@");
  });

  // Some link-preview crawlers ask for the page's first bytes only. A part of the file would be the template, its
  // placeholder unfilled, so the filled page is the answer to any Range: whole, as a 200, with no byte-range headers.
  it.each([
    ["/", "bytes=0-524287"],
    ["/", "bytes=0-99"],
    ["/", "bytes=999999-"],
    ["/findings", "bytes=0-524287"],
  ])("%s with Range %s still answers the whole page, filled in, as a 200", async (path, range) => {
    const { app } = testApp({ publicPem, dashboardDir: builtDashboard() });
    const res = await app.request(`${ORIGIN}${path}`, { headers: { Range: range } });
    expect(res.status).toBe(200);
    const page = await res.text();
    expect(metaTags(page).get("og:image")).toBe(`${ORIGIN}/preview-card.png`);
    expect(page).not.toContain("@WARDEN_ORIGIN@");
    expect(page).toContain("</html>");
    expect(res.headers.get("content-length")).toBe(String(Buffer.byteLength(page)));
    expect(res.headers.get("content-range")).toBeNull();
    expect(res.headers.get("accept-ranges")).toBeNull();
    expect(res.headers.get("content-security-policy")).toMatch(/default-src 'self'/);
  });

  it.each(["/", "/findings"])(
    "a HEAD of %s gives the same Content-Length as its GET",
    async (path) => {
      const { app } = testApp({ publicPem, dashboardDir: builtDashboard() });
      const get = await app.request(`${ORIGIN}${path}`);
      const head = await app.request(`${ORIGIN}${path}`, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(head.headers.get("content-length")).toBe(get.headers.get("content-length"));
      expect(await head.text()).toBe("");
    },
  );

  it("serves the image as a 1200×630 PNG", async () => {
    const { app } = testApp({ publicPem, dashboardDir: builtDashboard() });
    const res = await app.request(`${ORIGIN}/preview-card.png`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    const bytes = Buffer.from(await res.arrayBuffer());
    // The PNG signature, then the IHDR chunk's width and height.
    expect(bytes.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    expect(bytes.subarray(12, 16).toString("ascii")).toBe("IHDR");
    expect({ width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }).toEqual({
      width: 1200,
      height: 630,
    });
    expect(bytes.equals(readFileSync(join(DASHBOARD, "public", "preview-card.png")))).toBe(true);
  });
});

// The filled page's content depends on the request's Host, so a shared cache keyed on the path alone could hand one
// Host's page to another (#1584): the page says `Vary: Host` and `Cache-Control: no-cache`, and nothing else does.
describe("the origin-filled page's caching headers", () => {
  // The CSP as it was before #1584, written out, so a change to it fails here.
  const CSP =
    "default-src 'self'; " +
    `script-src 'self' https://${FRONTEND_API_HOST} https://challenges.cloudflare.com https://*.protect.clerk.com; ` +
    `connect-src 'self' https://${FRONTEND_API_HOST} https://*.protect.clerk.com:*; ` +
    "img-src 'self' https://img.clerk.com data:; " +
    "worker-src 'self' blob:; " +
    "style-src 'self' 'unsafe-inline'; " +
    "frame-src 'self' https://challenges.cloudflare.com https://*.protect.clerk.com; " +
    "form-action 'self'; " +
    "base-uri 'self'; " +
    "object-src 'none'; " +
    "frame-ancestors 'none'";

  /** A built dashboard with one hashed asset, as `vite build` names them. */
  function dashboardWithAsset(): string {
    const dir = builtDashboard();
    mkdirSync(join(dir, "assets"));
    writeFileSync(join(dir, "assets", "index-Bx7f3kQ2.js"), "console.log('warden');\n");
    return dir;
  }

  const varyNames = (res: Response) =>
    (res.headers.get("vary") ?? "").split(",").map((name) => name.trim().toLowerCase());

  it.each<[string, string, RequestInit]>([
    ["GET /", `${ORIGIN}/`, {}],
    ["HEAD /", `${ORIGIN}/`, { method: "HEAD" }],
    ["Range GET /", `${ORIGIN}/`, { headers: { Range: "bytes=0-99" } }],
    ["GET /overview, a route that falls back to the page", `${ORIGIN}/overview`, {}],
    ["GET / with a Host that fails the origin check", "http://not_plain.warden.test/", {}],
  ])("%s sends Vary: Host and Cache-Control: no-cache", async (_name, url, init) => {
    const { app } = testApp({ publicPem, dashboardDir: builtDashboard() });
    const res = await app.request(url, init);
    expect(res.status).toBe(200);
    expect(varyNames(res)).toContain("host");
    expect(res.headers.get("cache-control")).toBe("no-cache");
  });

  it.each(["/assets/index-Bx7f3kQ2.js", "/preview-card.png"])(
    "%s keeps its caching headers: no Cache-Control and no Vary: Host",
    async (path) => {
      const { app } = testApp({ publicPem, dashboardDir: dashboardWithAsset() });
      const res = await app.request(`${ORIGIN}${path}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBeNull();
      expect(varyNames(res)).not.toContain("host");
    },
  );

  it("an API answer gains no Vary: Host", async () => {
    const { app } = testApp({ publicPem, dashboardDir: builtDashboard() });
    const res = await app.request(`${ORIGIN}/api/no-such-route`);
    expect(res.status).toBe(404);
    expect(varyNames(res)).not.toContain("host");
  });

  it("the page's Content-Security-Policy is unchanged", async () => {
    const { app } = testApp({ publicPem, dashboardDir: builtDashboard() });
    const res = await app.request(`${ORIGIN}/`);
    expect(res.headers.get("content-security-policy")).toBe(CSP);
  });
});
