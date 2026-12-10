import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { loadEnv, type Plugin } from "vite";
import { defineConfig } from "vitest/config";

/** The browser tests' stand-in for @clerk/react: only the `e2e` mode builds it in. */
const clerkStandIn = fileURLToPath(new URL("./e2e/clerk-stand-in.tsx", import.meta.url));

/** The app's one page, and the preview card's (#1566), which only the `e2e` build adds. */
const indexPage = fileURLToPath(new URL("./index.html", import.meta.url));
const previewCardPage = fileURLToPath(new URL("./preview-card.html", import.meta.url));

/**
 * The public files the browser tests check: the preview card's image, which the page's og:image names (#1566), and the
 * landing's video and its poster (#1568). The `e2e` build's public folder is e2e/public, not public/, so this adds them
 * to that build as well, at the same addresses.
 */
const PUBLIC_FILES_FOR_E2E = [
  "preview-card.png",
  "warden-in-20-seconds.mp4",
  "warden-in-20-seconds.webp",
];

function publicFilesForE2e(): Plugin {
  return {
    name: "warden-public-files-for-e2e",
    apply: "build",
    generateBundle() {
      for (const fileName of PUBLIC_FILES_FOR_E2E) {
        const file = fileURLToPath(new URL(`./public/${fileName}`, import.meta.url));
        this.emitFile({ type: "asset", fileName, source: readFileSync(file) });
      }
    },
  };
}

export default defineConfig(({ mode }) => {
  // Clerk's publishable key is public by design and goes into the built page. A build without it would load a
  // dashboard that can't sign anyone in, so it stops here instead. Tests stub Clerk and need no key; so does the
  // `e2e` mode, which builds the browser tests' stand-in in Clerk's place.
  const env = loadEnv(mode, process.cwd(), "VITE_");
  const standIn = mode === "e2e";
  if (mode !== "test" && !standIn && !env.VITE_CLERK_PUBLISHABLE_KEY) {
    throw new Error(
      "VITE_CLERK_PUBLISHABLE_KEY is not set. Run `direnv allow` (it reads the key from the keyring), " +
        "or pass it as a build argument.",
    );
  }
  return {
    plugins: [react(), ...(standIn ? [publicFilesForE2e()] : [])],
    resolve: standIn ? { alias: [{ find: /^@clerk\/react$/, replacement: clerkStandIn }] } : {},
    // The stand-in's Clerk script, which it loads before it counts Clerk as loaded (#1520), and the preview card's page
    // (#1566), which e2e/preview-card.spec.ts checks and screenshots: in the `e2e` build alone.
    ...(standIn
      ? {
          publicDir: "e2e/public",
          build: { rolldownOptions: { input: [indexPage, previewCardPage] } },
        }
      : {}),
    server: {
      // In development Vite serves the dashboard and hands /api to the server.
      proxy: { "/api": `http://127.0.0.1:${process.env.PORT ?? "8080"}` },
    },
    test: {
      environment: "jsdom",
      setupFiles: ["./test/setup.ts"],
    },
  };
});
