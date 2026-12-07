// Loaded with `--import` into the e2e server (the global setup's NODE_OPTIONS): installs the OpenRouter fake
// (`fake-openrouter.ts`) in place of `globalThis.fetch`, logging to `E2E_FAKE_OPENROUTER_LOG` where it's set. The one
// module that installs it, so importing the fake anywhere else changes no process's fetch.
import { createFakeOpenRouter, fakeFetch } from "./fake-openrouter.ts";

globalThis.fetch = fakeFetch(
  createFakeOpenRouter({ log: process.env.E2E_FAKE_OPENROUTER_LOG }),
  globalThis.fetch,
);
