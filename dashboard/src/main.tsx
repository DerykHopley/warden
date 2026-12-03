import { ClerkProvider } from "@clerk/react";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { appearance, localization, taskUrls } from "./clerk-setup.ts";
import "./styles.css";

const root = document.getElementById("root");
if (root === null) throw new Error("index.html has no #root element");

createRoot(root).render(
  <StrictMode>
    <ClerkProvider
      publishableKey={import.meta.env.VITE_CLERK_PUBLISHABLE_KEY}
      appearance={appearance}
      localization={localization}
      // A redirect URL Clerk reads from the address (`redirect_url`, `sign_in_force_redirect_url`, …) is used only on
      // Warden's own origin; any other falls back to Clerk's default (#892). Without it, @clerk/shared 4.48.3's default
      // list (`createAllowedRedirectOrigins`) also allows the Frontend API's site and every subdomain of it.
      allowedRedirectOrigins={[location.origin]}
      // A session waiting on Clerk's choose-organization task goes to Warden's Name your Team, not Clerk's screen (#937).
      taskUrls={taskUrls}
      // No Clerk telemetry (#937): the CSP's connect-src (server security-headers.ts) blocks clerk-telemetry.com anyway,
      // so each event was only an error in the console. Clerk's docs name this prop for a plain React app.
      telemetry={false}
    >
      <App />
    </ClerkProvider>
  </StrictMode>,
);
