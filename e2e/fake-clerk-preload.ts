// Loaded with `--import` into the e2e server (the global setup's NODE_OPTIONS): installs the Clerk Backend API fake
// (`fake-clerk.ts`) in place of `globalThis.fetch`, logging to `E2E_FAKE_CLERK_LOG` where it's set. The one module that
// installs it, so importing the fake anywhere else changes no process's fetch.
import { createFakeClerk, fakeFetch } from "./fake-clerk.ts";

globalThis.fetch = fakeFetch(
  createFakeClerk({ log: process.env.E2E_FAKE_CLERK_LOG }),
  globalThis.fetch,
);
