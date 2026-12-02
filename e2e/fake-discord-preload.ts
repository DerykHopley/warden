// Loaded with `--import` into the e2e server (the global setup's NODE_OPTIONS): installs the Discord fake
// (`fake-discord.ts`) in place of `globalThis.fetch`, logging to `E2E_FAKE_DISCORD_LOG` where it's set and answering
// 503 to each token written to the file `E2E_FAKE_DISCORD_DOWN` names. The one module that installs it, so importing the fake
// anywhere else changes no process's fetch.
import { createFakeDiscord, fakeFetch } from "./fake-discord.ts";

globalThis.fetch = fakeFetch(
  createFakeDiscord({
    log: process.env.E2E_FAKE_DISCORD_LOG,
    down: process.env.E2E_FAKE_DISCORD_DOWN,
  }),
  globalThis.fetch,
);
