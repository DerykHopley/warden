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
 * The preview card's image, which the page's og:image names. The `e2e` build's public folder is e2e/public, not
 * public/, so this adds the image to that build as well, at the same address.
 */
function previewCardImage(): Plugin {
  const image = fileURLToPath(new URL("./public/preview-card.png", import.meta.url));
  return {
    name: "warden-preview-card-image",
    apply: "build",
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "preview-card.png", source: readFileSync(image) });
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
    plugins: [react(), ...(standIn ? [previewCardImage()] : [])],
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
