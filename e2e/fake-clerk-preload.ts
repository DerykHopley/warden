// Loaded with `--import` into the e2e server (the global setup's NODE_OPTIONS): installs the Clerk Backend API fake
// (`fake-clerk.ts`) in place of `globalThis.fetch`, logging to `E2E_FAKE_CLERK_LOG` where it's set, with each Team's
// people from `E2E_FAKE_CLERK_PEOPLE` (JSON: an Organization id to its people's user ids) and the leavers in the file
// `E2E_FAKE_CLERK_LEFT` names, and those who joined in the file `E2E_FAKE_CLERK_JOINED` names. The one module that installs it, so importing the fake anywhere else changes no
// process's fetch.
import { createFakeClerk, fakeFetch } from "./fake-clerk.ts";

const people = process.env.E2E_FAKE_CLERK_PEOPLE;

globalThis.fetch = fakeFetch(
  createFakeClerk({
    log: process.env.E2E_FAKE_CLERK_LOG,
    people: people ? (JSON.parse(people) as Record<string, string[]>) : {},
    left: process.env.E2E_FAKE_CLERK_LEFT,
    joined: process.env.E2E_FAKE_CLERK_JOINED,
  }),
  globalThis.fetch,
);
